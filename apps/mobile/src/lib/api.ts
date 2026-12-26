import type {
  ChatMessage,
  CreateSessionRequest,
  EventsPage,
  ModelInfo,
  ModelRef,
  Run,
  Session,
  SubmitMessageRequest,
  SubmitMessageResponse,
  UpdateSessionRequest,
  UploadResponse,
} from "@ia/shared";
import type { EndpointSource } from "./connection";
import { AbortedError, ApiHttpError, errorFromResponse } from "./errors";

// ---------- Minimal fetch surface (satisfied by expo/fetch, Bun and browsers) ----------

export interface HttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface HttpRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | FormData;
  signal?: AbortSignal;
}

export type FetchImpl = (url: string, init: HttpRequestInit) => Promise<HttpResponse>;

/** No response headers within this long means the path is dead (e.g. a LAN address after switching to cellular). */
export const HEADERS_TIMEOUT_MS = 12_000;

// ---------- Paths ----------

/** API path of an uploaded attachment (GET /v1/sessions/:id/inputs/:name). */
export function inputPath(sessionId: string, name: string): string {
  return `/v1/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(name)}`;
}

/**
 * True for a gateway path ("/v1/..."). Authenticated downloads only go to such
 * paths on the chosen endpoint, so a malformed artifact URL can never carry the
 * token to another host ("//host/..." and "https://..." are refused).
 */
export function isApiPath(path: string): boolean {
  return path.startsWith("/v1/") && !path.startsWith("//") && !path.includes("\\") && !/[\u0000-\u001f\s]/.test(path);
}

/** URL + headers for a native transfer (download/upload). The token is only ever in a header. */
export interface AuthorizedTarget {
  url: string;
  headers: Record<string, string>;
}

export interface ApiOptions {
  endpoints: EndpointSource;
  getToken(): string | null;
  /** Called on any 401 so the app can return to the token screen. */
  onUnauthorized(): void;
  fetchImpl: FetchImpl;
  headersTimeoutMs?: number;
}

interface SendOptions {
  /** Retry once on another endpoint when no HTTP response came back (idempotent requests only). */
  retry?: boolean;
  /** null disables the headers timeout (uploads). */
  timeoutMs?: number | null;
}

