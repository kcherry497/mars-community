import type { ApiError } from "@ia/shared";

/**
 * HTTP error from the gateway. `status` 0 means the request never got a response
 * (code "network", "timeout" or "offline").
 */
export class ApiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }

  /** No HTTP response at all: the path to the server is the problem, not the request. */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

/** Thrown when the caller's own AbortSignal ended the request (not a failure). */
export class AbortedError extends Error {
  constructor() {
    super("The request was cancelled.");
    this.name = "AbortedError";
  }
}

export function isAborted(err: unknown): boolean {
  return err instanceof AbortedError;
}

/** Network failures and 5xx are worth retrying with the same clientRequestId. */
export function isRetryable(err: unknown): boolean {
  return err instanceof ApiHttpError && (err.isNetwork || err.status >= 500);
}

/** Errors after which reconnecting a stream is pointless. */
export function isFatalForStream(err: unknown): boolean {
  return err instanceof ApiHttpError && (err.status === 401 || err.status === 403 || err.status === 404);
}

export async function errorFromResponse(res: { status: number; statusText: string; json(): Promise<unknown> }): Promise<ApiHttpError> {
  let code = `http_${res.status}`;
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as Partial<ApiError> | null;
    if (body?.error) {
      code = body.error.code;
      message = body.error.message;
    }
  } catch {
    // non-JSON error body
  }
  return new ApiHttpError(res.status, code, message);
}

/** One short sentence for the user. Never includes headers, tokens or raw bodies. */
export function plainError(err: unknown): string {
  if (err instanceof ApiHttpError) {
    if (err.status === 0) {
      if (err.code === "timeout") return err.message || "The server did not answer in time.";
      if (err.code === "offline") return err.message || "No server address answered.";
      return "Could not reach the server.";
    }
    switch (err.status) {
      case 401:
        return "The server did not accept the token. Enter it again.";
      case 403:
        return err.code === "forbidden_source" ? "The server refused this network address." : "The server refused the request.";
      case 404:
        return "The server does not have that chat or file.";
      case 409:
        return err.code === "session_busy" ? "A reply is already running in this chat." : sentence(err.message);
      case 413:
        return "That is too large for the server.";
      case 415:
        return "The server does not accept this file type.";
    }
    if (err.status >= 500) return `The server had a problem (HTTP ${err.status}).`;
    return sentence(err.message);
  }
  if (err instanceof AbortedError) return err.message;
  if (err instanceof Error) return sentence(err.message);
  return "Something went wrong.";
}

function sentence(s: string): string {
  const t = s.trim();
  if (!t) return "Something went wrong.";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}
