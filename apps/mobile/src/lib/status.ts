// Ported from clients/web/src/status.ts, plus the mobile run-phase line.
import type { RunStatus, StopReason } from "@ia/shared";

/**
 * Plain-language explanation for every stop reason (docs/API.md, "Stop reasons
 * clients should explain"). A Record keyed by StopReason, so adding a reason to
 * the shared contract fails the typecheck until it is explained here.
 */
export const STOP_REASON_TEXT: Record<StopReason, string> = {
  user_stop: "You stopped this reply.",
  turn_deadline: "The whole turn, including any recovery attempt, ran past its time limit.",
  generation_deadline: "One attempt ran past its time limit.",
  no_progress: "The model stopped making progress (no new output or tool activity for too long).",
  tool_budget: "The reply used up its budget of tool calls.",
  repeated_tool: "The model kept calling the same tool with the same input.",
  tool_cycle: "The model got stuck cycling through the same tool calls.",
  repeated_text: "The model kept repeating the same text.",
  provider_error: "The model provider returned an error.",
  harness_error: "The agent harness reported an error.",
  restart_reconcile: "The gateway restarted before it could confirm the message was sent to the model.",
};

/** Reasons that end the turn for good: the supervisor never starts a corrective attempt after these. */
export const FINAL_STOP_REASONS: ReadonlySet<StopReason> = new Set<StopReason>(["user_stop", "turn_deadline", "tool_budget"]);

/** Reasons the supervisor may recover from with a corrective attempt. */
export const RECOVERABLE_STOP_REASONS: ReadonlySet<StopReason> = new Set<StopReason>([
  "generation_deadline",
  "no_progress",
  "repeated_tool",
  "tool_cycle",
  "repeated_text",
]);

const STATUS_LABEL: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  cancelling: "Stopping",
  recovering: "Recovering",
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
  uncertain: "Uncertain",
};

export function statusLabel(status: RunStatus): string {
  return STATUS_LABEL[status];
}

export function explainStopReason(reason: StopReason | null | undefined): string | null {
  if (!reason) return null;
  return STOP_REASON_TEXT[reason] ?? null;
}

/**
 * One human-readable line for a run's state: "<Status>: <why>. <what happens next> <detail>".
 * `detail` is the gateway's fixed sentence (never raw harness output); it is shown as text,
 * and skipped when it merely repeats the explanation.
 */
export function describeRun(status: RunStatus, stopReason?: StopReason | null, detail?: string | null): string {
  const parts: string[] = [];
  const why = explainStopReason(stopReason);
  if (why) parts.push(why);
  if (status === "recovering") {
    parts.push("Trying a corrective attempt.");
  } else if (status === "uncertain" && !why) {
    parts.push("The outcome could not be confirmed.");
  } else if ((status === "interrupted" || status === "failed") && stopReason && FINAL_STOP_REASONS.has(stopReason) && stopReason !== "user_stop") {
    parts.push("This is final; send a new message to continue.");
  }
  const d = detail?.trim();
  if (d && !parts.some((p) => sameSentence(p, d))) parts.push(d);
  const label = statusLabel(status);
  return parts.length ? `${label}: ${parts.join(" ")}` : label;
}

function sameSentence(a: string, b: string): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/[.\s]+$/g, "").trim();
  return norm(a) === norm(b);
}

/** Statuses that deserve an inline note in the transcript (not just the header badge). */
export function needsRunNote(status: RunStatus): boolean {
  return status === "recovering" || status === "interrupted" || status === "failed" || status === "uncertain";
}

// ---------- Mobile run-phase line ----------

export type Phase =
  | "idle"
  | "connecting"
  | "queued"
  | "thinking"
  | "receiving"
  | "tool"
  | "recovering"
  | "stopping"
  | "completed"
  | "interrupted"
  | "failed"
  | "uncertain";

export interface PhaseInput {
  run: { status: RunStatus; stopReason: StopReason | null; detail: string | null } | null;
  /** Live event-stream state; anything but "live" means we are (re)connecting. */
  stream: "connecting" | "live" | "waiting" | "stopped" | null;
  /** Most recent tool call of the active run that has not ended. */
  activeTool: { tool: string; title?: string | undefined } | null;
  /** A text or reasoning delta has arrived for the active run. */
  receiving: boolean;
}

export interface PhaseView {
  phase: Phase;
  /** Short label for the status line. */
  label: string;
  /** The stop-reason sentence (describeRun) when there is something to explain. */
  sentence: string | null;
  /** True while the run can still be stopped. */
  active: boolean;
}

/**
 * The run state the chat header shows: connecting, receiving, running a tool,
 * recovering, completed, interrupted, failed, uncertain — with the stop-reason sentence.
 */
export function runPhase(input: PhaseInput): PhaseView {
  const run = input.run;
  if (!run) return { phase: "idle", label: "", sentence: null, active: false };
  const explain = (): string | null => (run.stopReason || run.detail || run.status === "uncertain" || run.status === "recovering" ? describeRun(run.status, run.stopReason, run.detail) : null);
  switch (run.status) {
    case "completed":
    case "interrupted":
    case "failed":
    case "uncertain":
      return { phase: run.status, label: statusLabel(run.status), sentence: explain(), active: false };
  }
  if (input.stream !== "live") return { phase: "connecting", label: "Connecting…", sentence: null, active: true };
  switch (run.status) {
    case "cancelling":
      return { phase: "stopping", label: "Stopping…", sentence: null, active: true };
    case "recovering":
      return { phase: "recovering", label: "Recovering", sentence: explain(), active: true };
    case "queued":
      return { phase: "queued", label: "Queued", sentence: null, active: true };
  }
  if (input.activeTool) {
    return { phase: "tool", label: `Running a tool: ${input.activeTool.title || input.activeTool.tool}`, sentence: null, active: true };
  }
  if (input.receiving) return { phase: "receiving", label: "Receiving…", sentence: null, active: true };
  return { phase: "thinking", label: "Waiting for the model…", sentence: null, active: true };
}