export class Api {
  constructor(private readonly opts: ApiOptions) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const token = this.opts.getToken();
    return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
  }

  private async send(path: string, init: HttpRequestInit = {}, so: SendOptions = {}): Promise<HttpResponse> {
    if (!isApiPath(path)) throw new Error("Refusing to call a non-gateway path.");
    const attempts = so.retry ? 2 : 1;
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      const base = await this.opts.endpoints.base();
      const callerSignal = init.signal;
      if (callerSignal?.aborted) throw new AbortedError();
      const ctl = new AbortController();
      const onAbort = (): void => ctl.abort();
      callerSignal?.addEventListener("abort", onAbort, { once: true });
      let timedOut = false;
      const timeoutMs = so.timeoutMs === undefined ? (this.opts.headersTimeoutMs ?? HEADERS_TIMEOUT_MS) : so.timeoutMs;
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              ctl.abort();
            }, timeoutMs);
      let res: HttpResponse;
      try {
        res = await this.opts.fetchImpl(`${base}${path}`, { ...init, headers: this.authHeaders(init.headers), signal: ctl.signal });
      } catch (err) {
        callerSignal?.removeEventListener("abort", onAbort);
        if (callerSignal?.aborted) throw new AbortedError();
        lastErr = timedOut
          ? new ApiHttpError(0, "timeout", "The server did not answer in time.")
          : new ApiHttpError(0, "network", err instanceof Error ? err.message : "Network error");
        this.opts.endpoints.reportFailure(base);
        continue;
      } finally {
        // Only the wait for headers is timed; the caller's signal keeps controlling the body (SSE).
        clearTimeout(timer);
      }
      if (res.status === 401) this.opts.onUnauthorized();
      if (!res.ok) throw await errorFromResponse(res);
      return res;
    }
    throw lastErr;
  }

  private async json<T>(method: string, path: string, body?: unknown, so: SendOptions = {}): Promise<T> {
    const init: HttpRequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "Content-Type": "application/json" };
    }
    return (await (await this.send(path, init, so)).json()) as T;
  }

  setDefaultModel(model: ModelRef): Promise<{ defaultModel: ModelRef }> {
    return this.json("PUT", "/v1/preferences/default-model", model);
  }

  models(): Promise<{ models: ModelInfo[]; defaultModel?: ModelRef | null }> {
    return this.json("GET", "/v1/models", undefined, { retry: true });
  }

  listSessions(): Promise<{ sessions: Session[] }> {
    return this.json("GET", "/v1/sessions", undefined, { retry: true });
  }

  createSession(req: CreateSessionRequest = {}): Promise<{ session: Session }> {
    return this.json("POST", "/v1/sessions", req);
  }

  getSession(id: string): Promise<{ session: Session; run: Run | null }> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(id)}`, undefined, { retry: true });
  }

  updateSession(id: string, req: UpdateSessionRequest): Promise<{ session: Session }> {
    return this.json("PATCH", `/v1/sessions/${encodeURIComponent(id)}`, req, { retry: true });
  }

  archiveSession(id: string): Promise<{ session: Session }> {
    return this.json("DELETE", `/v1/sessions/${encodeURIComponent(id)}`, undefined, { retry: true });
  }

  deleteSession(id: string): Promise<{ deleted: boolean }> {
    return this.json("DELETE", `/v1/sessions/${encodeURIComponent(id)}/contents`);
  }

  messages(id: string): Promise<{ messages: ChatMessage[] }> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(id)}/messages`, undefined, { retry: true });
  }

  /** Not retried here: send.ts retries with the same clientRequestId (server dedup). */
  submit(id: string, req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    return this.json("POST", `/v1/sessions/${encodeURIComponent(id)}/messages`, req);
  }

  getRun(runId: string): Promise<{ run: Run }> {
    return this.json("GET", `/v1/runs/${encodeURIComponent(runId)}`, undefined, { retry: true });
  }

  /** Idempotent on the server. */
  cancelRun(runId: string): Promise<{ run: Run }> {
    return this.json("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`, undefined, { retry: true });
  }

  eventsPage(id: string, after: number, limit = 1000): Promise<EventsPage> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(id)}/events.json?after=${after}&limit=${limit}`, undefined, { retry: true });
  }

  /**
   * Opens the SSE stream from `after` (sent as ?after and Last-Event-ID). The
   * caller reads the body with readSse() and aborts `signal` to close it.
   */
  async openEvents(id: string, after: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const res = await this.send(`/v1/sessions/${encodeURIComponent(id)}/events?after=${after}`, {
      headers: { Accept: "text/event-stream", "Last-Event-ID": String(after) },
      signal,
    });
    if (!res.body) throw new ApiHttpError(0, "network", "The server sent an empty event stream.");
    return res.body;
  }

  /** Fetches an authenticated file (artifact or input) into memory. */
  async bytes(path: string): Promise<{ bytes: Uint8Array; type: string }> {
    const res = await this.send(path, {}, { retry: true, timeoutMs: null });
    return { bytes: new Uint8Array(await res.arrayBuffer()), type: res.headers.get("content-type") ?? "application/octet-stream" };
  }

  /** URL + Authorization header for a native download of a gateway file. */
  async authorized(path: string): Promise<AuthorizedTarget> {
    if (!isApiPath(path)) throw new Error("Refusing to fetch a non-gateway URL.");
    const base = await this.opts.endpoints.base();
    return { url: `${base}${path}`, headers: this.authHeaders() };
  }

  uploadTarget(sessionId: string): Promise<AuthorizedTarget> {
    return this.authorized(`/v1/sessions/${encodeURIComponent(sessionId)}/uploads`);
  }

  /** Multipart upload through fetch (field "file"). The phone uses the native uploader with progress instead. */
  async uploadForm(sessionId: string, form: FormData): Promise<UploadResponse> {
    const res = await this.send(`/v1/sessions/${encodeURIComponent(sessionId)}/uploads`, { method: "POST", body: form }, { timeoutMs: null });
    return (await res.json()) as UploadResponse;
  }

  /** Lets native transfers report a dead path the same way fetch does. */
  reportNetworkFailure(url: string): void {
    try {
      const u = new URL(url);
      this.opts.endpoints.reportFailure(`${u.protocol}//${u.host}`);
    } catch {
      // not a URL we built
    }
  }

  /** Routes a native transfer's 401 to the same sign-out path as fetch. */
  noteStatus(status: number): void {
    if (status === 401) this.opts.onUnauthorized();
  }
}
