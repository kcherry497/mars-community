import { describe, expect, test } from "bun:test";
import type { AppEvent, EventsPage } from "@ia/shared";
import { BACKOFF_MAX_MS, BACKOFF_MIN_MS, backoffDelay, classifySeq, EventStream, type StreamDeps, type StreamState } from "../src/lib/stream";

const SID = "s_1";

function delta(seq: number, sessionId = SID): AppEvent {
  return { type: "text.delta", seq, sessionId, at: 0, runId: "r_1", messageId: "m_1", partId: "p_1", delta: `d${seq}` };
}

function sse(frames: Array<AppEvent | { type: "heartbeat"; at: number }>, keepOpen = false): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(`${"seq" in f ? `id: ${f.seq}\n` : ""}data: ${JSON.stringify(f)}\n\n`));
      if (!keepOpen) c.close();
    },
  });
}

describe("classifySeq", () => {
  test("duplicates, next and gaps", () => {
    expect(classifySeq(5, 3)).toBe("duplicate");
    expect(classifySeq(5, 5)).toBe("duplicate");
    expect(classifySeq(5, 6)).toBe("next");
    expect(classifySeq(5, 9)).toBe("gap");
    expect(classifySeq(0, 1)).toBe("next");
  });
});

describe("backoffDelay", () => {
  test("grows exponentially from 0.5 s and caps at 10 s (no jitter at r=0.5)", () => {
    const mid = (n: number) => backoffDelay(n, () => 0.5);
    expect([0, 1, 2, 3, 4, 5, 6, 10].map(mid)).toEqual([500, 1000, 2000, 4000, 8000, 10000, 10000, 10000]);
  });

  test("jitter stays within ±25 % and inside [0.5 s, 10 s]", () => {
    for (let n = 0; n < 12; n++) {
      for (const r of [0, 0.001, 0.5, 0.999]) {
        const d = backoffDelay(n, () => r);
        expect(d).toBeGreaterThanOrEqual(BACKOFF_MIN_MS);
        expect(d).toBeLessThanOrEqual(BACKOFF_MAX_MS);
      }
    }
    expect(backoffDelay(2, () => 0)).toBe(1500);
    expect(backoffDelay(2, () => 1)).toBe(2500);
  });
});

interface Harness {
  applied: number[];
  opens: number[];
  sleeps: number[];
  states: StreamState[];
  catchUps: number[];
  stream: EventStream;
  done: Promise<void>;
}

function harness(
  cursor: number,
  connections: Array<() => ReadableStream<Uint8Array> | Error>,
  pages: EventsPage[] = [],
  expiredCursor = 0,
): Harness {
  const h = { applied: [] as number[], opens: [] as number[], sleeps: [] as number[], states: [] as StreamState[], catchUps: [] as number[] };
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const deps: StreamDeps = {
    open: async (_sid, after) => {
      h.opens.push(after);
      const next = connections.shift();
      if (!next) {
        stream.stop();
        resolveDone();
        return sse([], true);
      }
      const c = next();
      if (c instanceof Error) throw c;
      return c;
    },
    catchUp: async (_sid, after) => {
      h.catchUps.push(after);
      return pages.shift() ?? { events: [], cursor: after, expired: false };
    },
    sleep: async (ms) => {
      h.sleeps.push(ms);
    },
    random: () => 0.5,
    isFatal: (e) => e instanceof Error && e.message === "401",
  };
  const stream: EventStream = new EventStream(
    SID,
    cursor,
    deps,
    {
      onEvent: (ev) => h.applied.push(ev.seq),
      onExpired: async () => expiredCursor,
      onState: (s) => h.states.push(s),
      onFatal: () => resolveDone(),
    },
    60_000,
  );
  stream.start();
  return { ...h, stream, done };
}

