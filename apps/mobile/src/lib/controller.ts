import {
  isTerminal,
  type AppEvent,
  type ModelInfo,
  type ModelRef,
  type Run,
  type RunStatus,
  type Session,
  type StopReason,
  type UploadResponse,
} from "@ia/shared";
import type { Api } from "./api";
import { Draft, type LocalFile } from "./composer";
import type { Connection } from "./connection";
import { isFatalForStream, isRetryable, plainError } from "./errors";
import type { KeyValueStore } from "./kv";
import { createEnsureSession, findRunStart, settleHistory, StreamSlot } from "./live";
import { clearPending, deliver, loadPending, sendDraft, type PendingSend, type SendDeps, type SendOutcome } from "./send";
import { runPhase, type PhaseView } from "./status";
import { abortableSleep, EventStream, STALL_MS, type StreamState } from "./stream";
import { activeTool, addRunNote, applyEvents, emptyTranscript, fromHistory, type TranscriptState } from "./transcript";

// The chat app without any UI (DOM-free port of clients/web/src/app.ts). React
// components subscribe to `state` and call the action methods; everything here
// is exercised by bun tests and by scripts/smoke-live.ts against the gateway.

export interface RunView {
  id: string;
  status: RunStatus;
  stopReason: StopReason | null;
  detail: string | null;
}

const toRunView = (r: Run): RunView => ({ id: r.id, status: r.status, stopReason: r.stopReason, detail: r.detail });

export interface Toast {
  id: number;
  text: string;
}

export interface ChatState {
  sessions: Session[];
  models: ModelInfo[];
  defaultModel?: ModelRef | null;
  /** Session shown in the chat screen, or null on the list. */
  currentId: string | null;
  title: string;
  model: ModelRef | null;
  transcript: TranscriptState;
  run: RunView | null;
  stream: StreamState | null;
  /** Sends awaiting the gateway's answer (blocks double submits). */
  inflight: number;
  refreshing: boolean;
  /** Attachment id → local file URI of an image this device uploaded. */
  localPreviews: Readonly<Record<string, string>>;
  /** The open chat's message that the gateway has not acknowledged (shown as unsent, with Retry). */
  pending: PendingSend | null;
  toast: Toast | null;
}

/** The composer's main button while no run is active. */
export interface SendAction {
  /** "Retry" when an unsent message is waiting: pressing resends it (same clientRequestId) before anything else. */
  label: "Send" | "Retry";
  enabled: boolean;
}

export interface ControllerDeps {
  clearSessionCache?(id: string): Promise<void>;
  api: Api;
  connection: Connection;
  /** Persisted store for unacknowledged sends. */
  store: KeyValueStore;
  uuid(): string;
  newKey(): string;
  random(): number;
  sleep(ms: number): Promise<void>;
  /** Defers a transcript flush (requestAnimationFrame on the phone, a microtask in tests). */
  schedule(fn: () => void): void;
  upload(sessionId: string, file: LocalFile, onProgress: (fraction: number) => void): Promise<UploadResponse>;
  stallMs?: number;
}

export const modelKey = (m: ModelRef): string => `${m.providerID}/${m.modelID}`;

export class ChatController {
  private value: ChatState = {
    sessions: [],
    models: [],
    currentId: null,
    title: "",
    model: null,
    transcript: emptyTranscript(),
    run: null,
    stream: null,
    inflight: 0,
    refreshing: false,
    localPreviews: {},
    pending: null,
    toast: null,
  };
  private readonly listeners = new Set<() => void>();
  /** Bumped on every session switch so stale async results are dropped. */
  private epoch = 0;
  private accountEpoch = 0;
  private queue: AppEvent[] = [];
  private flushScheduled = false;
  private toastSeq = 0;
  readonly draft: Draft;
  private readonly slot: StreamSlot<EventStream>;
  private readonly ensureSession: () => Promise<string>;
  private readonly sendDeps: SendDeps;

