// HTTP primitives: errors, JSON helpers, bounded body reads, a small router and the access/auth guard.
// Imports no domain modules so every module can use ApiError without import cycles.
import type { Server } from "bun";
import type { ApiError as ApiErrorBody } from "@ia/shared";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

export function errorResponse(err: ApiError): Response {
  const body: ApiErrorBody = { error: { code: err.code, message: err.message } };
  return json(body, err.status);
}

const tooLarge = (): ApiError => new ApiError(413, "payload_too_large", "request body too large");

/** Reads the body, refusing anything over maxBytes (by Content-Length and while streaming). */
export async function readBody(req: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(req.headers.get("content-length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function readJson<T>(req: Request, maxBytes: number): Promise<T> {
  const bytes = await readBody(req, maxBytes);
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new ApiError(400, "bad_json", "body must be valid JSON");
  }
}

/** Parses a non-negative integer query/header value; null when absent. */
export function parseCursor(value: string | null, field: string): number | null {
  if (value === null || value === "") return null;
  if (!/^\d{1,15}$/.test(value)) throw new ApiError(400, "bad_request", `${field} must be a non-negative integer`);
  return Number(value);
}

export interface RouteContext {
  req: Request;
  url: URL;
  params: Record<string, string>;
  server: Server<unknown>;
  /**
   * True when the caller's token could not be checked because the token store failed. Only routes added with
   * serveWhenAuthUnavailable ever see true; such a handler must reveal nothing beyond the outage itself.
   */
  authUnavailable: boolean;
}

export type Handler = (ctx: RouteContext) => Response | Promise<Response>;

export interface RouteOptions {
  /** No token required. */
  public?: boolean;
  /** Run the handler (with ctx.authUnavailable) instead of answering 503 when the token store fails. */
  serveWhenAuthUnavailable?: boolean;
}

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
  public: boolean;
  serveWhenAuthUnavailable: boolean;
}

export class Router {
  private routes: Route[] = [];

  add(method: string, path: string, handler: Handler, opts: RouteOptions = {}): this {
    this.routes.push({
      method,
      segments: path.split("/").filter(Boolean),
      handler,
      public: opts.public ?? false,
      serveWhenAuthUnavailable: opts.serveWhenAuthUnavailable ?? false,
    });
    return this;
  }

  /** Matches a pathname; params are percent-decoded. Returns "method" when only the method differs. */
  match(method: string, pathname: string): { route: Route; params: Record<string, string> } | "method" | null {
    let raw: string[];
    try {
      raw = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      throw new ApiError(400, "bad_request", "malformed path");
    }
    let methodMismatch = false;
    for (const route of this.routes) {
      if (route.segments.length !== raw.length) continue;
      const params: Record<string, string> = {};
      const ok = route.segments.every((seg, i) => {
        const value = raw[i] ?? "";
        if (seg.startsWith(":")) {
          params[seg.slice(1)] = value;
          return true;
        }
        return seg === value;
      });
      if (!ok) continue;
      if (route.method !== method) {
        methodMismatch = true;
        continue;
      }
      return { route, params };
    }
    return methodMismatch ? "method" : null;
  }
}

export interface GuardOptions {
  router: Router;
  isAllowedIp: (ip: string | null) => boolean;
  resolveIp: (req: Request, server: Server<unknown>) => string | null;
  isValidToken: (token: string) => boolean;
  bearer: (header: string | null) => string | null;
  /** Serves everything outside /v1 (the browser client); no auth. */
  fallback: (req: Request, url: URL) => Response | Promise<Response>;
  log: (line: string) => void;
  now: () => number;
}

/** Builds the Bun fetch handler: source-IP allowlist, bearer auth for /v1 (except public routes), errors, access log. */
export function createFetchHandler(o: GuardOptions): (req: Request, server: Server<unknown>) => Promise<Response> {
  return async (req, server) => {
    const started = o.now();
    const url = new URL(req.url);
    const ip = o.resolveIp(req, server);
    let res: Response;
    try {
      res = await dispatch(o, req, url, ip, server);
    } catch (err) {
      if (err instanceof ApiError) res = errorResponse(err);
      else {
        o.log(`error ${req.method} ${url.pathname}: ${err instanceof Error ? err.message : String(err)}`);
        res = errorResponse(new ApiError(500, "internal", "internal error"));
      }
    }
    // Pathname only: query strings and headers (Authorization) are never logged.
    o.log(`${ip ?? "-"} ${req.method} ${url.pathname} ${res.status} ${o.now() - started}ms`);
    return res;
  };
}

async function dispatch(o: GuardOptions, req: Request, url: URL, ip: string | null, server: Server<unknown>): Promise<Response> {
  if (!o.isAllowedIp(ip)) throw new ApiError(403, "forbidden_source", "source address not allowed");
  if (url.pathname !== "/v1" && !url.pathname.startsWith("/v1/")) return o.fallback(req, url);
  const found = o.router.match(req.method, url.pathname);
  if (found === "method" || !found) {
    if (checkAuth(o, req) === "unavailable") throw authUnavailableError();
    throw found ? new ApiError(405, "method_not_allowed", "method not allowed") : new ApiError(404, "not_found", "no such route");
  }
  let authUnavailable = false;
  if (!found.route.public) {
    authUnavailable = checkAuth(o, req) === "unavailable";
    if (authUnavailable && !found.route.serveWhenAuthUnavailable) throw authUnavailableError();
  }
  return found.route.handler({ req, url, params: found.params, server, authUnavailable });
}

const authUnavailableError = (): ApiError => new ApiError(503, "unavailable", "service temporarily unavailable");

/**
 * 401 for a missing, malformed, unknown or revoked token. A token store that throws (database closed, I/O error,
 * locked past busy_timeout) is a server outage, not an auth failure: it yields "unavailable", never a 401 or a pass.
 */
function checkAuth(o: GuardOptions, req: Request): "ok" | "unavailable" {
  const token = o.bearer(req.headers.get("authorization"));
  if (!token) throw new ApiError(401, "unauthorized", "missing or invalid token");
  let valid: boolean;
  try {
    valid = o.isValidToken(token);
  } catch (err) {
    o.log(`token lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return "unavailable";
  }
  if (!valid) throw new ApiError(401, "unauthorized", "missing or invalid token");
  return "ok";
}