describe("EventStream", () => {
  test("applies each seq once across duplicates and reconnects, resuming from the cursor", async () => {
    const t = harness(2, [
      () => sse([delta(1), delta(2), delta(3), { type: "heartbeat", at: 1 }, delta(3), delta(4)]),
      () => new Error("network down"),
      () => sse([delta(4), delta(5)]),
    ]);
    await t.done;
    expect(t.applied).toEqual([3, 4, 5]);
    expect(t.opens).toEqual([2, 4, 4, 5]);
    expect(t.stream.cursor).toBe(5);
  });

  test("backoff grows across consecutive failures and resets after a delivered frame", async () => {
    const t = harness(0, [() => new Error("x"), () => new Error("x"), () => sse([delta(1)]), () => new Error("x")]);
    await t.done;
    expect(t.sleeps).toEqual([500, 1000, 500, 1000]);
  });

  test("ignores events for other sessions", async () => {
    const t = harness(0, [() => sse([delta(1, "s_other"), delta(1)])]);
    await t.done;
    expect(t.applied).toEqual([1]);
  });

  test("fills a gap from the JSON catch-up endpoint before applying the later event", async () => {
    const t = harness(1, [() => sse([delta(2), delta(5), delta(6)])], [{ events: [delta(3), delta(4)], cursor: 4, expired: false }]);
    await t.done;
    expect(t.catchUps).toEqual([2]);
    expect(t.applied).toEqual([2, 3, 4, 5, 6]);
  });

  test("an unfillable gap is accepted instead of looping", async () => {
    const t = harness(1, [() => sse([delta(7)])], [{ events: [], cursor: 1, expired: false }]);
    await t.done;
    expect(t.applied).toEqual([7]);
  });

  test("expired history hands control to onExpired and continues from its cursor", async () => {
    const t = harness(1, [() => sse([delta(50), delta(51), delta(52)])], [{ events: [], cursor: 1, expired: true }], 51);
    await t.done;
    expect(t.applied).toEqual([52]);
  });

  test("fatal errors stop the stream without retrying", async () => {
    const t = harness(0, [() => new Error("401")]);
    await t.done;
    expect(t.opens).toEqual([0]);
    expect(t.sleeps).toEqual([]);
    expect(t.states.at(-1)).toBe("stopped");
  });
});

/** A live SSE body that stays open until the request's signal aborts (like fetch). */
function abortableSse(frames: AppEvent[], signal: AbortSignal): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(`id: ${f.seq}\ndata: ${JSON.stringify(f)}\n\n`));
      signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true });
    },
  });
}

const noopHandlers = { onExpired: async () => 0, onState: () => {}, onFatal: () => {} };

describe("EventStream.reconnectNow (tab visible again / back online)", () => {
  test(
    "drops a connection that believes it is live and reconnects at once from the cursor, without a backoff sleep",
    async () => {
      const opens: number[] = [];
      const sleeps: number[] = [];
      const applied: number[] = [];
      let conns = 0;
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));
      let markLive!: () => void;
      const live = new Promise<void>((r) => (markLive = r));
      const stream: EventStream = new EventStream(
        SID,
        0,
        {
          open: async (_sid, after, signal) => {
            opens.push(after);
            conns++;
            if (conns === 1) return abortableSse([delta(1)], signal); // silently dead socket: never closes by itself
            if (conns === 2) return sse([delta(2)]);
            stream.stop();
            resolveDone();
            return sse([], true);
          },
          catchUp: async (_sid, after) => ({ events: [], cursor: after, expired: false }),
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          random: () => 0.5,
          isFatal: () => false,
        },
        {
          ...noopHandlers,
          onEvent: (ev) => {
            applied.push(ev.seq);
            if (ev.seq === 1) markLive();
          },
        },
        60_000, // the stall timer must not be what rescues it
      );
      stream.start();
      await live;
      stream.reconnectNow();
      await done;
      expect(opens).toEqual([0, 1, 2]);
      expect(applied).toEqual([1, 2]);
      expect(sleeps).toEqual([500]); // only after connection 2 ended normally
    },
    2000,
  );

  test("cancels a pending backoff and restarts the backoff at its minimum", async () => {
    const sleeps: number[] = [];
    let opens = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const stream: EventStream = new EventStream(
      SID,
      0,
      {
        open: async () => {
          if (++opens <= 3) throw new Error("network down");
          stream.stop();
          resolveDone();
          return sse([], true);
        },
        catchUp: async (_sid, after) => ({ events: [], cursor: after, expired: false }),
        sleep: (ms, signal) => {
          sleeps.push(ms);
          if (sleeps.length !== 2) return Promise.resolve();
          return new Promise<void>((r) => {
            signal.addEventListener("abort", () => r(), { once: true });
            queueMicrotask(() => stream.reconnectNow());
          });
        },
        random: () => 0.5,
        isFatal: () => false,
      },
      { ...noopHandlers, onEvent: () => {} },
      60_000,
    );
    stream.start();
    await done;
    expect(sleeps).toEqual([500, 1000, 500]);
  });

  test("a stream stopped by a fatal error reports isStopped and ignores reconnectNow", async () => {
    const t = harness(0, [() => new Error("401")]);
    await t.done;
    expect(t.stream.isStopped).toBe(true);
    t.stream.reconnectNow();
    await new Promise((r) => setTimeout(r, 5));
    expect(t.opens).toEqual([0]);
  });
});

