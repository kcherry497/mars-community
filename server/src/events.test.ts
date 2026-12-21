import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { AppEvent } from "@ia/shared";
import { openDb } from "./db.ts";
import { DEFAULT_COALESCE_MS, EventLog } from "./events.ts";

let db: Database;
afterEach(() => db?.close());

function seed(): Database {
  db = openDb(":memory:");
  db.query("INSERT INTO sessions(id, harness_session_id, title, provider_id, model_id, created, updated) VALUES ('s_1','h1','t','p','m',0,0)").run();
  return db;
}

function setup(coalesceMs = 30): EventLog {
  return new EventLog(seed(), () => 1, coalesceMs);
}

type Delta = Extract<AppEvent, { type: "text.delta" | "reasoning.delta" }>;
const isDelta = (e: AppEvent): e is Delta => e.type === "text.delta" || e.type === "reasoning.delta";

/** Concatenates every committed delta per (type, messageId, partId), in commit order. */
function reconstruct(events: readonly AppEvent[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (!isDelta(e)) continue;
    const key = `${e.type}/${e.messageId}/${e.partId}`;
    out.set(key, (out.get(key) ?? "") + e.delta);
  }
  return out;
}

test("sequences are monotonic per session and committed before publish", () => {
  const log = setup();
  const seen: number[] = [];
  log.subscribe("s_1", (e) => {
    seen.push(e.seq);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE seq = ?").get(e.seq)).toEqual({ n: 1 });
  });
  for (let i = 0; i < 5; i++) log.append("s_1", { type: "error", runId: null, message: `e${i}` });
  expect(seen).toEqual([1, 2, 3, 4, 5]);
  expect(db.query("SELECT last_seq FROM sessions").get()).toEqual({ last_seq: 5 });
});

test("text deltas are coalesced per part and flushed before the next event", async () => {
  const log = setup();
  for (let i = 0; i < 100; i++) log.appendDelta("s_1", { type: "text.delta", runId: "r", messageId: "m", partId: "p", delta: "x" });
  log.appendDelta("s_1", { type: "reasoning.delta", runId: "r", messageId: "m", partId: "q", delta: "think" });
  log.appendDelta("s_1", { type: "text.delta", runId: "r", messageId: "m", partId: "p", delta: "y" });
  expect(log.list("s_1", 0, 100)).toHaveLength(0);
  await Bun.sleep(60);
  const events = log.list("s_1", 0, 100);
  // The trailing "y" joins the earlier text event of part p, even though a reasoning delta came in between.
  expect(events.map((e) => e.type)).toEqual(["text.delta", "reasoning.delta"]);
  expect(events[0]).toMatchObject({ partId: "p", delta: `${"x".repeat(100)}y` });
  expect(events[1]).toMatchObject({ partId: "q", delta: "think" });

  log.appendDelta("s_1", { type: "text.delta", runId: "r", messageId: "m", partId: "p", delta: "z" });
  log.append("s_1", { type: "run.status", runId: "r", status: "completed" });
  expect(log.list("s_1", 2, 100).map((e) => e.type)).toEqual(["text.delta", "run.status"]);
});

test("a window holds one event per (type, messageId, partId), in order of first appearance", async () => {
  const log = setup();
  const d = (type: Delta["type"], messageId: string, partId: string, delta: string): void =>
    log.appendDelta("s_1", { type, runId: "r", messageId, partId, delta });
  d("text.delta", "m1", "p", "a");
  d("reasoning.delta", "m1", "p", "R1"); // same partId, other type: a separate stream
  d("text.delta", "m2", "p", "B1"); // same partId, other message: a separate stream
  d("text.delta", "m1", "p", "b");
  d("reasoning.delta", "m1", "p", "R2");
  d("text.delta", "m2", "p", "B2");
  d("text.delta", "m1", "p", "c");
  await Bun.sleep(60);
  const events = log.list("s_1", 0, 100) as Delta[];
  expect(events.map((e) => [e.type, e.messageId, e.delta])).toEqual([
    ["text.delta", "m1", "abc"],
    ["reasoning.delta", "m1", "R1R2"],
    ["text.delta", "m2", "B1B2"],
  ]);
});

test(`interleaved text + reasoning streaming stays within 20 events/s over 2 s (default ${DEFAULT_COALESCE_MS} ms window)`, async () => {
  expect(DEFAULT_COALESCE_MS).toBe(100);
  // Default window (no coalesceMs argument), real timers, real clock.
  const log = new EventLog(seed(), () => Date.now());
  const flushes: number[] = [];
  log.subscribe("s_1", (e) => {
    if (isDelta(e)) flushes.push(performance.now());
  });
  const expected = new Map<string, string>([
    ["text.delta/m1/p_text", ""],
    ["reasoning.delta/m1/p_reason", ""],
  ]);
  const add = (type: Delta["type"], partId: string, delta: string): void => {
    log.appendDelta("s_1", { type, runId: "r", messageId: "m1", partId, delta });
    const key = `${type}/m1/${partId}`;
    expected.set(key, expected.get(key) + delta);
  };

  const DURATION_MS = 2200;
  let sent = 0;
  const start = performance.now();
  while (performance.now() - start < DURATION_MS) {
    // Strictly alternating parts, several deltas per timer turn: the worst case for "merge into the last item only".
    for (let k = 0; k < 4; k++, sent++) {
      add("text.delta", "p_text", `t${sent} `);
      add("reasoning.delta", "p_reason", `r${sent} `);
    }
    await Bun.sleep(1);
  }
  const lastSend = performance.now();
  await Bun.sleep(DEFAULT_COALESCE_MS * 2); // let the last window flush on its own timer
  const elapsedS = (flushes.at(-1)! - start) / 1000;
  const rate = flushes.length / elapsedS;
  const inputRate = (sent * 2) / ((lastSend - start) / 1000);
  console.log(`deltas in: ${sent * 2} (${Math.round(inputRate)}/s); events out: ${flushes.length} over ${elapsedS.toFixed(2)} s = ${rate.toFixed(2)}/s`);

  expect(elapsedS).toBeGreaterThanOrEqual(2);
  expect(inputRate).toBeGreaterThan(1000); // high-frequency input
  expect(rate).toBeLessThanOrEqual(20);
  // Still live: text keeps flowing every window instead of piling up until the end.
  const gaps = flushes.slice(1).map((t, i) => t - flushes[i]!);
  expect(Math.max(...gaps)).toBeLessThan(DEFAULT_COALESCE_MS * 3);
  // Each part's text is reconstructed exactly from the committed (and persisted) events.
  const events = log.list("s_1", 0, 10_000);
  expect(events).toHaveLength(flushes.length);
  expect(reconstruct(events)).toEqual(expected);
});