  constructor(private readonly deps: ControllerDeps) {
    this.slot = new StreamSlot((id, cursor) => this.makeStream(id, cursor));
    this.ensureSession = createEnsureSession({
      currentId: () => this.value.currentId,
      epoch: () => this.epoch,
      create: async () => (await this.createSession()).id,
      adopt: (id) => {
        this.set({ currentId: id, title: "Untitled" });
        this.slot.open(id, 0);
      },
    });
    this.draft = new Draft({
      ensureSession: () => this.ensureSession(),
      upload: (sid, file, onProgress) => deps.upload(sid, file, onProgress),
      notify: (m) => this.toast(m),
      newKey: deps.newKey,
    });
    this.sendDeps = {
      submit: (sid, req) => deps.api.submit(sid, req),
      isRetryable,
      sleep: deps.sleep,
      store: deps.store,
    };
  }

  // ---------- State ----------

  get state(): ChatState {
    return this.value;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<ChatState>): void {
    this.value = { ...this.value, ...patch };
    for (const l of this.listeners) l();
  }

  toast(text: string): void {
    this.set({ toast: { id: ++this.toastSeq, text } });
  }

  dismissToast(id: number): void {
    if (this.value.toast?.id === id) this.set({ toast: null });
  }

  runActive(): boolean {
    return this.value.run !== null && !isTerminal(this.value.run.status);
  }

  /** The run-state line: connecting, receiving, running a tool, recovering, … with the stop-reason sentence. */
  phase(): PhaseView {
    const run = this.value.run;
    return runPhase({
      run,
      stream: this.value.stream,
      activeTool: activeTool(this.value.transcript, run?.id ?? null),
      receiving: run ? Boolean(this.value.transcript.receivedRuns[run.id]) : false,
    });
  }

  canSend(): boolean {
    return !this.runActive() && this.value.inflight === 0 && !this.draft.uploading;
  }

  /** Send for a non-empty draft; Retry (even with an empty draft) while an unsent message is waiting. */
  sendAction(): SendAction {
    const retry = this.value.pending !== null;
    return { label: retry ? "Retry" : "Send", enabled: this.canSend() && (retry || this.draft.check().ok) };
  }

  /** Re-reads the open chat's unacknowledged message from the store. */
  private syncPending(): PendingSend | null {
    const id = this.value.currentId;
    const pending = id ? loadPending(this.deps.store, id) : null;
    if (pending?.payload.clientRequestId !== this.value.pending?.payload.clientRequestId) this.set({ pending });
    return pending;
  }

  // ---------- Startup / list ----------

  /** Loads sessions + models (Startup.load). Rejects with ApiHttpError. */
  async load(): Promise<void> {
    const account = this.accountEpoch;
    const [{ sessions }, { models, defaultModel }] = await Promise.all([this.deps.api.listSessions(), this.deps.api.models()]);
    if (account === this.accountEpoch) this.set({ sessions, models, defaultModel });
  }

  async refreshSessions(): Promise<void> {
    this.set({ refreshing: true });
    try {
      const { sessions } = await this.deps.api.listSessions();
      this.set({ sessions });
      if (this.value.models.length === 0) this.set({ models: (await this.deps.api.models()).models });
    } catch (err) {
      this.toast(`Could not refresh: ${plainError(err)}`);
    } finally {
      this.set({ refreshing: false });
    }
  }

  private upsertSession(s: Session): void {
    const sessions = this.value.sessions.slice();
    const i = sessions.findIndex((x) => x.id === s.id);
    if (i >= 0) sessions[i] = s;
    else sessions.unshift(s);
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    const patch: Partial<ChatState> = { sessions };
    if (s.id === this.value.currentId) {
      patch.title = s.title || "Untitled";
      patch.model = s.model;
    }
    this.set(patch);
  }

  private async createSession(model?: ModelRef): Promise<Session> {
    const { session } = await this.deps.api.createSession(model ? { model } : {});
    this.upsertSession(session);
    return session;
  }

  /** New chat: creates the session and opens it. Returns its id (null on failure, with a toast). */
  async newChat(model?: ModelRef): Promise<string | null> {
    try {
      const s = await this.createSession(model);
      await this.selectSession(s.id);
      return s.id;
    } catch (err) {
      this.toast(`Could not create a chat: ${plainError(err)}`);
      return null;
    }
  }

  async rename(id: string, title: string): Promise<void> {
    const t = title.trim();
    if (!t) return;
    try {
      this.upsertSession((await this.deps.api.updateSession(id, { title: t })).session);
    } catch (err) {
      this.toast(`Rename failed: ${plainError(err)}`);
    }
  }

