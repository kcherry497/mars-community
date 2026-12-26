// Live smoke test of the app's non-UI stack against a real gateway, run under Bun.
//
// It drives the same ChatController, Api, Connection, EventStream, Draft and
// FileCache the iPhone app uses; only the platform edges are swapped: Bun's fetch
// instead of expo/fetch, FormData instead of the native multipart uploader, and a
// plain directory instead of the iOS Caches folder.
//
// The token is read from a file into memory and only ever placed in the
// Authorization header. It is never printed; every log line is scrubbed as well.
//
// Usage (from apps/mobile):
//   bun run smoke:live -- [--endpoints http://dead:8811,http://127.0.0.1:8811]
//                          [--token-file <path>] [--cache-dir <dir>] [--timeout-s 300] [--keep]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isTerminal, readSse, type AppEvent, type Artifact } from "@ia/shared";
import { Api, type FetchImpl, type HttpRequestInit } from "../src/lib/api";
import { FileCache, type CacheStore } from "../src/lib/artifacts";
import type { LocalFile } from "../src/lib/composer";
import { Connection, connectionLine } from "../src/lib/connection";
import { ChatController } from "../src/lib/controller";
import { MemoryStore } from "../src/lib/kv";
import { parseTokenInput } from "../src/lib/token";
import { buildUploadForm } from "../src/lib/upload";

const appRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(appRoot, "..", "..");

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const endpoints = arg("endpoints", "http://192.0.2.1:8811,http://127.0.0.1:8811")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const tokenFile = arg("token-file", join(process.env.HOME ?? "", ".config", "iphone-assistant", "claude-test.token"));
const cacheDir = resolve(arg("cache-dir", join(tmpdir(), "ia-smoke-cache")));
const timeoutMs = Number(arg("timeout-s", "300")) * 1000;
const keep = process.argv.includes("--keep");
const probePath = join(repoRoot, "tests", "fixtures", "images", "probe.png");

const token = parseTokenInput(readFileSync(tokenFile, "utf8"));
if (!token) {
  console.error(`No usable token in ${tokenFile}`);
  process.exit(2);
}

const t0 = Date.now();
const stamp = (): string => `+${((Date.now() - t0) / 1000).toFixed(2).padStart(6)}s`;
const scrub = (s: string): string => s.split(token).join("[token]");
const log = (s: string): void => console.log(`${stamp()}  ${scrub(s)}`);
const short = (s: string, n = 70): string => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\s+/g, " ");

// ---------- Tapped fetch: logs requests (method, path, status; never headers) and every SSE event ----------

const seenSeqs = new Map<number, number>();
const submitBodies: string[] = [];
let streamsOpened = 0;
let deltaChars = 0;
let progressEvents = 0;

function describeEvent(e: AppEvent): string {
  switch (e.type) {
    case "run.status":
      return `run.status ${e.status}${e.stopReason ? ` (${e.stopReason})` : ""}${e.detail ? ` — ${short(e.detail, 60)}` : ""}`;
    case "message.user":
      return `message.user "${short(e.text, 50)}" + ${e.attachments.length} attachment(s)${e.attachments.map((a) => ` ${a.name} ${a.mime} ${a.size}B`).join("")}`;
    case "text.delta":
      return `text.delta "${short(e.delta, 40)}"`;
    case "reasoning.delta":
      return `reasoning.delta (${e.delta.length} chars)`;
    case "tool.start":
      return `tool.start ${e.tool}${e.title ? ` "${short(e.title, 40)}"` : ""}`;
    case "tool.end":
      return `tool.end ${e.tool} ok=${e.ok}`;
    case "artifact":
      return `artifact ${e.artifact.name} ${e.artifact.mime} ${e.artifact.size}B`;
    case "error":
      return `error ${short(e.message, 80)}`;
  }
}

async function tapEvents(body: ReadableStream<Uint8Array>, n: number): Promise<void> {
  let lastDeltaKind = "";
  let run = 0;
  const flushRun = () => {
    if (run > 1) log(`  [stream ${n}]   … ${run - 1} more ${lastDeltaKind} events`);
    run = 0;
  };
  try {
    for await (const ev of readSse(body)) {
      if (ev.type === "heartbeat") continue;
      seenSeqs.set(ev.seq, (seenSeqs.get(ev.seq) ?? 0) + 1);
      if (ev.type === "text.delta") deltaChars += ev.delta.length;
      if (ev.type === "text.delta" || ev.type === "reasoning.delta" || ev.type === "tool.start") progressEvents++;
      // Collapse runs of deltas so the timeline stays readable.
      if (ev.type === "text.delta" || ev.type === "reasoning.delta") {
        if (lastDeltaKind === ev.type && run > 0) {
          run++;
          continue;
        }
        flushRun();
        lastDeltaKind = ev.type;
        run = 1;
      } else {
        flushRun();
        lastDeltaKind = "";
      }
      log(`  [stream ${n}] seq ${String(ev.seq).padStart(3)} ${describeEvent(ev)}`);
    }
    flushRun();
  } catch {
    flushRun();
    log(`  [stream ${n}] closed by client`);
  }
}

