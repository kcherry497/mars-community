import type { StopReason } from "@ia/shared";
import {
  appendPartialLine,
  isMarkupLine,
  normalizedToolKey,
  normalizeOutput,
  segmentCompletedLine,
  TEXT_WINDOW_LIMIT,
} from "./normalize";
import type { LineEntry, TextSegmentation } from "./normalize";
import type { DetectorInput, SupervisorProfile, TurnMonitor, Verdict } from "./types";

const TOOL_HISTORY_LIMIT = 32;
const TEXT_HISTORY_LIMIT = 64;
const LINE_HISTORY_LIMIT = 64;
const MAX_LINE_PERIOD = 16;
const UNTERMINATED_WINDOW_LIMIT = 4096;
const UNTERMINATED_MIN_RUN = 1024;
const SNAPSHOT_VERSION = 2;

const monitorReasons = [
  "turn_deadline", "generation_deadline", "no_progress", "tool_budget", "repeated_tool", "tool_cycle", "repeated_text",
] as const satisfies readonly StopReason[];

type MonitorReason = typeof monitorReasons[number];
type StopVerdict = { stop: true; reason: MonitorReason; detail: string };
type PendingTool = { name: string; key: string; at: number; callId: string | null };
type CompletedTool = { key: string; output: string; ok: boolean };
type TextState = TextSegmentation & { blocks: string[]; lineHistory: LineEntry[] };

interface MonitorSnapshot {
  version: typeof SNAPSHOT_VERSION;
  startedAt: number;
  attemptStartedAt: number;
  lastProgressAt: number;
  sawMeaningfulInAttempt: boolean;
  toolCallsStarted: number;
  pendingToolStarts: PendingTool[];
  completedToolCalls: CompletedTool[];
  text: TextState;
  verdict: StopVerdict | null;
}

const CONTINUE: Verdict = Object.freeze({ stop: false });

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isArrayOf<T>(value: unknown, check: (item: unknown) => item is T, limit: number): value is T[] {
  if (!Array.isArray(value) || value.length > limit) return false;
  for (const item of value) {
    if (!check(item)) return false;
  }
  return true;
}

