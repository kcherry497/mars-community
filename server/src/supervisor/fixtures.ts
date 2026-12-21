import { DEFAULT_PROFILE } from "./types";
import type { DetectorInput, SupervisorProfile } from "./types";

export const longParagraph =
  "The supervisor reads each event in order and records enough information to make the same decision after a restart.";
export const loopUnit = "This model keeps returning to the same sentence with no breaks. ";
export const shortLine = "Let me check the config file again.";

export function streamText(base: number, text: string, size = 16): DetectorInput[] {
  if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("Chunk size must be a positive integer");
  const events: DetectorInput[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    events.push({ kind: "text", at: base + events.length, delta: text.slice(offset, offset + size) });
  }
  return events;
}

export function turnDeadlineEvents(base: number, profile: SupervisorProfile): DetectorInput[] {
  const events: DetectorInput[] = [];
  for (let elapsed = 0; elapsed < profile.turnDeadlineMs; elapsed += profile.noProgressMs) {
    events.push({ kind: "reasoning", at: base + elapsed, delta: "Still working" });
  }
  events.push({ kind: "reasoning", at: base + profile.turnDeadlineMs, delta: "Still working" });
  events.push({ kind: "tick", at: base + profile.turnDeadlineMs + 1 });
  return events;
}

export function generationDeadlineEvents(base: number, profile: SupervisorProfile): DetectorInput[] {
  const limit = profile.generationDeadlineMs;
  const nextAttempt = base + limit;
  return [
    { kind: "tick", at: nextAttempt },
    { kind: "attempt.start", at: nextAttempt },
    { kind: "tick", at: nextAttempt + 1 },
    { kind: "tick", at: nextAttempt + limit },
    { kind: "tick", at: nextAttempt + limit + 1 },
  ];
}

export function progressDeadlineEvents(base: number): DetectorInput[] {
  const firstOutput = base + DEFAULT_PROFILE.startupAllowanceMs;
  const limit = firstOutput + DEFAULT_PROFILE.noProgressMs;
  return [
    { kind: "text", at: firstOutput, delta: "Starting the answer" },
    { kind: "tick", at: limit - 1 },
    { kind: "tick", at: limit },
    { kind: "tick", at: limit + 1 },
  ];
}

export function startupDeadlineEvents(base: number): DetectorInput[] {
  const limit = base + DEFAULT_PROFILE.noProgressMs + DEFAULT_PROFILE.startupAllowanceMs;
  return [limit - 1, limit, limit + 1].map((at) => ({ kind: "tick", at }));
}

export function runningToolEvents(base: number): DetectorInput[] {
  const start = base + 1;
  const limit = start + DEFAULT_PROFILE.noProgressMs * 3;
  return [
    { kind: "tool.start", at: start, tool: "build", input: {} },
    { kind: "tick", at: start + DEFAULT_PROFILE.noProgressMs + 1 },
    { kind: "tick", at: limit },
    { kind: "tick", at: limit + 1 },
  ];
}

interface FixtureCall { tool: string; input?: unknown; output?: string; ok?: boolean }

export function toolCallEvents(base: number, calls: FixtureCall[]): DetectorInput[] {
  return calls.flatMap(({ tool, input, output, ok = true }, index): DetectorInput[] => [
    { kind: "tool.start", at: base + index * 2, tool, input },
    { kind: "tool.end", at: base + index * 2 + 1, tool, output, ok },
  ]);
}

export function uniqueToolEvents(base: number, count: number): DetectorInput[] {
  return toolCallEvents(base, Array.from({ length: count }, (_, index) => ({
    tool: "lookup", input: { page: index }, output: `Result ${index}`,
  })));
}

export function toolBudgetEvents(base: number): DetectorInput[] {
  const calls = uniqueToolEvents(base, DEFAULT_PROFILE.toolCallBudget + 1);
  const nextAttempt = base + DEFAULT_PROFILE.toolCallBudget * 2;
  return [...calls.slice(0, -2), { kind: "attempt.start", at: nextAttempt }, calls.at(-2)!];
}

export function repeatedToolEvents(base: number): DetectorInput[] {
  return toolCallEvents(base, [
    { tool: "lookup", input: { z: ["  foo   bar ", { b: 2, a: 1 }], a: 3 }, output: " same result\n" },
    { tool: "lookup", input: { a: 3, z: ["foo\tbar", { a: 1, b: 2 }] }, output: "same   result", ok: false },
    { tool: "lookup", input: { a: 3, z: ["foo bar", { b: 2, a: 1 }] }, output: "same result" },
  ]);
}

export function toolCycleEvents(base: number, tools: string[]): DetectorInput[] {
  return toolCallEvents(base, [...tools, ...tools].map((tool) => ({ tool, input: {}, output: "same output" })));
}

export function changingOutputEvents(base: number): DetectorInput[] {
  return toolCallEvents(base, ["first", "second", "third"].map((output) => ({ tool: "lookup", input: {}, output })));
}

export function repeatedParagraphEvents(base: number, separator = "\n\n", count = 4): DetectorInput[] {
  const paragraphs = [longParagraph, `  ${longParagraph.toUpperCase()}  `, longParagraph, longParagraph];
  return streamText(base, paragraphs.slice(0, count).join(separator) + "\n");
}

export function unterminatedLoopEvents(base: number): DetectorInput[] {
  return streamText(base, loopUnit.repeat(16), loopUnit.length);
}

export function countingEvents(base: number): DetectorInput[] {
  const lines = Array.from({ length: 300 }, (_, index) => `${index + 1}\n`);
  return streamText(base, lines.join(""));
}

export function repeatedReasoningEvents(base: number): DetectorInput[] {
  return streamText(base, `${longParagraph}\n\n`.repeat(10) + loopUnit.repeat(16))
    .filter((event) => event.kind === "text")
    .map(({ at, delta }) => ({ kind: "reasoning", at, delta }));
}