const fetchImpl: FetchImpl = async (url, init) => {
  const u = new URL(url);
  const path = `${u.pathname}${u.search}`;
  if (init.method === "POST" && /\/messages$/.test(u.pathname) && typeof init.body === "string") submitBodies.push(init.body);
  const lastId = (init.headers as Record<string, string> | undefined)?.["Last-Event-ID"];
  let res: Response;
  try {
    res = await fetch(url, init as RequestInit);
  } catch (err) {
    if (!init.signal?.aborted) log(`${init.method ?? "GET"} ${path} -> network error`);
    throw err;
  }
  if (u.pathname.endsWith("/events") && res.ok && res.body) {
    const n = ++streamsOpened;
    log(`${init.method ?? "GET"} ${path}${lastId !== undefined ? ` (Last-Event-ID: ${lastId})` : ""} -> ${res.status} event stream #${n}`);
    const [app, tap] = res.body.tee();
    void tapEvents(tap, n);
    return new Response(app, { status: res.status, headers: res.headers });
  }
  log(`${init.method ?? "GET"} ${path} -> ${res.status}`);
  return res;
};

// ---------- Wiring (same classes as the app) ----------

const store = new MemoryStore();
const connection = new Connection({
  endpoints: () => endpoints,
  fetchImpl: (u, i) => fetch(u, i),
  store,
  sleep: (ms) => Bun.sleep(ms),
  now: Date.now,
});
let unauthorized = false;
const api = new Api({
  endpoints: connection,
  getToken: () => token,
  onUnauthorized: () => {
    unauthorized = true;
  },
  fetchImpl,
});
let keys = 0;
const probeBytes = new Uint8Array(readFileSync(probePath));
const controller = new ChatController({
  api,
  connection,
  store,
  uuid: () => crypto.randomUUID(),
  newKey: () => `smoke${++keys}`,
  random: Math.random,
  sleep: (ms) => Bun.sleep(ms),
  schedule: (fn) => setTimeout(fn, 0),
  upload: async (sid, file: LocalFile) => api.uploadForm(sid, buildUploadForm(new Uint8Array(readFileSync(new URL(file.uri))), file)),
});

