// The ONLY contract the rest of the gateway uses to talk to the harness.
// Implementation: ./client.ts (OpenCode 1.19.6 HTTP + SSE). Test double: tests/fake-opencode.ts.
import type { ModelInfo, ModelRef, ChatMessage } from "@ia/shared";

/** Normalized harness event, already filtered to one harness session. */
export type HarnessEvent =
  | { kind: "status"; harnessSessionId: string; status: "busy" | "idle" | "retry"; message?: string }
  | { kind: "user.message"; harnessSessionId: string; messageId: string }
  | { kind: "assistant.message"; harnessSessionId: string; messageId: string; parentId?: string }
  | { kind: "text.delta"; harnessSessionId: string; messageId: string; partId: string; delta: string }
  | { kind: "reasoning.delta"; harnessSessionId: string; messageId: string; partId: string; delta: string }
  /** Full snapshot of a text part (upsert by partId; never append). */
  | { kind: "text.snapshot"; harnessSessionId: string; messageId: string; partId: string; text: string }
  | { kind: "tool.start"; harnessSessionId: string; messageId: string; callId: string; tool: string; input: unknown; title?: string }
  | { kind: "tool.end"; harnessSessionId: string; messageId: string; callId: string; tool: string; ok: boolean; output?: string; title?: string }
  | { kind: "idle"; harnessSessionId: string }
  | { kind: "error"; harnessSessionId: string; name: string; message: string; aborted: boolean }
  /** Connection to the harness event stream was (re)established; consumers must reconcile in-flight turns. */
  | { kind: "connected" }
  | { kind: "disconnected"; reason: string };

export interface PromptPart {
  type: "text" | "file";
  text?: string;
  /** For file parts: mime + absolute file:// or data: url. */
  mime?: string;
  url?: string;
  filename?: string;
}

/**
 * Event delivery notes (measured on OpenCode 1.19.6):
 * - "idle" can arrive more than once per turn (twice after an abort); treat it as idempotent.
 * - A final text.snapshot of an aborted part can arrive after idle; ignore snapshots for finished attempts.
 * - Redundant "status busy" events are common; dedupe.
 * - tool.start is emitted on the first NON-pending tool state, so input is complete.
 */
export interface Harness {
  deleteSession(id: string): Promise<void>;
  /** Health + version (throws on unreachable). */
  health(): Promise<{ healthy: boolean; version: string }>;
  /** Models allowed by gateway config that the harness can actually serve. */
  listModels(): Promise<ModelInfo[]>;
  createSession(opts: { title: string; model: ModelRef }): Promise<{ harnessSessionId: string }>;
  /** Fire-and-forget prompt; completion is observed via events. messageId must match /^msg/. */
  prompt(opts: { harnessSessionId: string; messageId: string; model: ModelRef; parts: PromptPart[]; system?: string }): Promise<void>;
  /** Request abort; resolves true if harness accepted. Caller verifies via status(). */
  abort(harnessSessionId: string): Promise<boolean>;
  /** Current status: busy if generating. */
  status(harnessSessionId: string): Promise<"busy" | "idle" | "retry" | "unknown">;
  /** Full projected history. */
  messages(harnessSessionId: string): Promise<ChatMessage[]>;
  /** Subscribe to normalized events for ALL sessions; returns unsubscribe. Must auto-reconnect with backoff. */
  subscribe(onEvent: (e: HarnessEvent) => void): () => void;
}