function isBoundedText(value: unknown): value is string {
  return typeof value === "string" && value.length <= TEXT_WINDOW_LIMIT;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPendingTool(value: unknown): value is PendingTool {
  return isRecord(value) && Object.keys(value).length === 4 && typeof value.name === "string"
    && typeof value.key === "string" && isFiniteNumber(value.at)
    && (value.callId === null || typeof value.callId === "string");
}

function isCompletedTool(value: unknown): value is CompletedTool {
  return isRecord(value) && Object.keys(value).length === 3 && typeof value.key === "string"
    && typeof value.output === "string" && typeof value.ok === "boolean";
}

function isLineEntry(value: unknown): value is LineEntry {
  return isRecord(value) && Object.keys(value).length === 2
    && isNonnegativeInteger(value.hash) && isNonnegativeInteger(value.chars);
}

function isNormalizedBlock(value: unknown): value is string {
  // Lowercasing can expand a raw character, for example U+0130.
  return typeof value === "string" && value.length <= TEXT_WINDOW_LIMIT * 2;
}

function isTextState(value: unknown): value is TextState {
  return isRecord(value) && Object.keys(value).length === 7
    && isArrayOf(value.blocks, isNormalizedBlock, TEXT_HISTORY_LIMIT)
    && isArrayOf(value.lineHistory, isLineEntry, LINE_HISTORY_LIMIT)
    && isBoundedText(value.partialLine) && !value.partialLine.includes("\n")
    && typeof value.lineStart === "string" && value.lineStart.length <= 3
    && typeof value.overflowed === "boolean"
    && (value.overflowed ? value.partialLine.length === TEXT_WINDOW_LIMIT
      : value.lineStart === value.partialLine.trimStart().slice(0, 3))
    && (value.fence === null || (isBoundedText(value.fence) && /^(?:`{3,}|~{3,})$/.test(value.fence)))
    && (value.paragraph === null || isBoundedText(value.paragraph));
}

function isStopVerdict(value: unknown): value is StopVerdict {
  return isRecord(value) && Object.keys(value).length === 3 && value.stop === true
    && monitorReasons.some((reason) => reason === value.reason) && typeof value.detail === "string";
}

function isSnapshot(value: unknown): value is MonitorSnapshot {
  return isRecord(value) && Object.keys(value).length === 10 && value.version === SNAPSHOT_VERSION
    && isFiniteNumber(value.startedAt) && isFiniteNumber(value.attemptStartedAt)
    && isFiniteNumber(value.lastProgressAt) && typeof value.sawMeaningfulInAttempt === "boolean"
    && isNonnegativeInteger(value.toolCallsStarted) && isArrayOf(value.pendingToolStarts, isPendingTool, value.toolCallsStarted)
    && isArrayOf(value.completedToolCalls, isCompletedTool, TOOL_HISTORY_LIMIT)
    && isTextState(value.text) && (value.verdict === null || isStopVerdict(value.verdict));
}

function emptyText(): TextState {
  return { blocks: [], lineHistory: [], partialLine: "", lineStart: "", overflowed: false, paragraph: "", fence: null };
}

function initialState(startedAt: number, restored: unknown): MonitorSnapshot {
  if (restored !== undefined) {
    // Reject v1 because its text and tool shapes differ and the gateway never deployed it.
    if (!isSnapshot(restored)) throw new Error("Invalid supervisor monitor snapshot (expected version 2 state)");
    // Persisted startedAt takes precedence so restarting cannot renew the turn deadline.
    const state = structuredClone(restored);
    if (state.verdict) Object.freeze(state.verdict);
    return state;
  }

  return {
    version: SNAPSHOT_VERSION,
    startedAt,
    attemptStartedAt: startedAt,
    lastProgressAt: startedAt,
    sawMeaningfulInAttempt: false,
    toolCallsStarted: 0,
    pendingToolStarts: [],
    completedToolCalls: [],
    text: emptyText(),
    verdict: null,
  };
}

function turnDeadline(state: MonitorSnapshot, profile: SupervisorProfile, at: number): StopVerdict | undefined {
  if (at - state.startedAt > profile.turnDeadlineMs) {
    return { stop: true, reason: "turn_deadline", detail: "Turn deadline exceeded" };
  }
}

function attemptDeadline(state: MonitorSnapshot, profile: SupervisorProfile, at: number): StopVerdict | undefined {
  if (at - state.attemptStartedAt > profile.generationDeadlineMs) {
    return { stop: true, reason: "generation_deadline", detail: "Generation deadline exceeded for this attempt" };
  }
  if (state.pendingToolStarts.length > 0) {
    if (state.pendingToolStarts.some((tool) => at - tool.at > profile.noProgressMs * 3)) {
      return { stop: true, reason: "no_progress", detail: "Running tool deadline exceeded" };
    }
  } else {
    const sawProgress = state.sawMeaningfulInAttempt;
    const since = sawProgress ? state.lastProgressAt : state.attemptStartedAt;
    const allowance = profile.noProgressMs + (sawProgress ? 0 : profile.startupAllowanceMs);
    if (at - since > allowance) {
      return { stop: true, reason: "no_progress", detail: "No meaningful progress within the allowed time" };
    }
  }
}

function sameCall(left: CompletedTool, right: CompletedTool): boolean {
  return left.key === right.key && left.output === right.output;
}

function toolPattern(history: CompletedTool[], profile: SupervisorProfile): StopVerdict | undefined {
  const latest = history.at(-1);
  const threshold = profile.repeatedToolThreshold;
  if (latest && threshold > 0 && history.length >= threshold
    && history.slice(-threshold).every((call) => sameCall(call, latest))) {
    return { stop: true, reason: "repeated_tool", detail: "Repeated tool call with identical output" };
  }

  for (const period of [2, 3]) {
    const length = period * profile.cycleMinRepeats;
    if (length < period || history.length < length) continue;
    const tail = history.slice(-length);
    const pattern = tail.slice(0, period);
    if (new Set(pattern.map((call) => call.key)).size >= 2
      && tail.every((call, index) => {
        const expected = pattern[index % period];
        return expected !== undefined && sameCall(call, expected);
      })) {
      return { stop: true, reason: "tool_cycle", detail: `Repeated cycle of ${period} tool calls` };
    }
  }
}

function recordToolEnd(state: MonitorSnapshot, input: Extract<DetectorInput, { kind: "tool.end" }>): void {
  const { callId } = input;
  let index = callId === undefined ? -1 : state.pendingToolStarts.findIndex((tool) => tool.callId === callId);
  if (index < 0) {
    index = state.pendingToolStarts.findLastIndex((tool) =>
      tool.name === input.tool && (callId === undefined || tool.callId === null));
  }
  const pending = index < 0 ? undefined : state.pendingToolStarts.splice(index, 1)[0];
  const key = pending?.key ?? normalizedToolKey(input.tool, undefined);
  state.completedToolCalls.push({ key, output: normalizeOutput(input.output), ok: input.ok });
  if (state.completedToolCalls.length > TOOL_HISTORY_LIMIT) state.completedToolCalls.shift();
}

function repeatedLineCycle(history: LineEntry[], profile: SupervisorProfile): boolean {
  const threshold = profile.repeatedTextThreshold;
  if (threshold <= 0) return false;
  for (let period = 1; period <= MAX_LINE_PERIOD && period * threshold <= history.length; period++) {
    const chars = history.slice(-period).reduce((total, line) => total + line.chars, 0);
    // A cycle made only of code, table or quote lines never counts.
    if (chars === 0) continue;
    const repeats = Math.max(threshold, Math.ceil(profile.repeatedTextMinChars * threshold / chars));
    // Cycles too thin to reach the character target must fill the whole history. Capping the span rather
    // than the repeat count keeps a longer candidate period from stopping a tiny repeated line earlier.
    const length = Math.min(period * repeats, LINE_HISTORY_LIMIT);
    if (length > history.length) continue;
    const tail = history.slice(-length);
    if (tail.every((line, index) => index < period || line.hash === tail[index - period]?.hash)) return true;
  }
  return false;
}

function reversedZ(window: string): Uint16Array {
  const size = window.length;
  const z = new Uint16Array(size);
  let left = 0;
  let right = 0;
  for (let index = 1; index < size; index++) {
    let match = index < right ? Math.min(right - index, z[index - left] ?? 0) : 0;
    while (index + match < size && window[size - 1 - match] === window[size - 1 - index - match]) match++;
    z[index] = match;
    if (index + match > right) {
      left = index;
      right = index + match;
    }
  }
  return z;
}

function hasPeriodicSuffix(text: TextSegmentation, threshold: number): boolean {
  if (threshold <= 0 || isMarkupLine(text)) return false;
  const window = text.partialLine.slice(-UNTERMINATED_WINDOW_LIMIT);
  // A 1024-character run leaves rules, separators and short padding lines legal.
  if (window.length < Math.max(40 * threshold, UNTERMINATED_MIN_RUN)) return false;
  // The reversed Z-function tests all candidate periods in linear time per feed.
  const z = reversedZ(window);
  for (let unit = 40; unit <= 1000 && unit * threshold <= window.length; unit++) {
    const run = Math.max(unit * threshold, UNTERMINATED_MIN_RUN);
    if ((z[unit] ?? 0) >= run - unit) return true;
  }
  return false;
}

function recordCompletedLine(text: TextState, profile: SupervisorProfile): StopVerdict | undefined {
  const { state, blocks, line } = segmentCompletedLine(text, profile.repeatedTextMinChars);
  Object.assign(text, state);
  const threshold = profile.repeatedTextThreshold;
  for (const block of blocks) {
    text.blocks.push(block);
    if (text.blocks.length > TEXT_HISTORY_LIMIT) text.blocks.shift();
    if (threshold > 0 && text.blocks.filter((previous) => previous === block).length >= threshold) {
      return { stop: true, reason: "repeated_text", detail: "Repeated text block" };
    }
  }

  if (line !== null) {
    text.lineHistory.push(line);
    if (text.lineHistory.length > LINE_HISTORY_LIMIT) text.lineHistory.shift();
    if (repeatedLineCycle(text.lineHistory, profile)) {
      return { stop: true, reason: "repeated_text", detail: "Repeated lines" };
    }
  }
}

function recordText(text: TextState, delta: string, profile: SupervisorProfile): StopVerdict | undefined {
  let offset = 0;
  for (let newline = delta.indexOf("\n"); newline >= 0; newline = delta.indexOf("\n", offset)) {
    Object.assign(text, appendPartialLine(text, delta.slice(offset, newline)));
    const verdict = recordCompletedLine(text, profile);
    if (verdict) return verdict;
    offset = newline + 1;
  }

  Object.assign(text, appendPartialLine(text, delta.slice(offset)));
  if (hasPeriodicSuffix(text, profile.repeatedTextThreshold)) {
    return { stop: true, reason: "repeated_text", detail: "Repeated pattern in unterminated text" };
  }
}

export function createTurnMonitor(profile: SupervisorProfile, startedAt: number, restored?: unknown): TurnMonitor {
  const state = initialState(startedAt, restored);

  function stop(verdict: StopVerdict): Verdict {
    state.verdict = Object.freeze(verdict);
    return state.verdict;
  }

  return {
    feed(input: DetectorInput): Verdict {
      if (input.kind === "attempt.start") {
        if (state.verdict?.reason === "turn_deadline" || state.verdict?.reason === "tool_budget") return state.verdict;
        state.verdict = null;
        const expired = turnDeadline(state, profile, input.at);
        if (expired) return stop(expired);
        state.attemptStartedAt = input.at;
        state.lastProgressAt = input.at;
        state.sawMeaningfulInAttempt = false;
        // Interrupted tool clocks must neither suppress stalling nor time out the new attempt.
        state.pendingToolStarts = [];
        state.text = emptyText();
        return CONTINUE;
      }

      if (state.verdict) return state.verdict;
      const expired = turnDeadline(state, profile, input.at) ?? attemptDeadline(state, profile, input.at);
      if (expired) return stop(expired);

      switch (input.kind) {
        case "tick":
          return CONTINUE;
        case "tool.start":
          if (input.callId !== undefined && state.pendingToolStarts.some((tool) => tool.callId === input.callId)) break;
          if (state.toolCallsStarted >= profile.toolCallBudget) {
            return stop({ stop: true, reason: "tool_budget", detail: "Per-turn tool call budget exhausted" });
          }
          state.pendingToolStarts.push({
            name: input.tool, key: normalizedToolKey(input.tool, input.input), at: input.at, callId: input.callId ?? null,
          });
          state.toolCallsStarted++;
          break;
        case "tool.end":
          recordToolEnd(state, input);
          break;
      }

      state.lastProgressAt = input.at;
      state.sawMeaningfulInAttempt = true;
      const verdict = input.kind === "tool.end" ? toolPattern(state.completedToolCalls, profile)
        : input.kind === "text" ? recordText(state.text, input.delta, profile) : undefined;
      return verdict ? stop(verdict) : CONTINUE;
    },
    snapshot(): unknown {
      return structuredClone(state);
    },
  };
}
