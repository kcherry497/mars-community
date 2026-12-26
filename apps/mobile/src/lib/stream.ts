// Ported from clients/web/src/stream.ts (same cursor/reconnect rules, same shared readSse).
import { LIMITS, readSse, type AppEvent, type EventsPage } from "@ia/shared";

// ---------- Pure helpers ----------

export type SeqClass = "duplicate" | "next" | "gap";

/** Classifies an event seq against the last applied seq for its session. */
export function classifySeq(cursor: number, seq: number): SeqClass {
  if (seq <= cursor) return "duplicate";
  return seq === cursor + 1 ? "next" : "gap";
}

export const BACKOFF_MIN_MS = 500;
export const BACKOFF_MAX_MS = 10_000;

/**
 * Delay before reconnect attempt `attempt` (0-based): exponential from 0.5 s,
 * capped at 10 s, with ±25 % jitter kept inside [min, max].
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const raw = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, attempt));
  const jittered = raw * (0.75 + 0.5 * random());
  return Math.round(Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, jittered)));
}

/** No frame (event or heartbeat) for this long means the connection is dead. */
export const STALL_MS = Math.round(LIMITS.heartbeatMs * 2.5);

// ---------- Reconnecting stream controller ----------

export type StreamState = "connecting" | "live" | "waiting" | "stopped";

export interface StreamDeps {
  open(sessionId: string, after: number, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  catchUp(sessionId: string, after: number): Promise<EventsPage>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  random(): number;
  /** Errors for which reconnecting is pointless (e.g. 401, 404). */
  isFatal(err: unknown): boolean;
}

export interface StreamHandlers {
  onEvent(ev: AppEvent): void;
  /** Older events were pruned: reload history and return the cursor to continue from. */
  onExpired(): Promise<number>;
  onState(state: StreamState): void;
  onFatal(err: unknown): void;
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

/**
 * Follows one session's event stream from a cursor, applying each event exactly
 * once in seq order, reconnecting with backoff and resuming from the cursor.
 */
export class EventStream {
  private stopped = false;
  private attempt = 0;
  private conn: AbortController | null = null;
  private wait: AbortController | null = null;
  /** Set by reconnectNow(): the next connect happens without a backoff sleep. */
  private immediate = false;
  private live = false;

  constructor(
    readonly sessionId: string,
    private cursorValue: number,
    private readonly deps: StreamDeps,
    private readonly handlers: StreamHandlers,
    private readonly stallMs: number = STALL_MS,
  ) {}

  get cursor(): number {
    return this.cursorValue;
  }

  /** True after stop() or after a fatal error; a stopped stream never reconnects. */
  get isStopped(): boolean {
    return this.stopped;
  }

  start(): void {
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.conn?.abort();
    this.wait?.abort();
    this.handlers.onState("stopped");
  }

  /**
   * Reconnect at once from the cursor (tab visible again, back online): skips any
   * pending backoff and drops a connection that believes it is live, because the
   * socket may have died silently while the page was hidden. A connect that is
   * still being opened is left alone: it already is a fresh attempt.
   */
  reconnectNow(): void {
    if (this.stopped) return;
    this.attempt = 0;
    this.immediate = true;
    this.wait?.abort();
    if (this.live) this.conn?.abort();
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.connectOnce();
      } catch (err) {
        if (this.stopped) return;
        if (this.deps.isFatal(err)) {
          this.stopped = true;
          this.handlers.onState("stopped");
          this.handlers.onFatal(err);
          return;
        }
      }
      if (this.stopped) return;
      if (this.immediate) {
        this.immediate = false;
        continue;
      }
      this.handlers.onState("waiting");
      const delay = backoffDelay(this.attempt, this.deps.random);
      this.attempt++;
      this.wait = new AbortController();
      await this.deps.sleep(delay, this.wait.signal);
      this.wait = null;
      this.immediate = false;
    }
  }

  private async connectOnce(): Promise<void> {
    this.handlers.onState("connecting");
    const conn = new AbortController();
    this.conn = conn;
    let stall: ReturnType<typeof setTimeout> | undefined;
    const armStall = (): void => {
      clearTimeout(stall);
      stall = setTimeout(() => conn.abort(), this.stallMs);
    };
    try {
      armStall();
      const body = await this.deps.open(this.sessionId, this.cursorValue, conn.signal);
      if (conn.signal.aborted) return;
      this.live = true;
      this.handlers.onState("live");
      for await (const frame of readSse(body)) {
        if (this.stopped || conn.signal.aborted) return;
        armStall();
        this.attempt = 0; // only a delivered frame proves the connection healthy
        if (frame.type === "heartbeat") continue;
        await this.accept(frame);
      }
    } finally {
      this.live = false;
      clearTimeout(stall);
      conn.abort();
      if (this.conn === conn) this.conn = null;
    }
  }

  private async accept(ev: AppEvent): Promise<void> {
    if (ev.sessionId !== this.sessionId) return;
    let cls = classifySeq(this.cursorValue, ev.seq);
    if (cls === "gap") {
      await this.fillGap(ev.seq);
      cls = classifySeq(this.cursorValue, ev.seq);
    }
    if (cls === "duplicate") return;
    this.apply(ev);
  }

  private apply(ev: AppEvent): void {
    this.cursorValue = ev.seq;
    this.handlers.onEvent(ev);
  }

  /**
   * Fetches the missing range via the JSON catch-up endpoint. When the range was
   * pruned, history is reloaded and filling continues from the cursor it returns
   * (which can be before the gap: a run in flight is replayed from its start).
   */
  private async fillGap(targetSeq: number): Promise<void> {
    let reloaded = false;
    while (!this.stopped && this.cursorValue < targetSeq - 1) {
      const page = await this.deps.catchUp(this.sessionId, this.cursorValue);
      if (page.expired) {
        if (reloaded) return; // pruned again right after a reload: accept the jump rather than loop
        reloaded = true;
        this.cursorValue = await this.handlers.onExpired();
        continue;
      }
      const before = this.cursorValue;
      for (const ev of [...page.events].sort((a, b) => a.seq - b.seq)) {
        if (ev.seq >= targetSeq) break;
        if (classifySeq(this.cursorValue, ev.seq) !== "duplicate") this.apply(ev);
      }
      // The server has nothing for the hole: accept the jump rather than loop.
      if (this.cursorValue === before) return;
    }
  }
}
