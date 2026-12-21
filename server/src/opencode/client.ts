// OpenCode 1.19.6 adapter: the only module that speaks OpenCode HTTP + SSE.
import { readSse, type ChatMessage, type ChatPart, type ModelInfo } from "@ia/shared";
import type { Harness, HarnessEvent } from "./types.ts";

export interface AllowedModel {
  providerID: string;
  modelID: string;
  name?: string;
  vision?: boolean;
}

export interface OpenCodeHarnessOptions {
  baseUrl: string;
  /** OpenCode project directory; sent as ?directory= on every route. */
  directory: string;
  /** Matches OPENCODE_SERVER_PASSWORD; sent as HTTP basic auth with user "opencode". */
  password?: string;
  allowedModels: AllowedModel[];
  fetchImpl?: typeof fetch;
  /**
   * Per-request timeout for non-streaming calls. Default 15 s. The event stream's connect phase (until response
   * headers arrive) uses min(requestTimeoutMs, livenessTimeoutMs).
   */
  requestTimeoutMs?: number;
  /** Reconnect the event stream when no frame (incl. heartbeat) arrives for this long. Default 45 s. */
  livenessTimeoutMs?: number;
}

const BACKOFF_MIN_MS = 250;
const BACKOFF_MAX_MS = 5_000;
const ABORTED_ERROR = "MessageAbortedError";

// ---- Raw OpenCode shapes (subset of docs/opencode/openapi-1.19.6.json) ----

interface RawError {
  name?: string;
  data?: { message?: string };
}

interface RawMessageInfo {
  id: string;
  sessionID: string;
  role: "user" | "assistant";
  time?: { created?: number };
  parentID?: string;
  error?: RawError;
}

interface RawToolState {
  status: "pending" | "running" | "completed" | "error";
  input?: unknown;
  output?: string;
  error?: string;
  title?: string;
}

interface RawPart {
  id: string;
  sessionID: string;
  messageID: string;
  type: string;
  text?: string;
  synthetic?: boolean;
  callID?: string;
  tool?: string;
  state?: RawToolState;
}

interface RawEvent {
  type?: string;
  properties?: Record<string, unknown>;
}

interface RawModel {
  name?: string;
  capabilities?: { input?: { image?: boolean } };
  limit?: { context?: number; output?: number };
}

interface RawProvider {
  id: string;
  models: Record<string, RawModel>;
}

