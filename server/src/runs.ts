// Run lifecycle: idempotent submit, dispatch, harness event routing, supervision, cancel, recovery and reconciliation.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  isTerminal,
  type ChatMessage,
  type ModelRef,
  type Run,
  type RunStatus,
  type StopReason,
  type SubmitMessageRequest,
  type SubmitMessageResponse,
} from "@ia/shared";
import { kvSet } from "./db.ts";
import type { EventLog } from "./events.ts";
import { ApiError } from "./http.ts";
import { newMessageId, newRunId } from "./ids.ts";
import type { Harness, HarnessEvent, PromptPart } from "./opencode/types.ts";
import { buildPromptParts, CORRECTIVE_PROMPT, sessionSystemPrompt } from "./prompt.ts";
import { ACTIVE_STATUSES, correctiveKey, type SessionStore } from "./sessions.ts";
import type { DetectorInput, SupervisorProfile, TurnMonitor, Verdict } from "./supervisor/types.ts";
import { autoTitle, DEFAULT_SESSION_TITLE } from "./sessions.ts";
import { loadAttachments } from "./uploads.ts";
import { ATTACHMENT_PROCESSOR, prepareImageParts } from "./attachment-routing.ts";

export type MonitorFactory = (profile: SupervisorProfile, startedAt: number, restored?: unknown) => TurnMonitor;

export interface RunTiming {
  tickMs: number;
  persistMs: number;
  abortConfirmMs: number;
  statusPollMs: number;
  /** How often an active run re-checks harness status (and history when idle), in case an event was lost. */
  verifyMs: number;
  /** Retry interval for runs whose startup reconciliation had to be deferred. */
  reconcileRetryMs: number;
}

export const DEFAULT_RUN_TIMING: RunTiming = {
  tickMs: 1000,
  persistMs: 5000,
  abortConfirmMs: 10_000,
  statusPollMs: 250,
  verifyMs: 5000,
  reconcileRetryMs: 10_000,
};

/**
 * Detector reasons that may get a corrective attempt (supervisor contract: "attempt.start" clears exactly these).
 * turn_deadline (whole turn incl. recovery) and tool_budget (per turn) are final.
 */
export const RECOVERABLE: ReadonlySet<StopReason> = new Set<StopReason>([
  "generation_deadline",
  "no_progress",
  "repeated_tool",
  "tool_cycle",
  "repeated_text",
]);

/** Fixed, human-readable Run.detail sentences. Raw harness/provider text only ever goes to the server log. */
export const DETAIL = {
  userStop: "Stopped by user.",
  userStopUnconfirmed: "Stop requested but the harness did not confirm it.",
  supervisorStopUnconfirmed: "The supervisor stopped this run but the harness did not confirm the stop.",
  abortedOutside: "Generation was aborted outside the gateway.",
  dispatchFailed: "The model could not be started.",
  dispatchUnknown: "The gateway could not confirm whether the model started.",
  noReply: "The harness shows no reply for this turn.",
  restartBeforeDispatch: "gateway restarted before dispatch was confirmed",
  retrying: "Retrying once with a corrective prompt.",
} as const;

const STOP_DETAIL: Partial<Record<StopReason, string>> = {
  turn_deadline: "The turn took longer than the allowed time.",
  generation_deadline: "This attempt took longer than the allowed time.",
  no_progress: "The model stopped making progress.",
  tool_budget: "The model used up its tool-call budget for this turn.",
  repeated_tool: "The model repeated the same tool call without making progress.",
  tool_cycle: "The model kept cycling through the same tool calls.",
  repeated_text: "The model kept repeating the same text.",
};

const PROVIDER_ERROR_DETAIL: Record<string, string> = {
  APIError: "The model provider returned an error.",
  ProviderAuthError: "The model provider rejected its credentials.",
  MessageOutputLengthError: "The reply was cut off at the model's output limit.",
  ContextOverflowError: "The conversation is too long for this model.",
};

export const stopDetail = (reason: StopReason): string => STOP_DETAIL[reason] ?? "The supervisor stopped this run.";
export const providerErrorDetail = (name: string | null): string =>
  (name ? PROVIDER_ERROR_DETAIL[name] : undefined) ?? "The model failed while generating a reply.";

const ACTIVE_SQL = ACTIVE_STATUSES.map((s) => `'${s}'`).join(",");
const MAX_REQUEST_ID = 128;
const MAX_ATTACHMENTS = 20;
/** messageAttempt value for harness messages that belong to an earlier attempt or an earlier run. */
const STALE = 0;

interface RunRow {
  id: string;
  session_id: string;
  client_request_id: string;
  payload_digest: string;
  status: RunStatus;
  provider_id: string;
  model_id: string;
  attempt: number;
  tool_calls: number;
  monitor_state: string | null;
  created: number;
  started: number | null;
  ended: number | null;
  stop_reason: StopReason | null;
  detail: string | null;
  harness_message_id: string | null;
  user_stop: number;
}