const fsCache: CacheStore = {
  lookup(segments) {
    const p = join(cacheDir, ...segments);
    return existsSync(p) && statSync(p).size > 0 ? `file://${p}` : null;
  },
  async download(target, segments) {
    const res = await fetch(target.url, { headers: target.headers });
    if (!res.ok) throw new Error(`response has status ${res.status}`);
    const p = join(cacheDir, ...segments);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, new Uint8Array(await res.arrayBuffer()));
    return `file://${p}`;
  },
};
const cache = new FileCache(fsCache, (p) => api.authorized(p), { onStatus: (s) => api.noteStatus(s) });

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (unauthorized) throw new Error("token rejected (401)");
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000}s waiting for ${what}`);
    await Bun.sleep(25);
  }
}

// Phase line as the chat screen would show it.
let lastPhase = "";
controller.subscribe(() => {
  const p = controller.phase();
  const line = `${p.label}${p.sentence ? ` — ${p.sentence}` : ""}`;
  if (line !== lastPhase) {
    lastPhase = line;
    log(`  phase: ${line}`);
  }
  if (controller.state.toast) log(`  toast: ${controller.state.toast.text}`);
});

async function main(): Promise<number> {
  log(`endpoints (in order): ${endpoints.join(", ")}`);
  await connection.select();
  const line = connectionLine(connection.status);
  log(`connection: ${line.primary}${line.secondary ? ` | ${line.secondary}` : ""}`);

  await controller.load();
  log(`models: ${controller.state.models.map((m) => `${m.name}${m.vision ? " [vision]" : ""}`).join("; ")}`);
  log(`sessions on server: ${controller.state.sessions.length}`);

  const sid = await controller.newChat();
  if (!sid) throw new Error("could not create a session");
  log(`session ${sid} created, model ${controller.state.model?.providerID}/${controller.state.model?.modelID}`);
  await waitFor(() => controller.state.stream === "live", 15_000, "live event stream");

  controller.draft.addFiles([{ uri: `file://${probePath}`, name: "probe.png", mime: "image/png", size: probeBytes.byteLength }]);
  await waitFor(() => controller.draft.chips[0]?.state === "ready" || controller.draft.chips[0]?.state === "error", 30_000, "upload");
  const chip = controller.draft.chips[0]!;
  if (chip.state !== "ready") throw new Error(`upload failed: ${chip.error}`);
  log(`upload ok: ${chip.attachment!.id} ${chip.attachment!.name} ${chip.attachment!.mime} ${chip.attachment!.size}B sha256 ${chip.attachment!.sha256.slice(0, 12)}… (local sha256 ${createHash("sha256").update(probeBytes).digest("hex").slice(0, 12)}…)`);

  controller.draft.setText(
    "Describe the attached image in one short sentence. Then make a one-page PDF named smoke-note.pdf containing that sentence (use the ia_create_pdf tool). Finally reply with just the sentence.",
  );
  await controller.send();
  const runId = controller.state.run?.id;
  log(`submitted: run ${runId}, clientRequestId persisted until the 202 arrived`);

  // Simulate the app returning to the foreground mid-reply: AppState 'active' → resume() → reconnect from the cursor.
  await waitFor(() => progressEvents > 0 || (controller.state.run !== null && isTerminal(controller.state.run.status)), timeoutMs, "first reply progress");
  if (controller.state.run && !isTerminal(controller.state.run.status)) {
    log("simulating AppState 'active' mid-reply → controller.resume()");
    await controller.resume();
  }

  await waitFor(() => controller.state.run !== null && isTerminal(controller.state.run.status), timeoutMs, "run to finish");
  const run = controller.state.run!;
  log(`run finished: ${run.status}${run.stopReason ? ` (${run.stopReason})` : ""}`);
  await Bun.sleep(1500); // let settleHistory replace the live transcript

  const dups = [...seenSeqs.entries()].filter(([, n]) => n > 1).map(([s]) => s);
  log(`event streams opened: ${streamsOpened}; distinct seqs: ${seenSeqs.size}; seqs delivered twice: ${dups.length ? dups.join(",") : "none"}`);

  const messages = controller.state.transcript.messages;
  const reply = messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.parts)
    .filter((p) => p.kind === "text")
    .map((p) => (p as { text: string }).text)
    .join("")
    .trim();
  log(`assistant reply (settled from history): "${short(reply, 200)}"`);

  // Same clientRequestId + same payload → the original run, not a second one.
  const body = submitBodies[0];
  if (body) {
    const target = await api.authorized(`/v1/sessions/${encodeURIComponent(sid)}/messages`);
    const res = await fetch(target.url, { method: "POST", headers: { ...target.headers, "Content-Type": "application/json" }, body });
    const j = (await res.json()) as { run?: { id: string }; deduplicated?: boolean };
    log(`resend same clientRequestId -> ${res.status} deduplicated=${j.deduplicated} run ${j.run?.id === runId ? "is the original" : `DIFFERENT (${j.run?.id})`}`);
  }

  // Artifacts: fetched with the Authorization header into the cache dir, like the phone.
  const artifacts: Artifact[] = messages.flatMap((m) => m.parts).flatMap((p) => (p.kind === "artifact" ? [p.artifact] : []));
  if (!artifacts.length) log("no artifact produced by this run");
  for (const a of artifacts) {
    const uri = await cache.artifact(sid, a);
    const bytes = readFileSync(new URL(uri));
    const again = await cache.artifact(sid, a);
    log(`artifact ${a.name} (${a.mime}, ${a.size}B) -> ${uri} [${bytes.byteLength}B, sha256 ${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}…, second call ${again === uri ? "served from cache" : "re-downloaded"}]`);
    if (a.mime.startsWith("text/")) log(`  content: "${short(bytes.toString("utf8"), 160)}"`);
  }

  // Input thumbnail path (what the chat shows for an uploaded image on another device).
  const att = chip.attachment!;
  const inputUri = await cache.input(sid, `/v1/sessions/${encodeURIComponent(sid)}/inputs/${encodeURIComponent(att.name)}`, att.id, att.name);
  const inputBytes = readFileSync(new URL(inputUri));
  log(`input ${att.name} re-fetched for thumbnail: ${inputBytes.byteLength}B, identical to upload: ${Buffer.compare(inputBytes, Buffer.from(probeBytes)) === 0}`);

  await controller.rename(sid, `iOS smoke ${new Date().toISOString().slice(0, 16)}`);
  log(`renamed: "${controller.state.title}"`);
  if (!keep) {
    await controller.archive(sid);
    log(`archived ${sid}; still listed: ${controller.state.sessions.some((s) => s.id === sid)}`);
  }
  controller.teardown();
  return run.status === "completed" && dups.length === 0 ? 0 : 1;
}

main().then(
  (code) => {
    log(`done, exit ${code}`);
    process.exit(code);
  },
  (err) => {
    log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
