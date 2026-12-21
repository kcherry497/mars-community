// Per-session event log: sequenced, committed to SQLite before publication, with live pub/sub and SSE.
import type { Database } from "bun:sqlite";
import type { AppEvent, HeartbeatEvent } from "@ia/shared";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event before the log assigns seq/sessionId/at. */
export type NewEvent = DistributiveOmit<AppEvent, "seq" | "sessionId" | "at">;
type DeltaEvent = Extract<NewEvent, { type: "text.delta" | "reasoning.delta" }>;

type Listener = (e: AppEvent) => void;

interface PendingRun {
  sessionId: string;
  /** One buffered event per (type, messageId, partId), in order of first appearance within the window. */
  items: Map<string, DeltaEvent>;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Default delta window. A run flushes at most once per window, one event per distinct part, so a run that streams
 * text and reasoning at once emits at most 2 × 1000/100 = 20 delta events/s.
 */
export const DEFAULT_COALESCE_MS = 100;

const partKey = (e: DeltaEvent): string => `${e.type}\u0000${e.messageId}\u0000${e.partId}`;

interface EventRow {
  seq: number;
  payload: string;
  at: number;
}

export class EventLog {
  private listeners = new Map<string, Set<Listener>>();
  private pending = new Map<string, PendingRun>();
  private insert: (sessionId: string, e: NewEvent, at: number) => AppEvent;

  constructor(
    private db: Database,
    private now: () => number,
    private coalesceMs = DEFAULT_COALESCE_MS,
  ) {
    const bump = db.query<{ last_seq: number }, [number, string]>(
      "UPDATE sessions SET last_seq = last_seq + 1, updated = ? WHERE id = ? RETURNING last_seq",
    );
    const put = db.query("INSERT INTO events(session_id, seq, run_id, type, payload, at) VALUES (?, ?, ?, ?, ?, ?)");
    this.insert = db.transaction((sessionId: string, e: NewEvent, at: number): AppEvent => {
      const row = bump.get(at, sessionId);
      if (!row) throw new Error(`unknown session ${sessionId}`);
      const event = { ...e, seq: row.last_seq, sessionId, at } as AppEvent;
      put.run(sessionId, row.last_seq, "runId" in e ? e.runId : null, e.type, JSON.stringify(e), at);
      return event;
    });
  }

  /** Commits an event (after any pending deltas of the session, to keep order) and publishes it. */
  append(sessionId: string, e: NewEvent): AppEvent {
    this.flushSession(sessionId);
    return this.commit(sessionId, e);
  }

  /**
   * Buffers text/reasoning deltas per run for coalesceMs. A delta merges into the buffered event of the same part
   * wherever it sits in the window: parts are independent streams, so how they interleave inside one window carries
   * no meaning, and merging only into the last item would let interleaved text/reasoning defeat coalescing. A run
   * therefore emits at most (1000/coalesceMs) × (distinct parts streaming at once) delta events/s.
   */
  appendDelta(sessionId: string, e: DeltaEvent): void {
    const run = this.pending.get(e.runId);
    if (!run) {
      const timer = setTimeout(() => this.flushRun(e.runId), this.coalesceMs);
      this.pending.set(e.runId, { sessionId, items: new Map([[partKey(e), { ...e }]]), timer });
      return;
    }
    const key = partKey(e);
    const same = run.items.get(key);
    if (same) same.delta += e.delta;
    else run.items.set(key, { ...e });
  }

  flushRun(runId: string): void {
    const run = this.pending.get(runId);
    if (!run) return;
    clearTimeout(run.timer);
    this.pending.delete(runId);
    for (const item of run.items.values()) this.commit(run.sessionId, item);
  }

  private flushSession(sessionId: string): void {
    for (const [runId, run] of this.pending) if (run.sessionId === sessionId) this.flushRun(runId);
  }

  private commit(sessionId: string, e: NewEvent): AppEvent {
    const event = this.insert(sessionId, e, this.now());
    for (const fn of this.listeners.get(sessionId) ?? []) fn(event);
    return event;
  }

  list(sessionId: string, after: number, limit: number): AppEvent[] {
    return this.db
      .query<EventRow, [string, number, number]>(
        "SELECT seq, payload, at FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?",
      )
      .all(sessionId, after, limit)
      .map((r) => ({ ...(JSON.parse(r.payload) as NewEvent), seq: r.seq, sessionId, at: r.at }) as AppEvent);
  }

  subscribe(sessionId: string, fn: Listener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) this.listeners.set(sessionId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(sessionId);
    };
  }

  close(): void {
    for (const runId of [...this.pending.keys()]) this.flushRun(runId);
  }
}

const encoder = new TextEncoder();
const REPLAY_PAGE = 200;

export interface SseOptions {
  heartbeatMs: number;
  now: () => number;
  /**
   * Bytes one connection may send before the server ends it; the client reconnects with Last-Event-ID and loses
   * nothing. Bun 1.3.12 exposes no socket backpressure to JS (measured: with a client that never reads, a Response
   * stream's desiredSize stays at its high-water mark while Bun buffers everything natively), so this budget is what
   * bounds the memory a stalled client (e.g. a backgrounded phone with an open socket) can pin.
   */
  maxBytes?: number;
}

export const DEFAULT_SSE_MAX_BYTES = 4 * 1024 * 1024;

/** SSE response: replays seq > after page by page, then streams live events, with id-less heartbeats. */
export function sseResponse(log: EventLog, sessionId: string, after: number, signal: AbortSignal, opts: SseOptions): Response {
  const maxBytes = opts.maxBytes ?? DEFAULT_SSE_MAX_BYTES;
  let cleanup = (): void => {};
  let replayPage = (): void => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let lastSent = after;
      let sentBytes = 0;
      // While replaying, live events are ignored: they are committed before publication, so the replay reads them.
      let replaying = true;
      let closed = false;
      const close = (): void => {
        if (closed) return;
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed or cancelled by the runtime
        }
      };
      const write = (text: string): void => {
        if (closed) return;
        const bytes = encoder.encode(text);
        sentBytes += bytes.byteLength;
        controller.enqueue(bytes);
        if (sentBytes >= maxBytes) close();
      };
      const send = (e: AppEvent): void => {
        if (e.seq <= lastSent) return;
        lastSent = e.seq;
        write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      };
      replayPage = (): void => {
        if (!replaying || closed) return;
        const page = log.list(sessionId, lastSent, REPLAY_PAGE);
        for (const e of page) {
          send(e);
          if (closed) return;
        }
        if (page.length < REPLAY_PAGE) replaying = false;
      };
      const unsubscribe = log.subscribe(sessionId, (e) => {
        if (!replaying) send(e);
      });
      const heartbeat = setInterval(() => {
        const hb: HeartbeatEvent = { type: "heartbeat", at: opts.now() };
        write(`data: ${JSON.stringify(hb)}\n\n`);
      }, opts.heartbeatMs);
      const onAbort = (): void => close();
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort);
      write("retry: 2000\n\n");
      replayPage();
    },
    // Remaining replay pages are produced as the runtime drains the stream, one page per pull.
    pull() {
      replayPage();
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
