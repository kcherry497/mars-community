import { describe, expect, test } from "bun:test";
import type { StopReason } from "@ia/shared";
import { describeRun, explainStopReason, FINAL_STOP_REASONS, needsRunNote, RECOVERABLE_STOP_REASONS, STOP_REASON_TEXT } from "../src/status.ts";

/** The reasons docs/API.md says clients must explain, read from the doc itself. */
async function documentedReasons(): Promise<string[]> {
  const doc = await Bun.file(new URL("../../../docs/API.md", import.meta.url)).text();
  const section = doc.split("## Stop reasons clients should explain")[1];
  if (!section) throw new Error("docs/API.md lost its stop-reason section");
  const body = section.split("\n## ")[0] ?? "";
  // Reason names are the backticked snake_case words at the start of each list item.
  return [...body.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]!).filter((r) => !r.includes("detail"));
}

describe("stop-reason explanations", () => {
  test("every reason in docs/API.md has a non-empty explanation, and none is invented", async () => {
    const documented = await documentedReasons();
    expect(documented.length).toBeGreaterThanOrEqual(11);
    for (const r of documented) expect(explainStopReason(r as StopReason)?.length ?? 0).toBeGreaterThan(10);
    expect(Object.keys(STOP_REASON_TEXT).sort()).toEqual([...new Set(documented)].sort());
  });

  test("turn_deadline is final; generation_deadline is recoverable (the contract split)", () => {
    expect(FINAL_STOP_REASONS.has("turn_deadline")).toBe(true);
    expect(FINAL_STOP_REASONS.has("tool_budget")).toBe(true);
    expect(RECOVERABLE_STOP_REASONS.has("generation_deadline")).toBe(true);
    expect(RECOVERABLE_STOP_REASONS.has("turn_deadline")).toBe(false);
    expect(STOP_REASON_TEXT.turn_deadline).toContain("whole turn");
    expect(STOP_REASON_TEXT.generation_deadline).toContain("One attempt");
  });

  test("describeRun says what happens next", () => {
    expect(describeRun("recovering", "repeated_text", null)).toBe("Recovering: The model kept repeating the same text. Trying a corrective attempt.");
    expect(describeRun("interrupted", "turn_deadline", null)).toContain("This is final");
    expect(describeRun("interrupted", "user_stop", null)).toBe("Interrupted: You stopped this reply.");
    expect(describeRun("uncertain", null, null)).toBe("Uncertain: The outcome could not be confirmed.");
    expect(describeRun("running", null, null)).toBe("Running");
  });

  test("the gateway's fixed detail sentence is appended once, not duplicated", () => {
    const d = "The gateway restarted before it could confirm the message was sent to the model.";
    expect(describeRun("uncertain", "restart_reconcile", d)).toBe(`Uncertain: ${d}`);
    expect(describeRun("failed", "provider_error", "Rate limited by the provider.")).toBe(
      "Failed: The model provider returned an error. Rate limited by the provider.",
    );
  });

  test("an unknown future reason degrades to the status and detail", () => {
    expect(describeRun("failed", "brand_new" as StopReason, "Something.")).toBe("Failed: Something.");
  });

  test("notes are shown for recovering and abnormal endings only", () => {
    expect(["recovering", "interrupted", "failed", "uncertain"].every((s) => needsRunNote(s as never))).toBe(true);
    expect(["queued", "running", "cancelling", "completed"].some((s) => needsRunNote(s as never))).toBe(false);
  });
});