describe("EventStream watchdog and expired history", () => {
  test("a connection that delivers nothing for stallMs is dropped and reopened from the cursor", async () => {
    const opens: number[] = [];
    const states: StreamState[] = [];
    const stream = new EventStream(
      SID,
      4,
      {
        open: async (_sid, after, signal) => {
          opens.push(after);
          return abortableSse([], signal); // a socket that went silent: no frames, never closes by itself
        },
        catchUp: async (_sid, after) => ({ events: [], cursor: after, expired: false }),
        sleep: async () => {},
        random: () => 0.5,
        isFatal: () => false,
      },
      { ...noopHandlers, onEvent: () => {}, onState: (s) => states.push(s) },
      40,
    );
    stream.start();
    await new Promise((r) => setTimeout(r, 200));
    stream.stop();
    expect(opens.length).toBeGreaterThanOrEqual(3);
    expect(new Set(opens)).toEqual(new Set([4]));
    expect(states).toContain("waiting");
  });

  test("a stream stopped while it was still connecting never reports itself live", async () => {
    const states: StreamState[] = [];
    let release!: () => void;
    const opened = new Promise<void>((r) => (release = r));
    const stream = new EventStream(
      SID,
      4,
      {
        open: async () => {
          await opened; // the gateway answers only after the chat was closed
          return new ReadableStream<Uint8Array>();
        },
        catchUp: async (_sid, after) => ({ events: [], cursor: after, expired: false }),
        sleep: async () => {},
        random: () => 0.5,
        isFatal: () => false,
      },
      { ...noopHandlers, onEvent: () => {}, onState: (s) => states.push(s) },
      10_000,
    );
    stream.start();
    await Bun.sleep(5);
    stream.stop();
    release();
    await Bun.sleep(20);
    expect(states).not.toContain("live");
    expect(states.at(-1)).toBe("stopped");
  });

  test("heartbeats arriving more often than stallMs keep the connection: no reconnect while the gateway is talking", async () => {
    const opens: number[] = [];
    const enc = new TextEncoder();
    const stream = new EventStream(
      SID,
      4,
      {
        open: async (_sid, after, signal) => {
          opens.push(after);
          let timer: ReturnType<typeof setInterval> | undefined;
          return new ReadableStream<Uint8Array>({
            start(c) {
              // A heartbeat every 15 ms against a 60 ms watchdog, for 250 ms in total.
              timer = setInterval(() => c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "heartbeat", at: Date.now() })}\n\n`)), 15);
              signal.addEventListener("abort", () => (clearInterval(timer), c.error(new DOMException("aborted", "AbortError"))), { once: true });
            },
            cancel: () => clearInterval(timer),
          });
        },
        catchUp: async (_sid, after) => ({ events: [], cursor: after, expired: false }),
        sleep: async () => {},
        random: () => 0.5,
        isFatal: () => false,
      },
      { ...noopHandlers, onEvent: () => {} },
      60,
    );
    stream.start();
    await new Promise((r) => setTimeout(r, 250));
    stream.stop();
    expect(opens).toEqual([4]);
  });

  test("after an expired-cursor reload that rewinds (run in flight), the range up to the gap is filled, not skipped", async () => {
    const page = (from: number, to: number): EventsPage => {
      const events = Array.from({ length: to - from + 1 }, (_, i) => delta(from + i));
      return { events, cursor: to, expired: false };
    };
    // Cursor 10; the stream jumps to 50; catch-up says 11..49 were pruned; the reload
    // returns 39 (the run in flight started at 40), so 40..49 must still be applied.
    const t = harness(10, [() => sse([delta(50), delta(51)])], [{ events: [], cursor: 10, expired: true }, page(40, 49)], 39);
    await t.done;
    expect(t.catchUps).toEqual([10, 39]);
    expect(t.applied).toEqual([40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51]);
  });

  test("a second expiry right after a reload accepts the jump instead of looping", async () => {
    const t = harness(10, [() => sse([delta(50)])], [{ events: [], cursor: 10, expired: true }, { events: [], cursor: 39, expired: true }], 39);
    await t.done;
    expect(t.catchUps).toEqual([10, 39]);
    expect(t.applied).toEqual([50]);
  });
});