  async archive(id: string, permanent = false): Promise<void> {
    try {
      if (permanent) {
        await this.deps.api.deleteSession(id);
        await this.deps.clearSessionCache?.(id);
        clearPending(this.deps.store, id);
      } else await this.deps.api.archiveSession(id);
      this.set({ sessions: this.value.sessions.filter((s) => s.id !== id) });
      if (id === this.value.currentId) this.closeChat();
    } catch (err) {
      this.toast(`${permanent ? "Delete" : "Archive"} failed: ${plainError(err)}`);
    }
  }

  async setDefaultModel(model: ModelRef): Promise<void> {
    const account = this.accountEpoch;
    const { defaultModel } = await this.deps.api.setDefaultModel(model);
    if (account === this.accountEpoch) this.set({ defaultModel });
  }

  async setModel(model: ModelRef): Promise<void> {
    const id = this.value.currentId;
    if (!id) return;
    const before = this.value.model;
    this.set({ model });
    try {
      this.upsertSession((await this.deps.api.updateSession(id, { model })).session);
    } catch (err) {
      this.set({ model: before });
      this.toast(`Model change failed: ${plainError(err)}`);
    }
  }

  // ---------- Opening a chat ----------

  private resetView(): void {
    this.epoch++;
    this.slot.close();
    this.queue = [];
    this.draft.reset();
    this.set({ transcript: emptyTranscript(), run: null, stream: null, localPreviews: {}, pending: null });
  }

  closeChat(): void {
    this.resetView();
    this.set({ currentId: null, title: "", model: null });
  }

  async selectSession(id: string): Promise<void> {
    if (id === this.value.currentId && this.slot.follows(id)) return;
    this.resetView();
    const epoch = this.epoch;
    const known = this.value.sessions.find((s) => s.id === id);
    this.set({ currentId: id, title: known?.title || "Untitled", model: known?.model ?? null });
    try {
      const cursor = await this.loadHistory(id, epoch);
      if (epoch !== this.epoch) return;
      this.slot.open(id, cursor);
      const pending = this.syncPending();
      if (pending) void this.dispatchPending(pending);
    } catch (err) {
      if (epoch === this.epoch) this.toast(`Could not open the chat: ${plainError(err)}`);
    }
  }

  /**
   * Loads session + history; returns the event cursor to stream from.
   *
   * A run in flight is rebuilt from its own events, not from the snapshot: the
   * stream restarts at the run's message.user, and replaying that event replaces
   * the snapshot's copy of the turn (transcript.ts). A projection carries no part
   * ids, so streaming from lastSeq on top of it would render every event between
   * lastSeq and the snapshot twice, and split the reply into two Markdown blocks.
   */
  private async loadHistory(id: string, epoch: number): Promise<number> {
    // Session first: its lastSeq is ≤ what the history snapshot reflects, so nothing is missed.
    const { session, run } = await this.deps.api.getSession(id);
    const active = run !== null && !isTerminal(run.status);
    const [{ messages }, start] = await Promise.all([
      this.deps.api.messages(id),
      active ? findRunStart((after, limit) => this.deps.api.eventsPage(id, after, limit), run.id, session.lastSeq).catch(() => null) : null,
    ]);
    const cursor = start ? start.seq - 1 : session.lastSeq;
    if (epoch !== this.epoch) return cursor;
    this.upsertSession(session);
    this.dropPendingIfAccepted(id, run);
    let transcript = fromHistory(messages);
    // Run notes are not in the projected history: re-add the latest run's explanation
    // (a replayed run gets its notes from its own run.status events).
    if (run && !start) transcript = addRunNote(transcript, run.id, run.status, run.stopReason, run.detail);
    // The stream (re)starts at `cursor` and delivers everything after it again.
    this.queue = [];
    this.set({ transcript, run: run ? toRunView(run) : null });
    return cursor;
  }

  /** The latest run carries the stored message's clientRequestId: the gateway has it, nothing to resend. */
  private dropPendingIfAccepted(id: string, run: Run | null): void {
    const pending = loadPending(this.deps.store, id);
    if (pending && run && run.clientRequestId === pending.payload.clientRequestId) clearPending(this.deps.store, id);
  }

