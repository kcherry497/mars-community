// Gateway assembly (route table + wiring, injectable for tests) and the production entrypoint.
import type { Database } from "bun:sqlite";
import type { Server } from "bun";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { LIMITS, type CreateSessionRequest, type EventsPage, type ReadyResponse, type UpdateSessionRequest } from "@ia/shared";
import { probeHarness } from "../../scripts/probe-opencode.ts";
import { listArtifacts, serveArtifact, serveSessionFile, ArtifactWatcher } from "./artifacts.ts";
import { bearerToken, verifyToken } from "./auth.ts";
import { ATTACHMENT_PROCESSOR } from "./attachment-routing.ts";
import { loadConfig, type GatewayConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { DEFAULT_SSE_MAX_BYTES, EventLog, sseResponse } from "./events.ts";
import { ApiError, createFetchHandler, json, parseCursor, readBody, readJson, Router } from "./http.ts";
import { createAllowlist } from "./net.ts";
import { createOpenCodeHarness } from "./opencode/client.ts";
import type { Harness } from "./opencode/types.ts";
import { RunManager, type MonitorFactory, type RunTiming } from "./runs.ts";
import { SessionStore } from "./sessions.ts";
import { createTurnMonitor } from "./supervisor/monitor.ts";
import { DEFAULT_PROFILE, type SupervisorProfile } from "./supervisor/types.ts";
import { DEFAULT_STORAGE_RESCAN_MS, inputsDir, storeUpload, WorkspaceUsage, type WorkspaceUsageOptions } from "./uploads.ts";

export const CLIENT_CSP =
  "default-src 'self'; script-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'";

/** Bundled browser client: served path (without leading slash) -> bytes + content type. */
export type StaticSite = Map<string, { body: Uint8Array<ArrayBuffer>; type: string }>;

export interface GatewayTiming extends RunTiming {
  heartbeatMs: number;
  coalesceMs: number;
  artifactScanMs: number;
  artifactStableMs: number;
  readyTimeoutMs: number;
  /**
   * Bun.serve idleTimeout for ordinary requests, in seconds (Bun default 10, max 255). It must outlast the slowest
   * handler that sends nothing while it works: cancel waits up to abortConfirmMs after a harness call with its own
   * 15 s timeout, and submit waits for the prompt call. SSE streams opt out with server.timeout(req, 0).
   */
  idleTimeoutSec: number;
  /** Bytes per SSE connection before the server ends it so the client resumes with Last-Event-ID. */
  sseMaxBytes: number;
  /** Full workspace storage rescan interval (default 5 min); uploads are added between scans. */
  storageRescanMs: number;
}

export const DEFAULT_IDLE_TIMEOUT_SEC = 60;

export interface GatewayDeps {
  config: GatewayConfig;
  db: Database;
  harness: Harness;
  monitorFactory: MonitorFactory;
  profile?: SupervisorProfile;
  clock?: { now(): number };
  /** Socket peer address; injectable so tests can simulate other sources. */
  resolveIp?: (req: Request, server: Server<unknown>) => string | null;
  log?: (line: string) => void;
  client?: StaticSite | null;
  timing?: Partial<GatewayTiming>;
  /**
   * Reports whether local image understanding is available, as /v1/ready checks.vision. main() probes Ollama;
   * without a probe the check is left out. It never affects the ready flag.
   */
  visionProbe?: (() => Promise<boolean>) | null;
  /** Begin loading the local model when an image upload completes. */
  warmVision?: () => Promise<void>;
  /** Measures the bytes under workspace/sessions; injectable so tests can control the scans. */
  measureWorkspace?: WorkspaceUsageOptions["measure"];
}

export interface Gateway {
  fetch: (req: Request, server: Server<unknown>) => Promise<Response>;
  sessions: SessionStore;
  runs: RunManager;
  events: EventLog;
  /** Bytes stored under workspace/sessions, checked against the storage quota on every upload. */
  storage: WorkspaceUsage;
  /** Reconcile leftover runs, subscribe to harness events, start artifact watchers and the storage scan. */
  start(): Promise<void>;
  listen(port: number, hostname: string): Server<unknown>;
  close(): void;
}

const UPLOAD_OVERHEAD_BYTES = 64 * 1024;
const MULTIPART = /^multipart\/form-data/i;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

export const VISION_PROBE_TIMEOUT_MS = 1500;

/** "qwythos-9b" and "qwythos-9b:latest" name the same Ollama model. */
const withDefaultTag = (name: string): string => (name.slice(name.lastIndexOf("/") + 1).includes(":") ? name : `${name}:latest`);

/**
 * True only when Ollama answers GET /api/tags within the timeout and lists the vision model (by name or model
 * field). Every failure (refused, slow, non-200, unexpected body) is false. Never throws.
 */
export async function probeOllamaVision(ollamaUrl: string, model: string, timeoutMs = VISION_PROBE_TIMEOUT_MS): Promise<boolean> {
  const want = withDefaultTag(model);
  try {
    // The signal bounds the whole exchange, a body that stalls after the headers included.
    const res = await fetch(`${ollamaUrl.replace(/\/+$/, "")}/api/tags`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    const models = ((await res.json()) as { models?: unknown } | null)?.models;
    if (!Array.isArray(models)) return false;
    return models.some((m: unknown) => {
      const o = (m ?? {}) as { name?: unknown; model?: unknown };
      return [o.name, o.model].some((n) => typeof n === "string" && withDefaultTag(n) === want);
    });
  } catch {
    return false;
  }
}

export function createGateway(deps: GatewayDeps): Gateway {
  const { config, db, harness } = deps;
  const now = (): number => (deps.clock ? deps.clock.now() : Date.now());
  const log = deps.log ?? ((line: string) => console.log(line));
  const t = deps.timing ?? {};
  const heartbeatMs = t.heartbeatMs ?? LIMITS.heartbeatMs;
  let warmingVision = false;

  const events = new EventLog(db, now, t.coalesceMs ?? 100);
  const sessions = new SessionStore({ db, harness, workspace: config.workspace, models: config.models, defaultModel: config.defaultModel, now });
  const runs = new RunManager({
    db, harness, events, sessions, workspace: config.workspace, now, log,
    profile: deps.profile ?? DEFAULT_PROFILE,
    monitorFactory: deps.monitorFactory,
    limits: { maxActiveRuns: config.maxActiveRuns, maxRunsPerDay: config.maxRunsPerDay },
    timing: t,
  });
  const storage = new WorkspaceUsage({
    root: resolve(config.workspace, "sessions"),
    quotaBytes: config.workspaceQuotaBytes,
    rescanMs: t.storageRescanMs ?? DEFAULT_STORAGE_RESCAN_MS,
    log,
    ...(deps.measureWorkspace ? { measure: deps.measureWorkspace } : {}),
  });
  const artifacts = new ArtifactWatcher({
    db, workspace: config.workspace, now, log,
    scanMs: t.artifactScanMs,
    stableMs: t.artifactStableMs,
    activeRunId: (sessionId) => sessions.get(sessionId).activeRunId,
    // A file is credited to the run active when it first appeared; a turn usually ends (idle) before the file is
    // announced, because announcing waits for the file to stop changing. Fallback: the run active at its mtime.
    onArtifact: (sessionId, artifact, runIdAtFirstSight) => {
      const runId = runIdAtFirstSight ?? runs.runAt(sessionId, artifact.createdAt);
      events.append(sessionId, { type: "artifact", runId, artifact });
    },
  });

  const uploadsInProgress = new Map<string, number>();
  const sid = (params: Record<string, string>): string => sessions.row(params.id ?? "").id;
  const router = new Router()
    .add("GET", "/v1/health", () => json({ ok: true }), { public: true })
    .add("GET", "/v1/ready", async ({ authUnavailable }) => {
      let dbOk = false;
      try {
        // Reads the token table (what every authenticated request needs), not just SELECT 1 on an open handle.
        dbOk = typeof db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tokens").get()?.n === "number";
      } catch {
        dbOk = false;
      }
      if (authUnavailable) {
        // The token store is this database and could not check the caller's token: report the database only.
        const body: ReadyResponse = { ready: false, checks: { db: dbOk } };
        return json(body, 503);
      }
      const visionProbe = deps.visionProbe;
      // Both are asked at once, and neither can fail this request: a throw, a rejection or a timeout is `false`.
      const [harnessOk, vision] = await Promise.all([
        Promise.resolve()
          .then(() => withTimeout(harness.health(), t.readyTimeoutMs ?? 2000))
          .then((h) => h.healthy === true, () => false),
        visionProbe ? Promise.resolve().then(visionProbe).then((ok) => ok === true, () => false) : null,
      ]);
      const checks: ReadyResponse["checks"] = { db: dbOk, harness: harnessOk };
      // Informational only: without Ollama, chat still works and describe_image fails, so it never decides `ready`.
      if (vision !== null) checks.vision = vision;
      const ready = dbOk && harnessOk;
      const body: ReadyResponse = { ready, checks };
      return json(body, ready ? 200 : 503);
    }, { serveWhenAuthUnavailable: true })
    .add("GET", "/v1/models", async () => {
      try {
        return json({ models: await harness.listModels(), defaultModel: sessions.defaultModel() });
      } catch (err) {
        log(`listModels failed, serving configured models: ${(err as Error).message}`);
        return json({ models: config.models, defaultModel: sessions.defaultModel() });
      }
    })
    .add("PUT", "/v1/preferences/default-model", async ({ req }) =>
      json({ defaultModel: sessions.setDefaultModel(await readJson<unknown>(req, config.maxJsonBodyBytes)) }))
    .add("GET", "/v1/sessions", () => json({ sessions: sessions.list() }))
    .add("POST", "/v1/sessions", async ({ req }) => {
      const body = await readJson<CreateSessionRequest>(req, config.maxJsonBodyBytes);
      const session = await sessions.create(body ?? {});
      await artifacts.watch(session.id);
      return json({ session }, 201);
    })
    .add("GET", "/v1/sessions/:id", ({ params }) => {
      const session = sessions.get(params.id ?? "");
      return json({ session, run: runs.latestForSession(session.id) });
    })
    .add("PATCH", "/v1/sessions/:id", async ({ req, params }) => {
      const body = await readJson<UpdateSessionRequest>(req, config.maxJsonBodyBytes);
      return json({ session: sessions.update(params.id ?? "", body ?? {}) });
    })
    .add("DELETE", "/v1/sessions/:id", ({ params }) => {
      const session = sessions.archive(params.id ?? "");
      artifacts.unwatch(session.id);
      return json({ session });
    })
    .add("GET", "/v1/sessions/:id/messages", async ({ params }) => json({ messages: await sessions.messages(params.id ?? "") }))
    .add("DELETE", "/v1/sessions/:id/contents", async ({ params }) => {
      const id = params.id ?? "";
      if (uploadsInProgress.has(id)) throw new ApiError(409, "session_busy", "Wait for the upload to finish");
      await sessions.erase(id, (sessionId) => artifacts.unwatch(sessionId));
      void storage.rescan();
      return json({ deleted: true });
    })
    .add("POST", "/v1/sessions/:id/messages", async ({ req, params }) => {
      const id = sid(params);
      const body = await readJson<unknown>(req, config.maxJsonBodyBytes);
      return json(await runs.submit(id, body), 202);
    })
    .add("POST", "/v1/sessions/:id/uploads", async ({ req, params }) => {
      const id = sid(params);
      const type = req.headers.get("content-type") ?? "";
      if (!MULTIPART.test(type)) throw new ApiError(415, "unsupported_media_type", "use multipart/form-data with field 'file'");
      const bytes = await readBody(req, config.maxUploadBytes + UPLOAD_OVERHEAD_BYTES);
      let file: unknown;
      try {
        file = (await new Response(bytes, { headers: { "content-type": type } }).formData()).get("file");
      } catch {
        throw new ApiError(400, "bad_request", "malformed multipart body");
      }
      if (!(file instanceof Blob)) throw new ApiError(400, "bad_request", "field 'file' is required");
      const name = file instanceof File ? file.name : "upload";
      const fileBytes = new Uint8Array(await file.arrayBuffer());
      sid(params); // Recheck after asynchronously reading the upload.
      uploadsInProgress.set(id, (uploadsInProgress.get(id) ?? 0) + 1);
      const attachment = await storeUpload(db, config.workspace, id, { name, bytes: fileBytes }, config.maxUploadBytes, now(), storage)
        .finally(() => {
          const remaining = uploadsInProgress.get(id)! - 1;
          if (remaining) uploadsInProgress.set(id, remaining);
          else uploadsInProgress.delete(id);
        });
      const cloudProcessor = sessions.row(id).provider_id === "oathbreaker" && sessions.modelInfo(ATTACHMENT_PROCESSOR)?.vision;
      if (attachment.mime.startsWith("image/") && !cloudProcessor && deps.warmVision && !warmingVision) {
        warmingVision = true;
        void deps.warmVision()
          .catch(() => log("vision preload unavailable; image requests will load the model on demand"))
          .finally(() => { warmingVision = false; });
      }
      return json({ attachment }, 201);
    })
    .add("GET", "/v1/runs/:id", ({ params }) => json({ run: runs.get(params.id ?? "") }))
    .add("POST", "/v1/runs/:id/cancel", async ({ params }) => json({ run: await runs.cancel(params.id ?? "") }))
    .add("GET", "/v1/sessions/:id/events", ({ req, url, params, server }) => {
      const id = sid(params);
      const after = parseCursor(url.searchParams.get("after"), "after") ?? parseCursor(req.headers.get("last-event-id"), "Last-Event-ID") ?? 0;
      // Bun closes connections idle for idleTimeout (default 10 s), SSE included; heartbeats come every 15 s.
      server.timeout(req, 0);
      return sseResponse(events, id, after, req.signal, { heartbeatMs, now, maxBytes: t.sseMaxBytes ?? DEFAULT_SSE_MAX_BYTES });
    })
    .add("GET", "/v1/sessions/:id/events.json", ({ url, params }) => {
      const id = sid(params);
      const after = parseCursor(url.searchParams.get("after"), "after") ?? 0;
      const limit = Math.min(parseCursor(url.searchParams.get("limit"), "limit") ?? 500, 1000);
      const list = events.list(id, after, Math.max(1, limit));
      const page: EventsPage = { events: list, cursor: list.at(-1)?.seq ?? after, expired: false };
      return json(page);
    })
    .add("GET", "/v1/sessions/:id/files", async ({ params }) => json({ artifacts: await listArtifacts(config.workspace, sid(params)) }))
    .add("GET", "/v1/sessions/:id/files/:name", ({ params }) => serveArtifact(config.workspace, sid(params), params.name ?? ""))
    .add("GET", "/v1/sessions/:id/inputs/:name", ({ params }) => serveSessionFile(inputsDir(config.workspace, sid(params)), params.name ?? ""));

  const isAllowedIp = createAllowlist(config.allowlist);
  const fetch = createFetchHandler({
    router,
    isAllowedIp,
    resolveIp: deps.resolveIp ?? ((req, server) => server.requestIP(req)?.address ?? null),
    isValidToken: (token) => verifyToken(db, token),
    bearer: bearerToken,
    fallback: (req) => serveClient(deps.client ?? null, req),
    log,
    now,
  });

  let server: Server<unknown> | null = null;
  return {
    fetch,
    sessions,
    runs,
    events,
    storage,
    async start() {
      await mkdir(resolve(config.workspace, "sessions"), { recursive: true });
      // Not awaited: the startup scan runs in the background (uploads wait for it, other requests never do).
      storage.start();
      runs.start();
      await runs.reconcileStartup();
      for (const id of sessions.liveIds()) await artifacts.watch(id);
    },
    listen(port, hostname) {
      server = Bun.serve({
        port,
        hostname,
        fetch,
        maxRequestBodySize: config.maxUploadBytes + UPLOAD_OVERHEAD_BYTES,
        idleTimeout: t.idleTimeoutSec ?? DEFAULT_IDLE_TIMEOUT_SEC,
      });
      return server;
    },
    close() {
      void server?.stop(true);
      storage.close();
      artifacts.close();
      runs.close();
      events.close();
    },
  };
}

function serveClient(site: StaticSite | null, req: Request): Response {
  const headers = { "Content-Security-Policy": CLIENT_CSP, "X-Content-Type-Options": "nosniff" };
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405, headers });
  if (!site) {
    return new Response("Test client is not built yet (clients/web/src/index.html missing).", {
      status: 503,
      headers: { ...headers, "Content-Type": "text/plain; charset=utf-8", "Retry-After": "10" },
    });
  }
  const path = new URL(req.url).pathname.replace(/^\/+/, "") || "index.html";
  const file = site.get(path);
  if (!file) return new Response("not found", { status: 404, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
  const cache = path === "index.html" ? "no-cache" : "public, max-age=31536000, immutable";
  return new Response(file.body, { headers: { ...headers, "Content-Type": file.type, "Cache-Control": cache } });
}

/** Bundles the browser client in memory; null when the entry does not exist yet or fails to build. */
export async function buildClient(entry: string, log: (line: string) => void): Promise<StaticSite | null> {
  if (!existsSync(entry)) return null;
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({ entrypoints: [entry], minify: true, throw: false });
  } catch (err) {
    log(`client build failed: ${(err as Error).message}`);
    return null;
  }
  if (!result.success) {
    for (const m of result.logs) log(`client build: ${String(m)}`);
    return null;
  }
  const site: StaticSite = new Map();
  for (const out of result.outputs) {
    site.set(out.path.replace(/^\.\//, ""), { body: new Uint8Array(await out.arrayBuffer()), type: out.type });
  }
  return site;
}

async function main(): Promise<void> {
  const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);
  const config = loadConfig();
  await mkdir(config.workspace, { recursive: true });
  const db = openDb(config.dbPath);
  const harness = createOpenCodeHarness({
    baseUrl: config.opencodeUrl,
    directory: config.workspace,
    password: config.opencodePassword,
    allowedModels: config.models,
  });
  const client = await buildClient(resolve(import.meta.dir, "../../clients/web/src/index.html"), log);
  if (!client) log("browser client unavailable; / serves 503 until it is built");
  // Startup probe: reachable, pinned version, at least one allowed model served. Not fatal: runs reconcile and
  // /v1/ready reports the harness once it comes up.
  const probe = await probeHarness(harness);
  log(`harness probe ${probe.ok ? "ok" : "FAILED"}: ${JSON.stringify(probe.checks)}${probe.version ? ` (version ${probe.version})` : ""}`);
  const gateway = createGateway({
    config, db, harness, monitorFactory: createTurnMonitor, profile: DEFAULT_PROFILE, log, client,
    visionProbe: () => probeOllamaVision(config.ollamaUrl, config.visionModel),
    warmVision: async () => {
      const response = await fetch(`${config.ollamaUrl}/api/chat`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: config.visionModel, messages: [], stream: false }),
      });
      await response.arrayBuffer();
      if (!response.ok) throw new Error("Ollama preload failed");
    },
  });
  await gateway.start();
  const server = gateway.listen(config.port, config.host);
  log(`gateway listening on ${server.hostname}:${server.port}`);
  const shutdown = (): void => {
    gateway.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.main) await main();