interface ActiveRun {
  runId: string;
  sessionId: string;
  harnessSessionId: string;
  monitor: TurnMonitor;
  /** Current attempt (1 = original). */
  attempt: number;
  /** Gateway-chosen prompt message id of the current attempt. */
  messageId: string;
  /** Every prompt message id this run sent -> its attempt. Parts of these messages are echoes of our own input. */
  prompts: Map<string, number>;
  /** Harness message id -> attempt it belongs to (STALE for earlier attempts/runs). Late events of old attempts are dropped. */
  messageAttempt: Map<string, number>;
  /**
   * The harness has shown that the current attempt started (its user message, or a reply to it, arrived on the
   * event stream or is in history). Before that, every terminal event (idle, error) and every content event is a
   * leftover of an earlier attempt or run: OpenCode delivers an aborted turn's error/idle/snapshot events late.
   */
  confirmed: boolean;
  partText: Map<string, string>;
  tick: ReturnType<typeof setInterval>;
  lastPersist: number;
  lastVerify: number;
  dispatched: boolean;
  dispatchPromise: Promise<void>;
  stopPromise: Promise<void> | null;
  settling: Promise<void> | null;
  settleAgain: boolean;
  /** Name of the last non-abort harness error in the current attempt (the message text is only logged). */
  lastErrorName: string | null;
}

/** Admission limits for new user runs (see config.ts). */
export interface RunLimits {
  /** Runs active at once across all sessions. */
  maxActiveRuns: number;
  /** Runs created in any rolling 24 hours. A corrective attempt reuses its run's row, so it never counts. */
  maxRunsPerDay: number;
}

export interface RunManagerOptions {
  db: Database;
  harness: Harness;
  events: EventLog;
  sessions: SessionStore;
  workspace: string;
  profile: SupervisorProfile;
  monitorFactory: MonitorFactory;
  now: () => number;
  log: (line: string) => void;
  limits: RunLimits;
  timing?: Partial<RunTiming>;
}

const toRun = (r: RunRow): Run => ({
  id: r.id,
  sessionId: r.session_id,
  clientRequestId: r.client_request_id,
  status: r.status,
  model: { providerID: r.provider_id, modelID: r.model_id },
  attempt: r.attempt,
  toolCalls: r.tool_calls,
  createdAt: r.created,
  startedAt: r.started,
  endedAt: r.ended,
  stopReason: r.stop_reason,
  detail: r.detail,
});

const DAY_MS = 24 * 60 * 60 * 1000;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "12 minutes", "3 h 5 min": how long until the next daily slot frees up. */
function waitText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return plural(minutes, "minute", "minutes");
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

export const serverBusyMessage = (max: number): string =>
  `The assistant is already working on ${plural(max, "reply", "replies")} at once, its limit. Try again when one finishes.`;
export const dailyLimitMessage = (max: number, waitMs: number): string =>
  `The limit of ${plural(max, "message", "messages")} per 24 hours is reached. Try again in ${waitText(waitMs)}.`;

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 500);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type TurnOutcome =
  | { kind: "missing" } // the prompt message is not in history
  | { kind: "pending" } // the prompt is in history but nothing replied to it yet
  | { kind: "completed" }
  | { kind: "aborted" }
  | { kind: "failed" };

/** Classifies a turn from harness history: the assistant messages after the prompt message decide. */
export function turnOutcome(history: readonly ChatMessage[], messageId: string | null): TurnOutcome {
  const start = messageId ? history.findIndex((m) => m.id === messageId) : -1;
  if (start < 0) return { kind: "missing" };
  const last = history
    .slice(start + 1)
    .filter((m) => m.role === "assistant")
    .at(-1);
  if (!last) return { kind: "pending" };
  if (!last.error) return { kind: "completed" };
  return /abort/i.test(last.error) ? { kind: "aborted" } : { kind: "failed" };
}

function validateSubmit(body: unknown): SubmitMessageRequest {
  const b = (body ?? {}) as Partial<SubmitMessageRequest>;
  if (typeof b.clientRequestId !== "string" || !b.clientRequestId || b.clientRequestId.length > MAX_REQUEST_ID) {
    throw new ApiError(400, "bad_request", "clientRequestId is required");
  }
  if (typeof b.text !== "string") throw new ApiError(400, "bad_request", "text must be a string");
  const ids = b.attachmentIds ?? [];
  if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || !ids.every((i) => typeof i === "string")) {
    throw new ApiError(400, "bad_request", `attachmentIds must be up to ${MAX_ATTACHMENTS} strings`);
  }
  if (!b.text.trim() && ids.length === 0) throw new ApiError(400, "bad_request", "message is empty");
  return { clientRequestId: b.clientRequestId, text: b.text, attachmentIds: ids, model: b.model };
}