  private makeStream(id: string, cursor: number): EventStream {
    const epoch = this.epoch;
    return new EventStream(
      id,
      cursor,
      {
        open: (sid, after, signal) => this.deps.api.openEvents(sid, after, signal),
        catchUp: (sid, after) => this.deps.api.eventsPage(sid, after),
        sleep: abortableSleep,
        random: this.deps.random,
        isFatal: isFatalForStream,
      },
      {
        onEvent: (ev) => {
          if (epoch === this.epoch) this.enqueue(ev);
        },
        onExpired: () => this.loadHistory(id, epoch),
        onState: (s) => {
          if (epoch === this.epoch) this.set({ stream: s });
        },
        onFatal: (err) => {
          if (epoch === this.epoch) this.toast(`Live updates stopped: ${plainError(err)} They resume when you come back to the app.`);
        },
      },
      this.deps.stallMs ?? STALL_MS,
    );
  }

  // ---------- Live events (batched: one state update per frame) ----------

  private enqueue(ev: AppEvent): void {
    this.queue.push(ev);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.deps.schedule(() => this.flush());
  }

  /** Applies queued events now (also used before reading the transcript in tests/smoke). */
  flush(): void {
    this.flushScheduled = false;
    const events = this.queue;
    this.queue = [];
    if (events.length === 0) return;
    let run = this.value.run;
    let ended: string | null = null;
    for (const ev of events) {
      if (ev.type !== "run.status") continue;
      run = { id: ev.runId, status: ev.status, stopReason: ev.stopReason ?? null, detail: ev.detail ?? null };
      ended = isTerminal(ev.status) ? ev.sessionId : null;
    }
    const last = events[events.length - 1]!;
    this.set({ transcript: applyEvents(this.value.transcript, events), run, ...this.bumpSession(last) });
    if (ended) void this.refreshAfterRun(ended);
  }

  /** Keeps the list's order fresh while a chat streams. */
  private bumpSession(ev: AppEvent): Partial<ChatState> {
    const i = this.value.sessions.findIndex((s) => s.id === ev.sessionId);
    if (i < 0) return {};
    const sessions = this.value.sessions.slice();
    sessions[i] = { ...sessions[i]!, lastSeq: Math.max(sessions[i]!.lastSeq, ev.seq), updatedAt: Math.max(sessions[i]!.updatedAt, ev.at) };
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return { sessions };
  }

  /** Highest seq applied to the transcript (queued events are not rendered yet). */
  private appliedCursor(): number {
    const streamCursor = this.slot.stream?.cursor ?? 0;
    const firstQueued = this.queue[0]?.seq;
    return firstQueued === undefined ? streamCursor : Math.min(streamCursor, firstQueued - 1);
  }

  /** Once a run ends, re-project history to settle live-render drift (unless newer output was rendered since). */
  private async refreshAfterRun(id: string): Promise<void> {
    const epoch = this.epoch;
    try {
      await settleHistory(id, {
        getSession: (sid) => this.deps.api.getSession(sid),
        messages: (sid) => this.deps.api.messages(sid),
        cursor: () => this.appliedCursor(),
        isCurrent: () => epoch === this.epoch && this.value.currentId === id,
        runActive: () => this.runActive(),
        apply: (messages, session, run) => {
          let transcript = fromHistory(messages);
          if (run) transcript = addRunNote(transcript, run.id, run.status, run.stopReason, run.detail);
          this.queue = this.queue.filter((e) => e.seq > session.lastSeq);
          this.set({ transcript });
          this.upsertSession(session);
        },
      });
    } catch {
      // the live view stays; the next open settles it
    }
  }

  // ---------- Sending ----------