export function createOpenCodeHarness(opts: OpenCodeHarnessOptions): Harness {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, "");
  const authHeader = opts.password ? `Basic ${btoa(`opencode:${opts.password}`)}` : undefined;

  const url = (path: string): string => `${base}${path}?directory=${encodeURIComponent(opts.directory)}`;

  const headers = (json: boolean): Record<string, string> => {
    const h: Record<string, string> = {};
    if (json) h["content-type"] = "application/json";
    if (authHeader) h.authorization = authHeader;
    return h;
  };

  async function call(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await doFetch(url(path), {
      method,
      headers: headers(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.requestTimeoutMs ?? 15_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`opencode ${method} ${path} -> ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    return res;
  }

  const getJson = async <T>(path: string): Promise<T> => (await (await call("GET", path)).json()) as T;

  return {
    async health() {
      const h = await getJson<{ healthy: boolean; version: string }>("/global/health");
      return { healthy: h.healthy === true, version: h.version };
    },

    async listModels() {
      const { providers } = await getJson<{ providers: RawProvider[] }>("/config/providers");
      return projectModels(providers, opts.allowedModels);
    },

    async createSession({ title, model }) {
      const res = await call("POST", "/session", { title, model: { id: model.modelID, providerID: model.providerID } });
      const session = (await res.json()) as { id: string };
      return { harnessSessionId: session.id };
    },

    async deleteSession(id) {
      const res = await doFetch(url("/session/" + encodeURIComponent(id)), {
        method: "DELETE", headers: headers(false), signal: AbortSignal.timeout(opts.requestTimeoutMs ?? 15_000),
      });
      if (res.status === 404) return;
      if (!res.ok || await res.json() !== true) throw new Error("OpenCode could not delete chat history");
    },

    async prompt({ harnessSessionId, messageId, model, parts, system }) {
      if (!/^msg/.test(messageId)) throw new Error(`messageId must start with "msg": ${messageId}`);
      const body: Record<string, unknown> = { messageID: messageId, model, parts };
      if (system !== undefined) body.system = system;
      await call("POST", `/session/${encodeURIComponent(harnessSessionId)}/prompt_async`, body);
    },

    async abort(harnessSessionId) {
      const res = await call("POST", `/session/${encodeURIComponent(harnessSessionId)}/abort`);
      return (await res.json()) === true;
    },

    async status(harnessSessionId) {
      try {
        const map = await getJson<Record<string, { type: "busy" | "idle" | "retry" }>>("/session/status");
        return map[harnessSessionId]?.type ?? "idle";
      } catch {
        return "unknown";
      }
    },

    async messages(harnessSessionId) {
      const raw = await getJson<Array<{ info: RawMessageInfo; parts: RawPart[] }>>(
        `/session/${encodeURIComponent(harnessSessionId)}/message`,
      );
      return raw.map(projectMessage);
    },

    subscribe(onEvent) {
      const livenessMs = opts.livenessTimeoutMs ?? 45_000;
      const stream = new EventStream(
        doFetch,
        url("/event"),
        headers(false),
        Math.min(opts.requestTimeoutMs ?? 15_000, livenessMs),
        livenessMs,
        onEvent,
      );
      void stream.run();
      return () => stream.stop();
    },
  };
}

// ---- Projections ----

export function projectModels(providers: RawProvider[], allowed: AllowedModel[]): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const a of allowed) {
    const m = providers.find((p) => p.id === a.providerID)?.models[a.modelID];
    if (!m) continue;
    const info: ModelInfo = {
      providerID: a.providerID,
      modelID: a.modelID,
      name: a.name ?? m.name ?? a.modelID,
      vision: a.vision ?? m.capabilities?.input?.image ?? false,
    };
    if (m.limit?.context !== undefined) info.contextLimit = m.limit.context;
    if (m.limit?.output !== undefined) info.outputLimit = m.limit.output;
    out.push(info);
  }
  return out;
}

export function projectMessage({ info, parts }: { info: RawMessageInfo; parts: RawPart[] }): ChatMessage {
  const msg: ChatMessage = {
    id: info.id,
    role: info.role,
    createdAt: info.time?.created ?? 0,
    parts: parts.flatMap(projectPart),
  };
  if (info.error) msg.error = errorText(info.error);
  return msg;
}

function projectPart(p: RawPart): ChatPart[] {
  switch (p.type) {
    case "text":
      return p.synthetic ? [] : [{ type: "text", text: p.text ?? "" }];
    case "reasoning":
      return [{ type: "reasoning", text: p.text ?? "" }];
    case "tool": {
      const s = p.state?.status;
      const status = s === "completed" || s === "error" ? s : "running";
      const part: ChatPart = { type: "tool", tool: p.tool ?? "unknown", status };
      if (p.state?.title) part.title = p.state.title;
      return [part];
    }
    default:
      return [];
  }
}

function errorText(e: RawError): string {
  return e.data?.message ?? e.name ?? "unknown error";
}

// ---- Event stream ----

const MAPPER_CAPACITY = 10_000;

/** Insertion-ordered map that evicts its oldest entries beyond a fixed capacity. */
class BoundedMap<V> extends Map<string, V> {
  override set(key: string, value: V): this {
    super.set(key, value);
    while (this.size > MAPPER_CAPACITY) this.delete(this.keys().next().value as string);
    return this;
  }
}

/**
 * Per-subscription mapping state, kept across reconnects. It is deliberately not cleared on idle:
 * OpenCode keeps sending message.updated for finished messages (summaries), which must not re-announce them.
 */
class EventMapper {
  private partTypes = new BoundedMap<string>();
  private roles = new BoundedMap<string>();
  /** Keyed by tool part id, never by the provider callID (see onTool). */
  private tools = new BoundedMap<{ ended: boolean }>();

  constructor(private emit: (e: HarnessEvent) => void) {}

  handle(ev: RawEvent): void {
    if (!ev || typeof ev !== "object") return; // e.g. a `data: null` frame must not tear the stream down
    const p = ev.properties ?? {};
    const sid = typeof p.sessionID === "string" ? p.sessionID : undefined;
    switch (ev.type) {
      case "session.status": {
        const st = p.status as { type?: string; message?: string } | undefined;
        if (!sid || (st?.type !== "busy" && st?.type !== "idle" && st?.type !== "retry")) return;
        const e: HarnessEvent = { kind: "status", harnessSessionId: sid, status: st.type };
        if (st.message) e.message = st.message;
        return this.emit(e);
      }
      case "session.idle":
        if (!sid) return;
        return this.emit({ kind: "idle", harnessSessionId: sid });
      case "session.error": {
        if (!sid) return;
        const err = (p.error ?? {}) as RawError;
        const name = err.name ?? "UnknownError";
        return this.emit({ kind: "error", harnessSessionId: sid, name, message: errorText(err), aborted: name === ABORTED_ERROR });
      }
      case "message.updated":
        return this.onMessage(p.info as RawMessageInfo | undefined);
      case "message.part.updated":
        return this.onPart(p.part as RawPart | undefined);
      case "message.part.delta":
        return this.onDelta(p);
    }
  }

  private onMessage(info: RawMessageInfo | undefined): void {
    if (!info?.id || !info.sessionID || this.roles.has(info.id)) return;
    this.roles.set(info.id, info.role);
    if (info.role === "user") {
      this.emit({ kind: "user.message", harnessSessionId: info.sessionID, messageId: info.id });
    } else {
      const e: HarnessEvent = { kind: "assistant.message", harnessSessionId: info.sessionID, messageId: info.id };
      if (info.parentID) e.parentId = info.parentID;
      this.emit(e);
    }
  }

  private onPart(part: RawPart | undefined): void {
    if (!part?.id || !part.sessionID) return;
    this.partTypes.set(part.id, part.type);
    if (part.type === "text" && !this.isUser(part.messageID)) {
      this.emit({ kind: "text.snapshot", harnessSessionId: part.sessionID, messageId: part.messageID, partId: part.id, text: part.text ?? "" });
    } else if (part.type === "tool" && part.state) {
      this.onTool(part, part.state);
    }
  }

  private onTool(part: RawPart, state: RawToolState): void {
    // The call is identified by its tool part id (prt_...): unique per call and stable across the part's
    // pending -> running -> completed/error updates. The provider-supplied callID is NOT unique: OpenCode copies it
    // from the provider's tool_call id, and providers reuse ids across responses and sessions (tests/fake-llm.ts
    // restarts at call_1 per instance; some OpenAI-compatible servers emit index-based ids). Keying on it dropped
    // every later call with a reused id, and the gateway/web client key tool cards on the emitted callId too.
    const callId = part.id;
    const base = { harnessSessionId: part.sessionID, messageId: part.messageID, callId, tool: part.tool ?? "unknown" };
    // "pending" carries {} while the model is still streaming arguments (measured on 1.19.6); wait for full input.
    if (state.status === "pending") return;
    let seen = this.tools.get(callId);
    if (!seen) {
      seen = { ended: false };
      this.tools.set(callId, seen);
      const start: HarnessEvent = { kind: "tool.start", ...base, input: state.input ?? {} };
      if (state.title) start.title = state.title;
      this.emit(start);
    }
    if (seen.ended || state.status === "running") return;
    seen.ended = true;
    const ok = state.status === "completed";
    const end: HarnessEvent = { kind: "tool.end", ...base, ok };
    const output = ok ? state.output : state.error;
    if (output !== undefined) end.output = output;
    if (state.title) end.title = state.title;
    this.emit(end);
  }

  private onDelta(p: Record<string, unknown>): void {
    const { sessionID, messageID, partID, field, delta } = p;
    if (typeof sessionID !== "string" || typeof messageID !== "string" || typeof partID !== "string") return;
    if (field !== "text" || typeof delta !== "string" || this.isUser(messageID)) return;
    const kind = this.partTypes.get(partID) === "reasoning" ? "reasoning.delta" : "text.delta";
    this.emit({ kind, harnessSessionId: sessionID, messageId: messageID, partId: partID, delta });
  }

  private isUser(messageId: string): boolean {
    return this.roles.get(messageId) === "user";
  }
}

/** Outcome of one /event connection attempt. `connected` = the response headers arrived with 2xx. */
type Attempt = { connected: true; message: string } | { connected: false; auth: boolean; message: string };

/**
 * Prefix of every `disconnected` reason for an attempt that never connected, so consumers can tell
 * "lost a live stream" from "cannot connect". Auth rejections additionally contain AUTH_REJECTED.
 */
export const CONNECT_FAILED_PREFIX = "connect failed: ";
export const AUTH_REJECTED = "authentication rejected";

/**
 * Event delivery of `disconnected`:
 * - after a live stream drops (reason: "stream ended", "liveness timeout", or the network error);
 * - on a failed connect attempt (reason starts with CONNECT_FAILED_PREFIX): the first failure of a failure streak,
 *   then again only when the failure reason changes, so a harness that is still starting is not reported every
 *   backoff tick;
 * - on EVERY attempt rejected with HTTP 401/403 (reason contains AUTH_REJECTED), since that is a configuration
 *   error that retrying cannot fix and must stay visible.
 */
class EventStream {
  private stopped = false;
  private current: AbortController | null = null;
  private wake: (() => void) | null = null;
  private mapper: EventMapper;

  constructor(
    private doFetch: typeof fetch,
    private url: string,
    private headers: Record<string, string>,
    private connectTimeoutMs: number,
    private livenessMs: number,
    private onEvent: (e: HarnessEvent) => void,
  ) {
    this.mapper = new EventMapper((e) => this.safeEmit(e));
  }

  stop(): void {
    this.stopped = true;
    this.current?.abort();
    this.wake?.();
  }

  async run(): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    /** Failure reason already reported in the current streak of failed connects; reset by a successful connect. */
    let reported: string | undefined;
    while (!this.stopped) {
      const attempt = await this.connectOnce(() => {
        backoff = BACKOFF_MIN_MS;
        reported = undefined;
      });
      if (this.stopped) return;
      if (attempt.connected) {
        this.safeEmit({ kind: "disconnected", reason: attempt.message });
      } else if (attempt.auth || attempt.message !== reported) {
        this.safeEmit({ kind: "disconnected", reason: `${CONNECT_FAILED_PREFIX}${attempt.message}` });
        reported = attempt.message;
      }
      await this.sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }

  private async connectOnce(onConnected: () => void): Promise<Attempt> {
    const ac = new AbortController();
    this.current = ac;
    let connected = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number, why: string): void => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ac.abort(new Error(why)), ms);
    };
    const connectTimeout = `connect timeout after ${this.connectTimeoutMs} ms`;
    try {
      // Armed BEFORE the request: during startup OpenCode can accept the TCP connection and never send headers.
      arm(this.connectTimeoutMs, connectTimeout);
      const res = await this.doFetch(this.url, { headers: { ...this.headers, accept: "text/event-stream" }, signal: ac.signal });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        const auth = res.status === 401 || res.status === 403;
        const message = auth
          ? `HTTP ${res.status} (${AUTH_REJECTED}: check the OpenCode server password)`
          : res.ok
            ? `HTTP ${res.status} without a body`
            : `HTTP ${res.status}`;
        return { connected: false, auth, message };
      }
      connected = true;
      onConnected();
      this.safeEmit({ kind: "connected" });
      arm(this.livenessMs, "liveness timeout");
      for await (const frame of readSse(res.body)) {
        arm(this.livenessMs, "liveness timeout");
        this.mapper.handle(frame as unknown as RawEvent);
      }
      return { connected: true, message: "stream ended" };
    } catch (err) {
      const reason: unknown = ac.signal.aborted ? ac.signal.reason : err;
      const message = reason instanceof Error ? reason.message : String(reason);
      return connected ? { connected: true, message } : { connected: false, auth: false, message };
    } finally {
      clearTimeout(watchdog);
      this.current = null;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done(): void {
        clearTimeout(t);
        resolve();
      }
      this.wake = done;
    }).then(() => {
      this.wake = null;
    });
  }

  private safeEmit(e: HarnessEvent): void {
    if (this.stopped) return;
    try {
      this.onEvent(e);
    } catch {
      // a throwing consumer must not kill the stream
    }
  }
}