export class RunManager {
  private byRun = new Map<string, ActiveRun>();
  private bySession = new Map<string, ActiveRun>();
  private disconnected = false;
  private pendingReconcile = new Set<string>();
  private reconcileQueue: Promise<void> = Promise.resolve();
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly t: RunTiming;

  constructor(private o: RunManagerOptions) {
    this.t = { ...DEFAULT_RUN_TIMING, ...o.timing };
  }

  // ---------- queries ----------

  private row(id: string): RunRow {
    const row = this.o.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").get(id);
    if (!row) throw new ApiError(404, "not_found", "no such run");
    return row;
  }

  get(id: string): Run {
    return toRun(this.row(id));
  }

  latestForSession(sessionId: string): Run | null {
    const row = this.o.db.query<RunRow, [string]>("SELECT * FROM runs WHERE session_id = ? ORDER BY created DESC LIMIT 1").get(sessionId);
    return row ? toRun(row) : null;
  }

  /** The run that was active in a session when a file with this mtime was written (artifact attribution fallback). */
  runAt(sessionId: string, atMs: number): string | null {
    const row = this.o.db
      .query<{ id: string }, [string, number, number]>(
        "SELECT id FROM runs WHERE session_id = ? AND created <= ? AND (ended IS NULL OR ended >= ?) ORDER BY created DESC LIMIT 1",
      )
      .get(sessionId, atMs + 1000, atMs - 2000);
    return row?.id ?? null;
  }

  // ---------- submit ----------

