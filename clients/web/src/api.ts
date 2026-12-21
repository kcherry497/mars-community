import type {
  ApiError,
  CreateSessionRequest,
  EventsPage,
  ModelInfo,
  ModelRef,
  Run,
  Session,
  SubmitMessageRequest,
  SubmitMessageResponse,
  ChatMessage,
  UpdateSessionRequest,
  UploadResponse,
} from "@ia/shared";

export const TOKEN_KEY = "ia.token";

/** API path of an uploaded attachment (GET /v1/sessions/:id/inputs/:name). */
export function inputUrl(sessionId: string, name: string): string {
  return `/v1/sessions/${encodeURIComponent(sessionId)}/inputs/${encodeURIComponent(name)}`;
}

/**
 * True for a same-origin gateway path ("/v1/..."). Authenticated blob fetches
 * only go to such paths, so a malformed artifact URL can never carry the token
 * to another origin ("//host/..." and "https://..." are refused).
 */
export function isApiPath(path: string): boolean {
  return path.startsWith("/v1/") && !path.startsWith("//") && !path.includes("\\") && !/[\u0000-\u001f]/.test(path);
}

/** HTTP error from the gateway; `status` 0 means the request never got a response. */
export class ApiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }

  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export type FetchLike = (path: string, init: RequestInit) => Promise<Response>;

export interface ApiOptions {
  getToken(): string | null;
  /** Called on any 401 so the app can return to the token prompt. */
  onUnauthorized(): void;
  fetchImpl?: FetchLike;
}

async function toError(res: Response): Promise<ApiHttpError> {
  let code = `http_${res.status}`;
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as Partial<ApiError>;
    if (body.error) {
      code = body.error.code;
      message = body.error.message;
    }
  } catch {
    // non-JSON error body
  }
  return new ApiHttpError(res.status, code, message);
}

export class Api {
  private readonly fetchImpl: FetchLike;

  constructor(private readonly opts: ApiOptions) {
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const token = this.opts.getToken();
    return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
  }

  private async send(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(path, { ...init, headers: this.headers(init.headers as Record<string, string>) });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      throw new ApiHttpError(0, "network", err instanceof Error ? err.message : "Network error");
    }
    if (res.status === 401) this.opts.onUnauthorized();
    if (!res.ok) throw await toError(res);
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "Content-Type": "application/json" };
    }
    return (await (await this.send(path, init)).json()) as T;
  }

  setDefaultModel(model: ModelRef): Promise<{ defaultModel: ModelRef }> {
    return this.json("PUT", "/v1/preferences/default-model", model);
  }

  models(): Promise<{ models: ModelInfo[]; defaultModel?: ModelRef | null }> {
    return this.json("GET", "/v1/models");
  }

  listSessions(): Promise<{ sessions: Session[] }> {
    return this.json("GET", "/v1/sessions");
  }

  createSession(req: CreateSessionRequest = {}): Promise<{ session: Session }> {
    return this.json("POST", "/v1/sessions", req);
  }

  getSession(id: string): Promise<{ session: Session; run: Run | null }> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(id)}`);
  }

  updateSession(id: string, req: UpdateSessionRequest): Promise<{ session: Session }> {
    return this.json("PATCH", `/v1/sessions/${encodeURIComponent(id)}`, req);
  }

  archiveSession(id: string): Promise<{ session: Session }> {
    return this.json("DELETE", `/v1/sessions/${encodeURIComponent(id)}`);
  }

  deleteSession(id: string): Promise<{ deleted: boolean }> {
    return this.json("DELETE", `/v1/sessions/${encodeURIComponent(id)}/contents`);
  }

  messages(id: string): Promise<{ messages: ChatMessage[] }> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(id)}/messages`);
  }

  submit(id: string, req: SubmitMessageRequest): Promise<SubmitMessageResponse> {
    return this.json("POST", `/v1/sessions/${encodeURIComponent(id)}/messages`, req);
  }

  cancelRun(runId: string): Promise<{ run: Run }> {
    return this.json("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`);
  }

  eventsPage(id: string, after: number, limit = 1000): Promise<EventsPage> {
    return this.json("GET", `/v1/sessions/${encodeURIComponent(id)}/events.json?after=${after}&limit=${limit}`);
  }

  /** Opens the SSE stream; the caller reads the body with readSse(). */
  async openEvents(id: string, after: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const res = await this.send(`/v1/sessions/${encodeURIComponent(id)}/events?after=${after}`, {
      headers: { Accept: "text/event-stream" },
      signal,
    });
    if (!res.body) throw new ApiHttpError(0, "network", "Empty event stream");
    return res.body;
  }

  /** Fetches an authenticated file (artifact or input) as a Blob for display via object URLs. */
  async blob(path: string): Promise<Blob> {
    if (!isApiPath(path)) throw new Error(`Refusing to fetch a non-gateway URL: ${path}`);
    return (await this.send(path)).blob();
  }

  /** Multipart upload via XHR, because fetch cannot report upload progress. */
  upload(id: string, file: File, onProgress: (fraction: number) => void): Promise<UploadResponse> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/v1/sessions/${encodeURIComponent(id)}/uploads`);
      for (const [k, v] of Object.entries(this.headers())) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
      xhr.onerror = () => reject(new ApiHttpError(0, "network", "Upload failed: network error"));
      xhr.onload = () => {
        if (xhr.status === 401) this.opts.onUnauthorized();
        let body: unknown = null;
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          // non-JSON body
        }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(body as UploadResponse);
        const err = (body as Partial<ApiError> | null)?.error;
        reject(new ApiHttpError(xhr.status, err?.code ?? `http_${xhr.status}`, err?.message ?? `Upload failed (${xhr.status})`));
      };
      const form = new FormData();
      form.append("file", file, file.name);
      xhr.send(form);
    });
  }
}
