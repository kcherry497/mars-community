import { describe, expect, test } from "bun:test";
import type { AppEvent, ChatMessage, EventsPage, Run, Session } from "@ia/shared";
import { createEnsureSession, findRunStart, settleHistory, StreamSlot, type SettleDeps, type StreamLike } from "../src/lib/live";

class FakeStream implements StreamLike {
  started = false;
  stopped = false;
  reconnects = 0;
  constructor(
    readonly sessionId: string,
    public cursor: number,
    private readonly log: string[],
  ) {}
  get isStopped(): boolean {
    return this.stopped;
  }
  start(): void {
    this.started = true;
    this.log.push(`start ${this.sessionId}@${this.cursor}`);
  }
  stop(): void {
    this.stopped = true;
    this.log.push(`stop ${this.sessionId}`);
  }
  reconnectNow(): void {
    this.reconnects++;
    this.log.push(`reconnect ${this.sessionId}`);
  }
}

function slot() {
  const log: string[] = [];
  const made: FakeStream[] = [];
  const s = new StreamSlot((id, cursor) => {
    const f = new FakeStream(id, cursor, log);
    made.push(f);
    return f;
  });
  return { s, log, made };
}

describe("StreamSlot", () => {
  test("opening a stream always stops the previous one first (no leaked second stream)", () => {
    const { s, log, made } = slot();
    s.open("s_a", 3);
    s.open("s_b", 0);
    expect(log).toEqual(["start s_a@3", "stop s_a", "start s_b@0"]);
    expect(made.filter((m) => !m.stopped).length).toBe(1);
    expect(s.stream?.sessionId).toBe("s_b");
  });

  test("resume reconnects a running stream immediately", () => {
    const { s, made } = slot();
    s.open("s_a", 3);
    expect(s.resume("s_a")).toBe("reconnected");
    expect(made[0]!.reconnects).toBe(1);
  });

  test("resume restarts a stream that stopped on a fatal error, from its cursor", () => {
    const { s, made, log } = slot();
    s.open("s_a", 3);
    made[0]!.cursor = 17;
    made[0]!.stopped = true; // fatal error inside the stream
    expect(s.follows("s_a")).toBe(false);
    expect(s.resume("s_a")).toBe("restarted");
    expect(log.at(-1)).toBe("start s_a@17");
    expect(s.follows("s_a")).toBe(true);
  });

  test("resume reports none when there is no stream for the session (caller reloads)", () => {
    const { s } = slot();
    expect(s.resume("s_a")).toBe("none");
    s.open("s_b", 0);
    expect(s.resume("s_a")).toBe("none");
    s.close();
    expect(s.stream).toBeNull();
  });
});

const session = (lastSeq: number): Session => ({
  id: "s_1",
  title: "t",
  model: { providerID: "p", modelID: "m" },
  createdAt: 0,
  updatedAt: 0,
  archived: false,
  lastSeq,
  activeRunId: null,
});

const msg = (id: string): ChatMessage => ({ id, role: "assistant", createdAt: 0, parts: [{ type: "text", text: id }] });

interface SettleScript {
  lastSeqs: number[];
  /** Cursor of the live view each time it is read. */
  cursor: () => number;
  runActive?: () => boolean;
  isCurrent?: () => boolean;
  onMessages?: () => void;
}

function settleDeps(script: SettleScript) {
  const calls: string[] = [];
  const applied: ChatMessage[][] = [];
  const deps: SettleDeps = {
    getSession: async () => {
      calls.push("session");
      return { session: session(script.lastSeqs.shift() ?? 0), run: null as Run | null };
    },
    messages: async () => {
      calls.push("messages");
      script.onMessages?.();
      return { messages: [msg(`snap${calls.length}`)] };
    },
    cursor: script.cursor,
    isCurrent: script.isCurrent ?? (() => true),
    runActive: script.runActive ?? (() => false),
    apply: (messages) => {
      applied.push(messages);
    },
  };
  return { deps, calls, applied };
}