  async submit(sessionId: string, body: unknown): Promise<SubmitMessageResponse> {
    const req = validateSubmit(body);
    const session = this.o.sessions.row(sessionId);
    const selected = this.o.sessions.resolveModel(req.model, { providerID: session.provider_id, modelID: session.model_id });
    const digest = createHash("sha256").update(JSON.stringify([req.text, req.attachmentIds, req.model ?? null])).digest("hex");
    const { db, events } = this.o;

    const accepted = db
      .transaction(() => {
        const existing = db
          .query<RunRow, [string, string]>("SELECT * FROM runs WHERE session_id = ? AND client_request_id = ?")
          .get(sessionId, req.clientRequestId);
        if (existing) {
          if (existing.payload_digest !== digest) throw new ApiError(409, "request_id_conflict", "clientRequestId was used for a different message");
          return { row: existing, deduplicated: true, attachments: [] };
        }
        if (this.o.sessions.row(sessionId).archived) throw new ApiError(409, "session_archived", "session is archived");
        const busy = db.query<{ id: string }, [string]>(`SELECT id FROM runs WHERE session_id = ? AND status IN (${ACTIVE_SQL})`).get(sessionId);
        if (busy) throw new ApiError(409, "session_busy", "another run is active in this session");
        const attachments = loadAttachments(db, sessionId, req.attachmentIds ?? []);
        const processor = this.o.sessions.modelInfo(ATTACHMENT_PROCESSOR);
        const model = attachments.length && selected.providerID === "oathbreaker" && processor?.vision ? processor : selected;
        // After dedup (a retry still gets its original run) and inside this immediate transaction, so concurrent
        // submits cannot both take the last slot.
        this.admit(this.o.now());
        const id = newRunId();
        const messageId = newMessageId(this.o.now());
        const now = this.o.now();
        // Name an untitled chat after its first message, so session lists stay readable on a phone.
        const prior = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM runs WHERE session_id = ?").get(sessionId)?.n ?? 0;
        if (prior === 0 && this.o.sessions.row(sessionId).title === DEFAULT_SESSION_TITLE) {
          const title = autoTitle(req.text, attachments.map((a) => a.name));
          if (title) db.query("UPDATE sessions SET title = ?, updated = ? WHERE id = ?").run(title, now, sessionId);
        }
        db.query(
          `INSERT INTO runs(id, session_id, client_request_id, payload_digest, status, provider_id, model_id, created, harness_message_id)
           VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        ).run(id, sessionId, req.clientRequestId, digest, model.providerID, model.modelID, now, messageId);
        events.append(sessionId, { type: "message.user", runId: id, messageId, text: req.text, attachments });
        events.append(sessionId, { type: "run.status", runId: id, status: "queued" });
        return { row: this.row(id), deduplicated: false, attachments };
      })
      .immediate();

    if (accepted.deduplicated) return { run: toRun(accepted.row), deduplicated: true };

    const row = accepted.row;
    const model = { providerID: row.provider_id, modelID: row.model_id };
    const active = this.activate(row, session.harness_session_id, this.o.now());
    const parts = buildPromptParts({
      workspace: this.o.workspace,
      sessionId,
      text: req.text,
      attachments: accepted.attachments,
      vision: this.o.sessions.modelInfo(model)?.vision ?? false,
    });
    active.dispatchPromise = this.dispatch(active, model, parts);
    await active.dispatchPromise;
    return { run: this.get(row.id), deduplicated: false };
  }

  /** Throws 429 when one more user run would break the rolling daily cap or the global concurrency cap. */
  private admit(at: number): void {
    const { db, limits } = this.o;
    const since = at - DAY_MS;
    // One row per user submit: corrective attempts update their run's row, so they are not counted.
    const usage = "(SELECT created FROM runs UNION ALL SELECT created FROM deleted_run_times)";
    const lastDay = db.query<{ n: number }, [number]>(`SELECT COUNT(*) AS n FROM ${usage} WHERE created > ?`).get(since)?.n ?? 0;
    if (lastDay >= limits.maxRunsPerDay) {
      // The slot frees when the run that puts the count at the cap leaves the 24-hour window.
      const blocking = db
        .query<{ created: number }, [number, number]>(`SELECT created FROM ${usage} WHERE created > ? ORDER BY created LIMIT 1 OFFSET ?`)
        .get(since, lastDay - limits.maxRunsPerDay);
      throw new ApiError(429, "daily_limit", dailyLimitMessage(limits.maxRunsPerDay, (blocking?.created ?? at) + DAY_MS - at));
    }
    const active = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM runs WHERE status IN (${ACTIVE_SQL})`).get()?.n ?? 0;
    if (active >= limits.maxActiveRuns) throw new ApiError(429, "server_busy", serverBusyMessage(limits.maxActiveRuns));
  }

  private activate(row: RunRow, harnessSessionId: string, startedAt: number, restored?: unknown): ActiveRun {
    const messageId = row.harness_message_id ?? "";
    const active: ActiveRun = {
      runId: row.id,
      sessionId: row.session_id,
      harnessSessionId,
      monitor: this.o.monitorFactory(this.o.profile, startedAt, restored),
      attempt: row.attempt,
      messageId,
      prompts: new Map(messageId ? [[messageId, row.attempt]] : []),
      messageAttempt: new Map(),
      confirmed: false,
      partText: new Map(),
      tick: setInterval(() => this.onTick(active), this.t.tickMs),
      lastPersist: this.o.now(),
      lastVerify: this.o.now(),
      dispatched: false,
      dispatchPromise: Promise.resolve(),
      stopPromise: null,
      settling: null,
      settleAgain: false,
      lastErrorName: null,
    };
    this.byRun.set(row.id, active);
    this.bySession.set(row.session_id, active);
    return active;
  }

  private deactivate(runId: string): void {
    const active = this.byRun.get(runId);
    if (!active) return;
    clearInterval(active.tick);
    this.byRun.delete(runId);
    if (this.bySession.get(active.sessionId) === active) this.bySession.delete(active.sessionId);
  }

  /** True while this ActiveRun is the live record for its run and no stop flow owns it. */
  private isLive(active: ActiveRun): boolean {
    return this.byRun.get(active.runId) === active && !active.stopPromise;
  }

  /** Starts one attempt: feeds attempt.start (which clears a recoverable verdict), then sends the prompt. */
  private async dispatch(active: ActiveRun, model: ModelRef, parts: PromptPart[]): Promise<void> {
    active.dispatched = false;
    active.confirmed = false;
    const verdict = active.monitor.feed({ kind: "attempt.start", at: this.o.now() });
    if (verdict.stop) {
      // Only final verdicts (turn_deadline, tool_budget) survive attempt.start: never send another prompt.
      const reason = verdict.reason ?? "turn_deadline";
      this.finish(active.runId, "interrupted", reason, stopDetail(reason));
      return;
    }
    const { messageId, harnessSessionId } = active;
    try {
      await prepareImageParts(this.o.workspace, active.sessionId, parts);
    } catch {
      this.finish(active.runId, "failed", "provider_error", "Unable to decode the attached photo. Try exporting it as JPEG.");
      return;
    }
    if (!this.isLive(active)) return;
    try {
      await this.o.harness.prompt({ harnessSessionId, messageId, model, parts, system: sessionSystemPrompt(active.sessionId) });
    } catch (err) {
      // The call can fail after OpenCode accepted the prompt (e.g. a slow response hit the client timeout).
      this.o.log(`prompt for run ${active.runId} failed: ${errText(err)}`);
      const recorded = await this.promptRecorded(harnessSessionId, messageId);
      if (this.byRun.get(active.runId) !== active) return;
      if (recorded === false) {
        this.finish(active.runId, "failed", "provider_error", DETAIL.dispatchFailed);
        return;
      }
      if (recorded === null) {
        void this.o.harness.abort(harnessSessionId).catch(() => false); // best effort: never leave an orphaned turn running
        this.finish(active.runId, "uncertain", "harness_error", DETAIL.dispatchUnknown);
        return;
      }
      this.o.log(`prompt for run ${active.runId} was accepted despite the error; continuing`);
      active.confirmed = true;
    }
    if (this.byRun.get(active.runId) !== active) return;
    active.dispatched = true;
    active.lastVerify = this.o.now();
    const now = this.o.now();
    this.o.db.query("UPDATE runs SET started = COALESCE(started, ?) WHERE id = ?").run(now, active.runId);
    if (this.o.db.query("UPDATE runs SET status = 'running' WHERE id = ? AND status = 'queued'").run(active.runId).changes) {
      this.o.events.append(active.sessionId, { type: "run.status", runId: active.runId, status: "running" });
    }
    // Terminal events may have arrived while the prompt call was in flight.
    if (active.confirmed) this.requestSettle(active);
  }

  /** true/false: whether the harness history holds this prompt; null when history could not be read. */
  private async promptRecorded(harnessSessionId: string, messageId: string): Promise<boolean | null> {
    try {
      return (await this.o.harness.messages(harnessSessionId)).some((m) => m.id === messageId);
    } catch (err) {
      this.o.log(`history check failed: ${errText(err)}`);
      return null;
    }
  }

  // ---------- terminal transitions ----------

  /** Moves an active run to a terminal status exactly once. */
  private finish(runId: string, status: RunStatus, reason: StopReason | null, detail: string | null): boolean {
    const active = this.byRun.get(runId);
    const snapshot = active ? JSON.stringify(active.monitor.snapshot()) : null;
    const changed = this.o.db
      .query(
        `UPDATE runs SET status = ?, stop_reason = ?, detail = ?, ended = ?, monitor_state = COALESCE(?, monitor_state)
         WHERE id = ? AND status IN (${ACTIVE_SQL})`,
      )
      .run(status, reason, detail, this.o.now(), snapshot, runId).changes;
    if (changed) {
      const row = this.row(runId);
      this.o.events.flushRun(runId);
      if (status === "failed" && detail) this.o.events.append(row.session_id, { type: "error", runId, message: detail });
      this.o.events.append(row.session_id, { type: "run.status", runId, status, stopReason: reason, detail });
    }
    this.deactivate(runId);
    return changed > 0;
  }

  private toCancelling(runId: string, reason: StopReason, detail: string): boolean {
    const changed = this.o.db
      .query("UPDATE runs SET status = 'cancelling', stop_reason = ?, detail = ? WHERE id = ? AND status IN ('queued','running','recovering')")
      .run(reason, detail, runId).changes;
    if (changed) {
      const row = this.row(runId);
      this.o.events.append(row.session_id, { type: "run.status", runId, status: "cancelling", stopReason: reason, detail });
    }
    return changed > 0;
  }

  // ---------- cancellation & recovery ----------

  /** User stop: idempotent; the persisted user_stop flag is set first so a racing detector can never start recovery. */
  async cancel(runId: string): Promise<Run> {
    const row = this.row(runId);
    if (isTerminal(row.status)) return toRun(row);
    this.o.db.query("UPDATE runs SET user_stop = 1, stop_reason = 'user_stop' WHERE id = ?").run(runId);
    this.toCancelling(runId, "user_stop", DETAIL.userStop);
    const active = this.byRun.get(runId);
    if (active) {
      active.stopPromise ??= this.stopFlow(active, "user_stop");
      await active.stopPromise;
    } else {
      const hsid = this.o.sessions.row(row.session_id).harness_session_id;
      const confirmed = await this.abortAndConfirm(hsid);
      this.finish(runId, confirmed ? "interrupted" : "uncertain", "user_stop", confirmed ? DETAIL.userStop : DETAIL.userStopUnconfirmed);
    }
    return this.get(runId);
  }

  private check(active: ActiveRun, verdict: Verdict): void {
    if (!verdict.stop || !this.isLive(active)) return;
    const reason = verdict.reason ?? "no_progress";
    if (!this.toCancelling(active.runId, reason, stopDetail(reason))) return;
    active.stopPromise = this.stopFlow(active, reason);
  }

  private async stopFlow(active: ActiveRun, reason: StopReason): Promise<void> {
    // Yield first: a stop raised inside dispatch() runs before the caller has stored the new dispatchPromise.
    await null;
    await active.dispatchPromise;
    if (this.byRun.get(active.runId) !== active) return;
    const confirmed = await this.abortAndConfirm(active.harnessSessionId);
    const row = this.row(active.runId);
    if (row.status !== "cancelling") return;
    if (row.user_stop) {
      this.finish(row.id, confirmed ? "interrupted" : "uncertain", "user_stop", confirmed ? DETAIL.userStop : DETAIL.userStopUnconfirmed);
    } else if (!confirmed) {
      this.finish(row.id, "uncertain", reason, DETAIL.supervisorStopUnconfirmed);
    } else if (RECOVERABLE.has(reason) && row.attempt < 1 + this.o.profile.maxCorrectiveAttempts) {
      this.recover(active, reason);
    } else {
      this.finish(row.id, "interrupted", reason, stopDetail(reason));
    }
  }

  /** Synchronous up to dispatch so a concurrent user cancel always sees a consistent status. */
  private recover(active: ActiveRun, reason: StopReason): void {
    const { db } = this.o;
    const messageId = newMessageId(this.o.now());
    const detail = `${stopDetail(reason)} ${DETAIL.retrying}`;
    const moved = db
      .transaction(() => {
        const changed = db
          .query("UPDATE runs SET status = 'recovering', attempt = attempt + 1, harness_message_id = ?, detail = ? WHERE id = ? AND status = 'cancelling' AND user_stop = 0")
          .run(messageId, detail, active.runId).changes;
        if (changed) kvSet(db, correctiveKey(active.sessionId, messageId), active.runId);
        return changed > 0;
      })
      .immediate();
    if (!moved) return;
    this.o.events.append(active.sessionId, { type: "run.status", runId: active.runId, status: "recovering", stopReason: reason, detail });
    const row = this.row(active.runId);
    // Everything seen so far belongs to the stopped attempt; its late events (aborted error, idle, final snapshot) are dropped.
    for (const id of active.messageAttempt.keys()) active.messageAttempt.set(id, STALE);
    active.attempt = row.attempt;
    active.messageId = messageId;
    active.prompts.set(messageId, row.attempt);
    active.partText.clear();
    active.lastErrorName = null;
    active.stopPromise = null;
    active.dispatchPromise = this.dispatch(active, { providerID: row.provider_id, modelID: row.model_id }, [{ type: "text", text: CORRECTIVE_PROMPT }]);
  }

  private async abortAndConfirm(harnessSessionId: string): Promise<boolean> {
    try {
      await this.o.harness.abort(harnessSessionId);
    } catch (err) {
      this.o.log(`abort failed: ${errText(err)}`);
    }
    const deadline = this.o.now() + this.t.abortConfirmMs;
    for (;;) {
      if ((await this.safeStatus(harnessSessionId)) === "idle") return true;
      if (this.o.now() >= deadline) return false;
      await sleep(this.t.statusPollMs);
    }
  }

  private async safeStatus(harnessSessionId: string): Promise<"busy" | "idle" | "retry" | "unknown"> {
    try {
      return await this.o.harness.status(harnessSessionId);
    } catch {
      return "unknown";
    }
  }

  // ---------- settling a turn from harness state ----------

  /** Coalesces settle checks per run; a request that arrives mid-check triggers one more check afterwards. */
  private requestSettle(active: ActiveRun): void {
    if (!this.isLive(active)) return;
    if (active.settling) {
      active.settleAgain = true;
      return;
    }
    active.settling = (async () => {
      do {
        active.settleAgain = false;
        await this.settle(active);
      } while (active.settleAgain && this.isLive(active));
    })()
      .catch((err: unknown) => this.o.log(`settle failed for ${active.runId}: ${errText(err)}`))
      .finally(() => {
        active.settling = null;
      });
  }

  /**
   * Ends the current attempt only when the harness itself shows it ended: status idle AND history holds a reply to
   * this attempt's prompt. Events alone are not trusted, because an aborted attempt's error/idle events can arrive
   * after the next attempt was dispatched.
   */
  private async settle(active: ActiveRun): Promise<void> {
    if (!this.isLive(active)) return;
    const attempt = active.attempt;
    const unchanged = (): boolean => this.isLive(active) && active.attempt === attempt;
    if ((await this.safeStatus(active.harnessSessionId)) !== "idle") return;
    if (!unchanged()) return;
    let history: ChatMessage[];
    try {
      history = await this.o.harness.messages(active.harnessSessionId);
    } catch (err) {
      this.o.log(`history read failed for ${active.runId}: ${errText(err)}`);
      return;
    }
    if (!unchanged()) return;
    const outcome = turnOutcome(history, active.messageId);
    if (outcome.kind === "missing") return;
    active.confirmed = true;
    switch (outcome.kind) {
      case "pending":
        // Idle with no reply: only a reported provider error ends it here; otherwise the monitor bounds the wait.
        if (active.lastErrorName) this.finish(active.runId, "failed", "provider_error", providerErrorDetail(active.lastErrorName));
        return;
      case "completed":
        this.finish(active.runId, "completed", null, null);
        return;
      case "aborted": {
        const user = this.row(active.runId).user_stop === 1;
        this.finish(active.runId, "interrupted", user ? "user_stop" : "harness_error", user ? DETAIL.userStop : DETAIL.abortedOutside);
        return;
      }
      case "failed":
        this.finish(active.runId, "failed", "provider_error", providerErrorDetail(active.lastErrorName));
        return;
    }
  }

  // ---------- harness events ----------

  start(): void {
    this.unsubscribe = this.o.harness.subscribe((e) => {
      try {
        this.onHarnessEvent(e);
      } catch (err) {
        this.o.log(`harness event handling failed: ${errText(err)}`);
      }
    });
    this.retryTimer = setInterval(() => {
      if (this.pendingReconcile.size) void this.reconcileStartup([...this.pendingReconcile]);
    }, this.t.reconcileRetryMs);
  }

  onHarnessEvent(e: HarnessEvent): void {
    if (e.kind === "disconnected") {
      this.disconnected = true;
      return;
    }
    if (e.kind === "connected") {
      if (this.disconnected) this.reconcileActive();
      if (this.pendingReconcile.size) void this.reconcileStartup([...this.pendingReconcile]);
      this.disconnected = false;
      return;
    }
    const sessionId = this.o.sessions.sessionIdForHarness(e.harnessSessionId);
    const active = sessionId ? this.bySession.get(sessionId) : undefined;
    if (active) this.route(active, e);
  }

  /** Attempt a harness message belongs to; unknown messages belong to the current attempt only once it is confirmed. */
  private attemptOf(active: ActiveRun, messageId: string): number {
    let attempt = active.messageAttempt.get(messageId);
    if (attempt === undefined) {
      attempt = active.confirmed ? active.attempt : STALE;
      active.messageAttempt.set(messageId, attempt);
    }
    return attempt;
  }

  private isCurrent(active: ActiveRun, messageId: string): boolean {
    return !active.prompts.has(messageId) && this.attemptOf(active, messageId) === active.attempt;
  }

  private route(active: ActiveRun, e: Exclude<HarnessEvent, { kind: "connected" } | { kind: "disconnected" }>): void {
    const at = this.o.now();
    const feed = (v: Verdict): void => this.check(active, v);
    switch (e.kind) {
      case "user.message":
        if (e.messageId === active.messageId) active.confirmed = true;
        return;
      case "assistant.message": {
        const attempt = e.parentId !== undefined ? (active.prompts.get(e.parentId) ?? STALE) : this.attemptOf(active, e.messageId);
        active.messageAttempt.set(e.messageId, attempt);
        if (attempt === active.attempt) active.confirmed = true;
        return;
      }
      case "text.delta":
      case "text.snapshot": {
        if (!this.isCurrent(active, e.messageId)) return;
        const prev = active.partText.get(e.partId) ?? "";
        let delta: string;
        if (e.kind === "text.delta") delta = e.delta;
        else if (e.text.startsWith(prev) && e.text.length > prev.length) delta = e.text.slice(prev.length);
        else return;
        active.partText.set(e.partId, prev + delta);
        this.o.events.appendDelta(active.sessionId, { type: "text.delta", runId: active.runId, messageId: e.messageId, partId: e.partId, delta });
        if (!active.stopPromise) feed(active.monitor.feed({ kind: "text", at, delta }));
        return;
      }
      case "reasoning.delta":
        if (!this.isCurrent(active, e.messageId)) return;
        this.o.events.appendDelta(active.sessionId, { type: "reasoning.delta", runId: active.runId, messageId: e.messageId, partId: e.partId, delta: e.delta });
        if (!active.stopPromise) feed(active.monitor.feed({ kind: "reasoning", at, delta: e.delta }));
        return;
      case "tool.start":
        if (!this.isCurrent(active, e.messageId)) return;
        this.o.db.query("UPDATE runs SET tool_calls = tool_calls + 1 WHERE id = ?").run(active.runId);
        this.o.events.append(active.sessionId, { type: "tool.start", runId: active.runId, callId: e.callId, tool: e.tool, ...(e.title ? { title: e.title } : {}) });
        if (!active.stopPromise) feed(active.monitor.feed({ kind: "tool.start", at, tool: e.tool, input: e.input, callId: e.callId }));
        this.persist(active);
        return;
      case "tool.end":
        if (!this.isCurrent(active, e.messageId)) return;
        this.o.events.append(active.sessionId, { type: "tool.end", runId: active.runId, callId: e.callId, tool: e.tool, ok: e.ok, ...(e.title ? { title: e.title } : {}) });
        if (!active.stopPromise) {
          const input: Extract<DetectorInput, { kind: "tool.end" }> = { kind: "tool.end", at, tool: e.tool, ok: e.ok, callId: e.callId };
          if (e.output !== undefined) input.output = e.output;
          feed(active.monitor.feed(input));
        }
        this.persist(active);
        return;
      case "idle":
        if (active.confirmed) this.requestSettle(active);
        return;
      case "status":
        if (e.status === "idle" && active.confirmed) this.requestSettle(active);
        return;
      case "error":
        if (!active.confirmed) {
          this.o.log(`dropped harness error from an earlier attempt of ${active.runId}: ${e.name}`);
          return;
        }
        this.o.log(`harness error for ${active.runId}: ${e.name}: ${e.message.slice(0, 300)}`);
        if (!e.aborted) active.lastErrorName = e.name;
        this.requestSettle(active);
        return;
    }
  }

  private onTick(active: ActiveRun): void {
    if (!this.isLive(active)) return;
    const now = this.o.now();
    this.check(active, active.monitor.feed({ kind: "tick", at: now }));
    if (!this.isLive(active)) return;
    if (now - active.lastPersist >= this.t.persistMs) this.persist(active);
    if (active.dispatched && now - active.lastVerify >= this.t.verifyMs) {
      active.lastVerify = now;
      this.requestSettle(active);
    }
  }

  private persist(active: ActiveRun): void {
    active.lastPersist = this.o.now();
    this.o.db.query("UPDATE runs SET monitor_state = ? WHERE id = ?").run(JSON.stringify(active.monitor.snapshot()), active.runId);
  }

  // ---------- reconciliation ----------

  /** Harness stream came back: settle runs whose turn ended while we were not listening. */
  private reconcileActive(): void {
    for (const active of [...this.byRun.values()]) if (active.dispatched) this.requestSettle(active);
  }

  /** Gateway start (and retries): settle every run left active. Never re-prompts. Calls are serialized. */
  reconcileStartup(ids?: string[]): Promise<void> {
    const run = this.reconcileQueue.then(() => this.reconcileRows(ids));
    this.reconcileQueue = run.catch(() => undefined);
    return run;
  }

  private async reconcileRows(ids?: string[]): Promise<void> {
    const rows = ids
      ? ids.flatMap((id) => this.o.db.query<RunRow, [string]>("SELECT * FROM runs WHERE id = ?").all(id))
      : this.o.db.query<RunRow, []>(`SELECT * FROM runs WHERE status IN (${ACTIVE_SQL}) ORDER BY created`).all();
    for (const id of ids ?? []) this.pendingReconcile.delete(id);
    for (const row of rows) {
      this.pendingReconcile.delete(row.id);
      if (isTerminal(row.status) || this.byRun.has(row.id)) continue;
      try {
        await this.reconcileOne(row);
      } catch (err) {
        this.pendingReconcile.add(row.id);
        this.o.log(`reconcile deferred for ${row.id}: ${errText(err)}`);
      }
    }
  }

  private async reconcileOne(row: RunRow): Promise<void> {
    const hsid = this.o.sessions.row(row.session_id).harness_session_id;
    const history = await this.o.harness.messages(hsid);
    const outcome = turnOutcome(history, row.harness_message_id);
    if (outcome.kind === "missing") {
      this.finish(row.id, "uncertain", "restart_reconcile", DETAIL.restartBeforeDispatch);
      return;
    }
    const status = await this.o.harness.status(hsid);
    if (status === "unknown") throw new Error("harness status unknown");
    if (status === "idle") {
      if (row.status === "cancelling" || row.user_stop) {
        const reason = row.user_stop ? "user_stop" : (row.stop_reason ?? "harness_error");
        this.finish(row.id, "interrupted", reason, row.user_stop ? DETAIL.userStop : stopDetail(reason));
      } else if (outcome.kind === "completed") this.finish(row.id, "completed", null, null);
      else if (outcome.kind === "aborted") this.finish(row.id, "interrupted", "harness_error", DETAIL.abortedOutside);
      else if (outcome.kind === "failed") this.finish(row.id, "failed", "provider_error", providerErrorDetail(null));
      else this.finish(row.id, "uncertain", "restart_reconcile", DETAIL.noReply);
      return;
    }
    const restored: unknown = row.monitor_state ? JSON.parse(row.monitor_state) : undefined;
    let active: ActiveRun;
    try {
      active = this.activate(row, hsid, row.started ?? row.created, restored);
    } catch (err) {
      // An unreadable snapshot must not wedge the session: supervise the rest of the turn with fresh counters.
      this.o.log(`monitor state for ${row.id} not restored: ${errText(err)}`);
      active = this.activate(row, hsid, row.started ?? row.created);
    }
    active.dispatched = true;
    active.confirmed = true;
    if (row.status === "cancelling") active.stopPromise = this.stopFlow(active, row.stop_reason ?? "user_stop");
  }

  close(): void {
    this.unsubscribe?.();
    if (this.retryTimer) clearInterval(this.retryTimer);
    for (const id of [...this.byRun.keys()]) this.deactivate(id);
  }
}
