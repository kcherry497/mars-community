// Ported from clients/web/src/live.ts (DOM-free already).
import type { ChatMessage, EventsPage, Run, Session } from "@ia/shared";

// DOM-free controllers for the live view, so app.ts stays glue and the
// ordering rules below are unit-tested.

// ---------- One live stream at a time ----------

export interface StreamLike {
  readonly sessionId: string;
  readonly cursor: number;
  readonly isStopped: boolean;
  start(): void;
  stop(): void;
  reconnectNow(): void;
}

export type ResumeResult = "reconnected" | "restarted" | "none";

/** Owns the single live event stream: opening a new one always stops the previous one. */
export class StreamSlot<S extends StreamLike> {
  private current: S | null = null;

  constructor(private readonly make: (sessionId: string, cursor: number) => S) {}

  get stream(): S | null {
    return this.current;
  }

  /** True when a running (not stopped) stream follows `sessionId`. */
  follows(sessionId: string): boolean {
    return this.current !== null && this.current.sessionId === sessionId && !this.current.isStopped;
  }

  open(sessionId: string, cursor: number): S {
    this.close();
    const s = this.make(sessionId, cursor);
    this.current = s;
    s.start();
    return s;
  }

  close(): void {
    const s = this.current;
    this.current = null;
    s?.stop();
  }

  /**
   * Tab visible again / back online: reconnect a running stream immediately, or
   * restart one that stopped (e.g. after a fatal error) from its cursor. Returns
   * "none" when there is no stream for this session, so the caller reloads.
   */
  resume(sessionId: string): ResumeResult {
    const s = this.current;
    if (!s || s.sessionId !== sessionId) return "none";
    if (!s.isStopped) {
      s.reconnectNow();
      return "reconnected";
    }
    this.open(sessionId, s.cursor);
    return "restarted";
  }
}

// ---------- Settling the transcript after a run ends ----------

export interface SettleDeps {
  getSession(id: string): Promise<{ session: Session; run: Run | null }>;
  messages(id: string): Promise<{ messages: ChatMessage[] }>;
  /** Highest seq already applied to the live view. */
  cursor(): number;
  /** False once the user switched sessions (the result belongs to a gone view). */
  isCurrent(): boolean;
  /** True while a run is in flight in the live view (its own end will settle again). */
  runActive(): boolean;
  apply(messages: ChatMessage[], session: Session, run: Run | null): void;
}

export type SettleResult = "applied" | "superseded" | "moved";

/**
 * Replaces the live view with the server's projected history, but only when the
 * snapshot provably covers every event already rendered. The session is fetched
 * BEFORE the messages, so `session.lastSeq` is ≤ what the snapshot reflects; if
 * the live cursor has passed that lastSeq by the time both arrive (a newer run's
 * message.user or deltas were applied meanwhile), loading would wipe them, so the
 * load is skipped. With no run in flight it re-fetches (bounded) instead.
 */
export async function settleHistory(id: string, deps: SettleDeps, tries = 2): Promise<SettleResult> {
  for (let i = 0; i < tries; i++) {
    const { session, run } = await deps.getSession(id);
    const { messages } = await deps.messages(id);
    if (!deps.isCurrent()) return "superseded";
    if (deps.cursor() <= session.lastSeq) {
      deps.apply(messages, session, run);
      return "applied";
    }
    if (deps.runActive()) return "moved";
  }
  return "moved";
}

// ---------- Where an active run starts ----------

export interface RunStart {
  /** Seq of the run's message.user event (every run's first event). */
  seq: number;
  /** Id of that user message; the history snapshot uses the same id. */
  messageId: string;
}

export const RUN_START_PAGE = 500;
export const RUN_START_MAX_PAGES = 20;

/**
 * Finds `runId`'s message.user event by reading events.json backwards from
 * `lastSeq`, one page at a time (a run in flight is the latest one, so this is
 * normally a single request). Null when the events were pruned, or when an earlier
 * run's message.user shows the start is not there.
 */
export async function findRunStart(
  page: (after: number, limit: number) => Promise<EventsPage>,
  runId: string,
  lastSeq: number,
  pageSize = RUN_START_PAGE,
  maxPages = RUN_START_MAX_PAGES,
): Promise<RunStart | null> {
  let hi = lastSeq;
  for (let i = 0; i < maxPages && hi > 0; i++) {
    const after = Math.max(0, hi - pageSize);
    const p = await page(after, hi - after);
    if (p.expired) return null;
    let earlierRun = false;
    for (const ev of p.events) {
      if (ev.type !== "message.user" || ev.seq <= after || ev.seq > hi) continue;
      if (ev.runId === runId) return { seq: ev.seq, messageId: ev.messageId };
      earlierRun = true; // runs never overlap: this run's start would be later in this page
    }
    if (earlierRun) return null;
    hi = after;
  }
  return null;
}

// ---------- Creating a session on first use ----------

export interface EnsureSessionDeps {
  currentId(): string | null;
  /** Bumped on every session switch. */
  epoch(): number;
  create(): Promise<string>;
  /** Makes the new session the current one (title, hash, live stream). */
  adopt(id: string): void;
}

/**
 * Returns a function that yields the current session id, creating one on first
 * use (paste or send before "New chat"). Concurrent callers share one create.
 * If the user navigated away while the create was in flight, the new session is
 * NOT adopted (that would hijack the view and leave two streams rendering into
 * one transcript); its id is still returned so the caller can decide.
 */
export function createEnsureSession(deps: EnsureSessionDeps): () => Promise<string> {
  let creating: Promise<string> | null = null;
  return () => {
    const cur = deps.currentId();
    if (cur) return Promise.resolve(cur);
    if (!creating) {
      const epoch = deps.epoch();
      creating = deps
        .create()
        .then((id) => {
          if (deps.epoch() === epoch && deps.currentId() === null) deps.adopt(id);
          return id;
        })
        .finally(() => {
          creating = null;
        });
    }
    return creating;
  };
}
