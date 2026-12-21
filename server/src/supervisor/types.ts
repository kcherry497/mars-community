// Supervisor contract: deterministic detectors fed by harness events, independent of the model.
import type { StopReason } from "@ia/shared";

export interface SupervisorProfile {
  turnDeadlineMs: number; // whole turn incl. recovery (default 600_000)
  generationDeadlineMs: number; // single attempt (default 180_000)
  noProgressMs: number; // no meaningful event (default 60_000)
  startupAllowanceMs: number; // extra allowance before first event (default 30_000)
  toolCallBudget: number; // per turn across attempts (default 20)
  repeatedToolThreshold: number; // identical normalized calls without progress (default 3)
  cycleMinRepeats: number; // A->B->A->B counts as 2 repeats of a length-2 cycle (default 2 => 4 calls)
  repeatedTextThreshold: number; // substantial repeated blocks (default 4)
  repeatedTextMinChars: number; // block size considered "substantial" (default 80)
  maxCorrectiveAttempts: number; // default 1
}

export const DEFAULT_PROFILE: SupervisorProfile = {
  turnDeadlineMs: 600_000,
  generationDeadlineMs: 180_000,
  noProgressMs: 60_000,
  startupAllowanceMs: 30_000,
  toolCallBudget: 20,
  repeatedToolThreshold: 3,
  cycleMinRepeats: 2,
  repeatedTextThreshold: 4,
  repeatedTextMinChars: 80,
  maxCorrectiveAttempts: 1,
};

export type DetectorInput =
  | { kind: "attempt.start"; at: number }
  | { kind: "text"; at: number; delta: string }
  | { kind: "reasoning"; at: number; delta: string }
  | { kind: "tool.start"; at: number; tool: string; input: unknown; callId?: string }
  | { kind: "tool.end"; at: number; tool: string; ok: boolean; output?: string; callId?: string }
  | { kind: "tick"; at: number };

export interface Verdict {
  stop: boolean;
  reason?: StopReason;
  detail?: string;
}

/**
 * Pure, deterministic per-turn state machine. Serializable state so budgets survive restarts.
 * One monitor covers the whole user turn, across attempts:
 * - "attempt.start" begins a new attempt: it resets per-attempt clocks and text segmentation, and CLEARS a
 *   recoverable verdict (generation_deadline, no_progress, repeated_tool, tool_cycle, repeated_text) so a
 *   corrective attempt can run. turn_deadline and tool_budget verdicts are final and are never cleared.
 * - Tool counters, tool history and startedAt persist across attempts.
 * - After a stop verdict, further feeds (other than attempt.start) return the same verdict.
 */
export interface TurnMonitor {
  feed(input: DetectorInput): Verdict;
  /** JSON-serializable snapshot (counters, deadlines) for persistence. */
  snapshot(): unknown;
}