describe("settleHistory (refresh after a run ends)", () => {
  test("applies the snapshot when it covers everything rendered; session is fetched before messages", async () => {
    const { deps, calls, applied } = settleDeps({ lastSeqs: [10], cursor: () => 10 });
    expect(await settleHistory("s_1", deps)).toBe("applied");
    expect(calls).toEqual(["session", "messages"]);
    expect(applied.length).toBe(1);
  });

  test("does NOT wipe a newer run's live output that arrived while the snapshot was in flight", async () => {
    // Run A ended at seq 10. Before /messages returns, the user starts run B: its
    // message.user (11) and first deltas (12, 13) are applied live.
    let cursor = 10;
    let active = false;
    const { deps, applied } = settleDeps({
      lastSeqs: [10],
      cursor: () => cursor,
      runActive: () => active,
      onMessages: () => {
        cursor = 13;
        active = true;
      },
    });
    expect(await settleHistory("s_1", deps)).toBe("moved");
    expect(applied).toEqual([]);
  });

  test("with no run in flight it re-fetches once the stream has moved past the snapshot", async () => {
    let cursor = 10;
    const { deps, applied, calls } = settleDeps({
      lastSeqs: [10, 11],
      cursor: () => cursor,
      onMessages: () => {
        cursor = 11; // e.g. a late artifact event
      },
    });
    expect(await settleHistory("s_1", deps)).toBe("applied");
    expect(calls).toEqual(["session", "messages", "session", "messages"]);
    expect(applied.length).toBe(1);
  });

  test("drops the result after a session switch", async () => {
    const { deps, applied } = settleDeps({ lastSeqs: [10], cursor: () => 10, isCurrent: () => false });
    expect(await settleHistory("s_1", deps)).toBe("superseded");
    expect(applied).toEqual([]);
  });
});

describe("createEnsureSession", () => {
  function fixture() {
    let current: string | null = null;
    let epoch = 0;
    let release!: (id: string) => void;
    let creates = 0;
    const adopted: string[] = [];
    const ensure = createEnsureSession({
      currentId: () => current,
      epoch: () => epoch,
      create: () => {
        creates++;
        return new Promise<string>((r) => (release = r));
      },
      adopt: (id) => {
        adopted.push(id);
        current = id;
      },
    });
    return {
      ensure,
      adopted,
      creates: () => creates,
      release: (id: string) => release(id),
      navigate: (id: string) => {
        epoch++;
        current = id;
      },
    };
  }

  test("concurrent first uses share one create and adopt it once", async () => {
    const f = fixture();
    const a = f.ensure();
    const b = f.ensure();
    f.release("s_new");
    expect(await a).toBe("s_new");
    expect(await b).toBe("s_new");
    expect(f.creates()).toBe(1);
    expect(f.adopted).toEqual(["s_new"]);
    expect(await f.ensure()).toBe("s_new");
  });

  test("a session created after the user navigated elsewhere is not adopted", async () => {
    const f = fixture();
    const p = f.ensure(); // e.g. a paste with no chat selected
    f.navigate("s_other"); // user clicks another chat before the create resolves
    f.release("s_new");
    expect(await p).toBe("s_new");
    expect(f.adopted).toEqual([]);
    expect(await f.ensure()).toBe("s_other");
  });
});

describe("findRunStart (where to replay a run in flight from)", () => {
  type Ev = AppEvent;
  const log = (n: number, starts: Record<number, string>): Ev[] =>
    Array.from({ length: n }, (_, i) => {
      const seq = i + 1;
      const run = Object.entries(starts).filter(([s]) => Number(s) <= seq).at(-1)?.[1] ?? "r0";
      return starts[seq]
        ? ({ type: "message.user", seq, sessionId: "s_1", at: 0, runId: run, messageId: `u_${run}`, text: "", attachments: [] } as Ev)
        : ({ type: "text.delta", seq, sessionId: "s_1", at: 0, runId: run, messageId: `m_${run}`, partId: "p", delta: "x" } as Ev);
    });
  function pager(events: Ev[], expiredBelow = 0) {
    const calls: Array<[number, number]> = [];
    const page = async (after: number, limit: number): Promise<EventsPage> => {
      calls.push([after, limit]);
      if (after < expiredBelow) return { events: [], cursor: after, expired: true };
      const list = events.filter((e) => e.seq > after).slice(0, limit);
      return { events: list, cursor: list.at(-1)?.seq ?? after, expired: false };
    };
    return { page, calls };
  }

  test("one backwards page when the run started recently", async () => {
    const p = pager(log(800, { 1: "r1", 700: "r2" }));
    expect(await findRunStart(p.page, "r2", 800)).toEqual({ seq: 700, messageId: "u_r2" });
    expect(p.calls).toEqual([[300, 500]]);
  });

  test("walks back page by page for a long run", async () => {
    const p = pager(log(2600, { 1: "r1", 900: "r2" }));
    expect(await findRunStart(p.page, "r2", 2600, 1000)).toEqual({ seq: 900, messageId: "u_r2" });
    expect(p.calls).toEqual([[1600, 1000], [600, 1000]]);
  });

  test("null when an earlier run's start is found instead, or the events were pruned", async () => {
    const p = pager(log(100, { 1: "r1", 50: "r2" }));
    expect(await findRunStart(p.page, "r_missing", 100)).toBeNull();
    const q = pager(log(800, { 1: "r1", 100: "r2" }), 200);
    expect(await findRunStart(q.page, "r2", 800)).toBeNull();
  });
});