  async send(): Promise<void> {
    if (this.value.inflight > 0 || this.runActive()) return;
    // An unacknowledged earlier send is retried first, with its original clientRequestId.
    const unsent = this.value.currentId ? loadPending(this.deps.store, this.value.currentId) : null;
    if (unsent) return this.dispatchPending(unsent);
    const first = this.draft.check();
    if (!first.ok) {
      if (first.message) this.toast(first.message);
      return;
    }
    this.set({ inflight: this.value.inflight + 1 });
    let sent: { pending: PendingSend; outcome: SendOutcome } | null = null;
    try {
      let sessionId: string;
      try {
        sessionId = await this.ensureSession();
      } catch (err) {
        this.toast(`Could not create a chat: ${plainError(err)}`);
        return;
      }
      if (sessionId !== this.value.currentId) {
        this.toast("Message not sent: you switched chats.");
        return;
      }
      const check = this.draft.check(); // re-read: the draft may have changed meanwhile
      if (!check.ok) {
        if (check.message) this.toast(check.message);
        return;
      }
      const previews: Record<string, string> = { ...this.value.localPreviews };
      for (const a of check.attachments) {
        const uri = this.draft.localUriFor(a.id);
        if (uri) previews[a.id] = uri;
      }
      this.set({ localPreviews: previews });
      const pending: PendingSend = {
        sessionId,
        payload: {
          clientRequestId: this.deps.uuid(),
          text: check.text,
          ...(check.attachments.length ? { attachmentIds: check.attachments.map((a) => a.id) } : {}),
        },
      };
      // Persisted before the request; cleared now; text AND attachments come back on any rejection.
      sent = { pending, outcome: await sendDraft(this.draft, pending, this.sendDeps, () => this.value.currentId === sessionId) };
      this.report(sent.pending, sent.outcome);
    } finally {
      this.set({ inflight: this.value.inflight - 1 });
    }
    if (sent?.outcome.kind === "saved") void this.settlePending(sent.pending.sessionId);
  }

  /** Resends a stored, unacknowledged request (same clientRequestId → the server deduplicates). */
  async dispatchPending(pending: PendingSend): Promise<void> {
    this.set({ inflight: this.value.inflight + 1 });
    let outcome: SendOutcome | null = null;
    try {
      outcome = await deliver(this.sendDeps, pending);
      this.report(pending, outcome);
    } finally {
      this.set({ inflight: this.value.inflight - 1 });
    }
    if (outcome?.kind === "saved") void this.settlePending(pending.sessionId);
  }

  /**
   * After a send ended "saved": if the gateway did accept it (only its 202s were
   * lost), the session's latest run carries its clientRequestId. Then nothing is
   * pending any more and no unsent bubble should sit next to the delivered message.
   */
  private async settlePending(sessionId: string): Promise<void> {
    try {
      const { run } = await this.deps.api.getSession(sessionId);
      if (this.value.inflight > 0) return; // a resend is deciding right now
      this.dropPendingIfAccepted(sessionId, run);
      this.syncPending();
    } catch {
      // still unreachable: Retry, the next open or coming back to the app resends it
    }
  }

  private report(pending: PendingSend, outcome: SendOutcome): void {
    this.syncPending();
    switch (outcome.kind) {
      case "accepted": {
        const run = outcome.response.run;
        // Events may already have advanced this run; only adopt it if it is new to us.
        if (pending.sessionId === this.value.currentId && this.value.run?.id !== run.id) this.set({ run: toRunView(run) });
        break;
      }
      case "saved":
        this.toast("Message not sent (no connection). It is kept in this chat: tap Retry, or it goes out by itself when you come back to the app or reopen the chat.");
        break;
      case "rejected": {
        const why = plainError(outcome.error).replace(/[.\s]+$/, "");
        this.toast(`Message rejected: ${why}.${outcome.restored ? " Your text and attachments are back in the composer." : ""}`);
        break;
      }
    }
  }

  async stop(): Promise<void> {
    const run = this.value.run;
    if (!run) return;
    try {
      const res = await this.deps.api.cancelRun(run.id);
      if (this.value.run?.id === res.run.id && !isTerminal(this.value.run.status)) this.set({ run: toRunView(res.run) });
    } catch (err) {
      this.toast(`Stop failed: ${plainError(err)}`);
    }
  }

  // ---------- App lifecycle ----------

  /**
   * App back in the foreground (AppState "active"): re-check the network path,
   * then close and reopen the event stream from the saved cursor (reloading
   * history if the cursor expired), and resend an unacknowledged message.
   * Backgrounding never cancels anything on the server.
   */
  async resume(): Promise<void> {
    await this.deps.connection.revalidate();
    const id = this.value.currentId;
    if (!id) {
      await this.refreshSessions();
      return;
    }
    if (this.slot.resume(id) === "none") {
      await this.selectSession(id);
      return;
    }
    const pending = this.syncPending();
    if (pending && this.value.inflight === 0) void this.dispatchPending(pending);
  }

  /** Signed out or token rejected: drop everything on screen. */
  teardown(): void {
    this.accountEpoch++;
    this.resetView();
    this.set({ currentId: null, sessions: [], models: [], defaultModel: undefined, title: "", model: null });
  }
}
