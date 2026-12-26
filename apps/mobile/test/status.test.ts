import { describe, expect, test } from "bun:test";
import type { StopReason } from "@ia/shared";
import { describeRun, explainStopReason, FINAL_STOP_REASONS, needsRunNote, RECOVERABLE_STOP_REASONS, runPhase, STOP_REASON_TEXT } from "../src/lib/status";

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
    expect(FINAL_STOP_REASONS.has("generation_deadline")).toBe(false);
    expect(describeRun("recovering", "generation_deadline", null)).not.toContain("This is final");
    expect(describeRun("failed", "generation_deadline", null)).not.toContain("This is final");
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

describe("runPhase (mobile run-state line)", () => {
  const run = (status: import("@ia/shared").RunStatus, stopReason: StopReason | null = null, detail: string | null = null) => ({ status, stopReason, detail });

  test("active runs: connecting until the stream is live, then queued / waiting / receiving / tool / recovering / stopping", () => {
    expect(runPhase({ run: run("running"), stream: "connecting", activeTool: null, receiving: true }).phase).toBe("connecting");
    expect(runPhase({ run: run("running"), stream: "waiting", activeTool: null, receiving: false }).label).toBe("Connecting…");
    expect(runPhase({ run: run("queued"), stream: "live", activeTool: null, receiving: false }).phase).toBe("queued");
    expect(runPhase({ run: run("running"), stream: "live", activeTool: null, receiving: false }).phase).toBe("thinking");
    expect(runPhase({ run: run("running"), stream: "live", activeTool: null, receiving: true }).phase).toBe("receiving");
    const tool = runPhase({ run: run("running"), stream: "live", activeTool: { tool: "ia_render_chart", title: "Sales chart" }, receiving: true });
    expect(tool.phase).toBe("tool");
    expect(tool.label).toBe("Running a tool: Sales chart");
    const rec = runPhase({ run: run("recovering", "repeated_text"), stream: "live", activeTool: null, receiving: true });
    expect(rec.phase).toBe("recovering");
    expect(rec.sentence).toBe("Recovering: The model kept repeating the same text. Trying a corrective attempt.");
    expect(runPhase({ run: run("cancelling"), stream: "live", activeTool: null, receiving: true }).phase).toBe("stopping");
    expect(runPhase({ run: run("running"), stream: "live", activeTool: null, receiving: false }).active).toBe(true);
  });

  test("terminal runs carry the stop-reason sentence and are not stoppable", () => {
    const stopped = runPhase({ run: run("interrupted", "user_stop"), stream: "live", activeTool: null, receiving: true });
    expect(stopped).toEqual({ phase: "interrupted", label: "Interrupted", sentence: "Interrupted: You stopped this reply.", active: false });
    const failed = runPhase({ run: run("failed", "provider_error", "Rate limited by the provider."), stream: "connecting", activeTool: null, receiving: false });
    expect(failed.sentence).toBe("Failed: The model provider returned an error. Rate limited by the provider.");
    expect(runPhase({ run: run("uncertain"), stream: null, activeTool: null, receiving: false }).sentence).toBe("Uncertain: The outcome could not be confirmed.");
    expect(runPhase({ run: run("completed"), stream: null, activeTool: null, receiving: true })).toEqual({ phase: "completed", label: "Completed", sentence: null, active: false });
    expect(runPhase({ run: null, stream: null, activeTool: null, receiving: false }).phase).toBe("idle");
  });
});
