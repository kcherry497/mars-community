import { describe, expect, test } from "bun:test";
import type { AppEvent, ChatMessage } from "@ia/shared";
import { activeTool, addRunNote, applyEvent, applyEvents, emptyTranscript, fromHistory, toolLabel, toolLine, type TPart } from "../src/lib/transcript";

let seq = 0;
const ev = <T extends AppEvent["type"]>(type: T, body: Record<string, unknown>): AppEvent => ({ type, seq: ++seq, sessionId: "s_1", at: 0, ...body }) as AppEvent;
const texts = (parts: TPart[]) => parts.filter((p) => p.kind === "text" || p.kind === "reasoning").map((p) => (p as { text: string }).text);

describe("transcript reducer", () => {
  test("history maps every ChatPart kind", () => {
    const history: ChatMessage[] = [
      { id: "u1", role: "user", createdAt: 0, parts: [{ type: "text", text: "hi" }, { type: "attachment", attachment: { id: "a_1", name: "p.png", mime: "image/png", size: 3 } }] },
      {
        id: "m1",
        role: "assistant",
        createdAt: 0,
        parts: [
          { type: "reasoning", text: "think" },
          { type: "tool", tool: "ia_create_pdf", status: "completed", title: "doc" },
          { type: "text", text: "done" },
          { type: "artifact", artifact: { name: "a.pdf", mime: "application/pdf", size: 9, createdAt: 1, url: "/v1/sessions/s_1/files/a.pdf" } },
        ],
        error: "Stopped",
      },
    ];
    const s = fromHistory(history);
    expect(s.messages.map((m) => m.parts.map((p) => p.kind))).toEqual([
      ["text", "attachment"],
      ["reasoning", "tool", "text", "artifact"],
    ]);
    expect(s.messages[1]!.error).toBe("Stopped");
  });

  test("deltas append to their part; user messages are not duplicated on replay", () => {
    const user = ev("message.user", { runId: "r1", messageId: "u1", text: "hello", attachments: [] });
    let s = applyEvent(emptyTranscript(), user);
    s = applyEvent(s, user);
    s = applyEvents(s, [
      ev("reasoning.delta", { runId: "r1", messageId: "m1", partId: "pr", delta: "hmm" }),
      ev("text.delta", { runId: "r1", messageId: "m1", partId: "p1", delta: "Hel" }),
      ev("text.delta", { runId: "r1", messageId: "m1", partId: "p1", delta: "lo" }),
    ]);
    expect(s.messages.length).toBe(2);
    expect(s.messages[1]!.parts.map((p) => p.kind)).toEqual(["reasoning", "text"]);
    expect(texts(s.messages[1]!.parts)).toEqual(["hmm", "Hello"]);
    expect(s.receivedRuns.r1).toBe(true);
  });

  test("tool lines update in place, tracking the open tool for the phase line", () => {
    let s = applyEvent(emptyTranscript(), ev("text.delta", { runId: "r1", messageId: "m1", partId: "p1", delta: "x" }));
    s = applyEvent(s, ev("tool.start", { runId: "r1", callId: "c1", tool: "ia_render_chart", title: "Chart" }));
    expect(activeTool(s, "r1")).toEqual({ tool: "ia_render_chart", title: "Chart" });
    s = applyEvent(s, ev("tool.end", { runId: "r1", callId: "c1", tool: "ia_render_chart", ok: false }));
    expect(activeTool(s, "r1")).toBeNull();
    const tools = s.messages[0]!.parts.filter((p) => p.kind === "tool");
    expect(tools).toEqual([{ kind: "tool", key: "tool:c1", tool: "ia_render_chart", status: "error", title: undefined }]);
    expect(toolLine("ia_render_chart", "error")).toBe("Drew chart — failed");
    expect(toolLabel("ia_describe_image", "running")).toBe("Looking at the image");
    expect(toolLabel("some_new_tool", "completed")).toBe("some new tool");
  });

  test("tool/artifact lines before any text go to a run block; terminal status clears open tools", () => {
    let s = applyEvent(emptyTranscript(), ev("tool.start", { runId: "r2", callId: "c9", tool: "read" }));
    s = applyEvent(s, ev("artifact", { runId: "r2", artifact: { name: "x.png", mime: "image/png", size: 1, createdAt: 1, url: "/v1/x" } }));
    expect(s.messages.length).toBe(1);
    expect(s.messages[0]!.id.startsWith("run:r2:")).toBe(true);
    expect(s.messages[0]!.parts.map((p) => p.kind)).toEqual(["tool", "artifact"]);
    s = applyEvent(s, ev("run.status", { runId: "r2", status: "interrupted", stopReason: "user_stop" }));
    expect(activeTool(s, "r2")).toBeNull();
    const note = s.messages[0]!.parts.at(-1)!;
    expect(note).toMatchObject({ kind: "note", status: "interrupted", text: "Interrupted: You stopped this reply." });
  });

  test("addRunNote only for statuses that need explaining; state objects are never mutated", () => {
    const before = emptyTranscript();
    expect(addRunNote(before, "r1", "completed", null, null)).toBe(before);
    const after = addRunNote(before, "r1", "failed", "provider_error", null);
    expect(before.messages.length).toBe(0);
    expect(after.messages[0]!.parts[0]).toMatchObject({ kind: "note", text: "Failed: The model provider returned an error." });
  });
});

