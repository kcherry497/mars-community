// Shared API contract for the assistant gateway (v1).
// Used by the gateway, the browser test client and the Expo mobile app.
// Keep this file free of runtime dependencies.

export const API_VERSION = "v1" as const;

// ---------- Core entities ----------

export type RunStatus =
  | "queued" // accepted + persisted, not yet dispatched to the harness
  | "running" // dispatched; generation or tools in progress
  | "cancelling" // stop requested, waiting for harness confirmation
  | "recovering" // detector fired; corrective attempt in progress
  | "completed"
  | "interrupted" // stopped by user or detector, confirmed stopped
  | "failed" // provider/harness error, bounded
  | "uncertain"; // outcome could not be confirmed (e.g. crash mid-dispatch)

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["completed", "interrupted", "failed", "uncertain"];

export interface ModelRef {
  providerID: string;
  modelID: string;
}

export interface ModelInfo extends ModelRef {
  name: string;
  /** True when the model accepts image input directly. Text-only models get images via the describe_image tool. */
  vision: boolean;
  contextLimit?: number;
  outputLimit?: number;
}

export interface Session {
  id: string; // app session id, "s_..."
  title: string;
  model: ModelRef;
  createdAt: number; // epoch ms
  updatedAt: number;
  archived: boolean;
  /** Last event sequence number committed for this session. */
  lastSeq: number;
  /** Currently active run, if any. */
  activeRunId: string | null;
}

export interface Attachment {
  id: string; // "a_..."
  sessionId: string;
  name: string; // sanitized file name as stored under inputs/
  mime: string; // sniffed from bytes
  size: number;
  sha256: string;
  createdAt: number;
}

export interface Artifact {
  name: string; // file name under outputs/
  mime: string;
  size: number;
  createdAt: number;
  /** Relative API path to download: /v1/sessions/:id/files/:name */
  url: string;
}

export type StopReason =
  | "user_stop"
  | "turn_deadline" // whole turn (incl. recovery) exceeded — never recovered
  | "generation_deadline" // one attempt exceeded its deadline — recoverable
  | "no_progress"
  | "tool_budget"
  | "repeated_tool"
  | "tool_cycle"
  | "repeated_text"
  | "provider_error"
  | "harness_error"
  | "restart_reconcile";

export interface Run {
  id: string; // "r_..."
  sessionId: string;
  clientRequestId: string;
  status: RunStatus;
  model: ModelRef;
  attempt: number; // 1 = original, 2 = corrective
  toolCalls: number;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  stopReason: StopReason | null;
  /** Human-readable explanation for interrupted/failed/uncertain/recovering. No raw logs. */
  detail: string | null;
}

/** A message as projected from the harness history for display. */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  createdAt: number;
  parts: ChatPart[];
  /** Set for assistant messages that ended abnormally. */
  error?: string;
}

export type ChatPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool"; tool: string; status: "running" | "completed" | "error"; title?: string }
  | { type: "attachment"; attachment: Pick<Attachment, "id" | "name" | "mime" | "size"> }
  | { type: "artifact"; artifact: Artifact };

// ---------- Events (SSE + JSON catch-up) ----------

interface EventBase {
  seq: number; // monotonic per session
  sessionId: string;
  at: number; // epoch ms
}

export type AppEvent =
  | (EventBase & { type: "run.status"; runId: string; status: RunStatus; stopReason?: StopReason | null; detail?: string | null })
  | (EventBase & { type: "message.user"; runId: string; messageId: string; text: string; attachments: Attachment[] })
  | (EventBase & { type: "text.delta"; runId: string; messageId: string; partId: string; delta: string })
  | (EventBase & { type: "reasoning.delta"; runId: string; messageId: string; partId: string; delta: string })
  | (EventBase & { type: "tool.start"; runId: string; callId: string; tool: string; title?: string })
  | (EventBase & { type: "tool.end"; runId: string; callId: string; tool: string; ok: boolean; title?: string })
  | (EventBase & { type: "artifact"; runId: string | null; artifact: Artifact })
  | (EventBase & { type: "error"; runId: string | null; message: string });

/** Heartbeats are sent on the stream but never stored or sequenced. */
export interface HeartbeatEvent {
  type: "heartbeat";
  at: number;
}

export type StreamEvent = AppEvent | HeartbeatEvent;

// ---------- Requests / responses ----------

export interface CreateSessionRequest {
  title?: string;
  model?: ModelRef;
}

export interface UpdateSessionRequest {
  title?: string;
  model?: ModelRef;
}

export interface SubmitMessageRequest {
  /** Client-generated unique id (UUID). Retrying with the same id returns the original run. */
  clientRequestId: string;
  text: string;
  attachmentIds?: string[];
  /** Optional per-turn model override; must be in the allowed list. */
  model?: ModelRef;
}

export interface SubmitMessageResponse {
  run: Run;
  /** True when this response is a replay of an earlier identical request. */
  deduplicated: boolean;
}

export interface UploadResponse {
  attachment: Attachment;
}

export interface EventsPage {
  events: AppEvent[];
  /** Highest seq included (or the requested cursor if none). */
  cursor: number;
  /** True if events older than the cursor were pruned and the client must reload history. */
  expired: boolean;
}

export interface ReadyChecks {
  /** The gateway database answers (the token table is readable). */
  db: boolean;
  /** OpenCode answers its health check. Absent when the token store was down and only `db` is reported. */
  harness?: boolean;
  /**
   * Local image understanding (Ollama lists the vision model that describe_image uses). Informational: it never
   * changes `ready`, because chat works without it. Absent when the gateway does not probe it.
   */
  vision?: boolean;
  [check: string]: boolean | undefined;
}

export interface ReadyResponse {
  /** True when `db` and `harness` are both OK (HTTP 200); otherwise false (HTTP 503). */
  ready: boolean;
  checks: ReadyChecks;
}

export interface ApiError {
  error: { code: string; message: string };
}

// ---------- Limits (defaults; gateway config may override) ----------

export const LIMITS = {
  maxJsonBodyBytes: 256 * 1024,
  maxUploadBytes: 25 * 1024 * 1024,
  inlinePasteMaxBytes: 20 * 1024,
  heartbeatMs: 15_000,
} as const;

export const ACCEPTED_UPLOAD_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/heic",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
] as const;

// ---------- Helpers usable by clients ----------

/** Parse a fetch-streamed SSE body into events. Works in browsers, Bun and React Native (expo/fetch). */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n");
        if (!data) continue;
        try {
          yield JSON.parse(data) as StreamEvent;
        } catch {
          // ignore malformed frame
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}