describe("history snapshot + replayed events", () => {
  const user = (id: string, text: string): ChatMessage => ({ id, role: "user", createdAt: 0, parts: [{ type: "text", text }] });
  const reply = (id: string, ...parts: ChatMessage["parts"]): ChatMessage => ({ id, role: "assistant", createdAt: 0, parts });
  const chart = { name: "chart.png", mime: "image/png", size: 12, createdAt: 5, url: "/v1/sessions/s_1/files/chart.png" };

  test("replaying a turn the snapshot already holds rebuilds it from events: text once, in one part", () => {
    // Snapshot taken mid-run: it already has "Hello there"; the stream replays the run from its message.user.
    let s = fromHistory([user("u0", "earlier"), reply("m0", { type: "text", text: "old answer" }), user("u1", "go"), reply("m1", { type: "text", text: "Hello there" })]);
    s = applyEvents(s, [
      ev("message.user", { runId: "r1", messageId: "u1", text: "go", attachments: [] }),
      ev("run.status", { runId: "r1", status: "running" }),
      ev("text.delta", { runId: "r1", messageId: "m1", partId: "p1", delta: "Hello" }),
      ev("text.delta", { runId: "r1", messageId: "m1", partId: "p1", delta: " there" }),
    ]);
    expect(s.messages.map((m) => m.id)).toEqual(["u0", "m0", "u1", "m1"]);
    expect(texts(s.messages[3]!.parts)).toEqual(["Hello there"]);
    expect(s.messages[3]!.parts.length).toBe(1);
    expect(s.messages.slice(0, 2).every((m) => m.history)).toBe(true); // earlier turns are untouched
    expect(s.messages[2]!.history).toBeUndefined();
  });

  test("lines built from live events after the cut point are kept (e.g. an earlier run's note)", () => {
    let s = fromHistory([user("u1", "first"), reply("m1", { type: "text", text: "done" }), user("u2", "second")]);
    s = addRunNote(s, "r1", "interrupted", "user_stop", null);
    s = applyEvent(s, ev("message.user", { runId: "r2", messageId: "u2", text: "second", attachments: [] }));
    expect(s.messages.map((m) => m.id.split(":")[0])).toEqual(["u1", "m1", "run", "u2"]);
    expect(s.messages[2]!.parts[0]).toMatchObject({ kind: "note", status: "interrupted" });
  });

  test("a replayed user message that was already built from events is still ignored", () => {
    const u = ev("message.user", { runId: "r1", messageId: "u1", text: "hi", attachments: [] });
    let s = applyEvent(emptyTranscript(), u);
    s = applyEvent(s, ev("text.delta", { runId: "r1", messageId: "m1", partId: "p1", delta: "yo" }));
    expect(applyEvent(s, u)).toBe(s);
  });

  test("an artifact already in the snapshot is not added again by its replayed event; a new version is", () => {
    let s = fromHistory([user("u1", "draw"), reply("m1", { type: "text", text: "here" }, { type: "artifact", artifact: chart })]);
    s = applyEvent(s, ev("artifact", { runId: null, artifact: chart }));
    expect(s.messages.flatMap((m) => m.parts).filter((p) => p.kind === "artifact").length).toBe(1);
    s = applyEvent(s, ev("artifact", { runId: null, artifact: { ...chart, createdAt: 9, size: 30 } }));
    expect(s.messages.flatMap((m) => m.parts).filter((p) => p.kind === "artifact").length).toBe(2);
  });
});
