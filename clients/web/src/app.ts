import { isTerminal, type AppEvent, type ModelInfo, type ModelRef, type Run, type Session } from "@ia/shared";
import { Api, ApiHttpError, TOKEN_KEY } from "./api.ts";
import { BlobCache } from "./blobs.ts";
import { Startup } from "./boot.ts";
import { Composer } from "./composer.ts";
import { byId } from "./dom.ts";
import { uuidV4 } from "./ids.ts";
import { createEnsureSession, settleHistory, StreamSlot } from "./live.ts";
import { modelKey, renderBadge, renderModelPicker, renderSessionList, Transcript, type RunBadgeView } from "./render.ts";
import { clearPending, deliver, loadPending, sendDraft, type PendingSend, type SendDeps, type SendOutcome } from "./send.ts";
import { abortableSleep, EventStream, type StreamState } from "./stream.ts";

// ---------- State ----------

interface RunView extends RunBadgeView {
  id: string;
}

const toRunView = (r: Run): RunView => ({ id: r.id, status: r.status, stopReason: r.stopReason, detail: r.detail });

const state = {
  sessions: [] as Session[],
  models: [] as ModelInfo[],
  currentId: null as string | null,
  run: null as RunView | null,
  /** Bumped on every session switch so stale async results are dropped. */
  epoch: 0,
  /** Sends awaiting the gateway's answer (blocks double submits). */
  inflight: 0,
};

// ---------- Elements ----------

const ui = {
  login: byId("login"),
  loginForm: byId<HTMLFormElement>("login-form"),
  loginToken: byId<HTMLInputElement>("login-token"),
  loginError: byId("login-error"),
  offline: byId("offline"),
  offlineMessage: byId("offline-message"),
  offlineRetryIn: byId("offline-retry-in"),
  offlineRetry: byId<HTMLButtonElement>("offline-retry"),
  offlineSignOut: byId<HTMLButtonElement>("offline-sign-out"),
  app: byId("app"),
  sessionList: byId("session-list"),
  newChat: byId("new-chat"),
  signOut: byId("sign-out"),
  menu: byId("menu"),
  scrim: byId("scrim"),
  chat: byId("chat"),
  title: byId("chat-title"),
  badge: byId("run-badge"),
  conn: byId("conn"),
  model: byId<HTMLSelectElement>("model"),
  defaultModel: byId<HTMLSelectElement>("default-model"),
  messages: byId("messages"),
  toast: byId("toast"),
  composerForm: byId<HTMLFormElement>("composer"),
  stop: byId<HTMLButtonElement>("stop"),
  send: byId<HTMLButtonElement>("send"),
};

const api = new Api({
  getToken: () => localStorage.getItem(TOKEN_KEY),
  // A 401 anywhere is the only automatic path back to the token prompt.
  onUnauthorized: () => startup.signOut("Token rejected — sign in again."),
});

const startup = new Startup({
  store: localStorage,
  load: loadApp,
  showApp,
  showSignIn: showLogin,
  showOffline,
  schedule: (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  random: Math.random,
});

const blobs = new BlobCache((path) => api.blob(path));
const transcript = new Transcript(ui.messages, blobs, (m) => toast(m));
const slot = new StreamSlot(makeStream);

const ensureSession = createEnsureSession({
  currentId: () => state.currentId,
  epoch: () => state.epoch,
  create: () => createSession(newChatOverride),
  adopt: (id) => {
    state.currentId = id;
    transcript.sessionId = id;
    history.replaceState(null, "", `#${id}`);
    ui.title.textContent = "Untitled";
    renderSidebar();
    startStream(id, 0); // the slot stops any previous stream first
  },
});

const composer = new Composer(
  {
    textarea: byId<HTMLTextAreaElement>("input"),
    chips: byId("chips"),
    fileInput: byId<HTMLInputElement>("file-input"),
    attachButton: byId("attach"),
    dropZone: ui.chat,
  },
  {
    ensureSession,
    upload: (sid, file, onProgress) => api.upload(sid, file, onProgress),
    trackUrl: (url) => blobs.track(url),
    onSubmit: () => void submit(),
    notify: toast,
  },
);
composer.setOnChange(updateControls);

const sendDeps: SendDeps = {
  submit: (sid, req) => api.submit(sid, req),
  isRetryable: (err) => err instanceof ApiHttpError && (err.isNetwork || err.status >= 500),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  store: sessionStorage,
};

// ---------- Helpers ----------

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, ms = 5000): void {
  ui.toast.textContent = message;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.hidden = true), ms);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const current = (): Session | undefined => state.sessions.find((s) => s.id === state.currentId);
const runActive = (): boolean => state.run !== null && !isTerminal(state.run.status);

function updateControls(): void {
  const active = runActive();
  ui.stop.hidden = !active;
  ui.send.disabled = active || composer.uploading || state.inflight > 0;
  renderBadge(ui.badge, state.run);
}

function setRun(run: RunView | null): void {
  state.run = run;
  updateControls();
}

function renderSidebar(): void {
  renderSessionList(ui.sessionList, state.sessions, state.currentId, {
    select: (id) => void selectSession(id),
    rename: (id, title) => void renameSession(id, title),
    archive: (id) => void archiveSession(id),
    erase: (id) => void archiveSession(id, true),
  });
}

let newChatOverride: ModelRef | undefined;

function selectedModel(): ModelRef | undefined {
  const m = state.models.find((x) => modelKey(x) === ui.model.value);
  return m ? { providerID: m.providerID, modelID: m.modelID } : undefined;
}

function setConn(s: StreamState): void {
  ui.conn.className = `conn conn-${s}`;
  ui.conn.title = `Event stream: ${s}`;
}

function upsertSession(s: Session): void {
  const i = state.sessions.findIndex((x) => x.id === s.id);
  if (i >= 0) state.sessions[i] = s;
  else state.sessions.unshift(s);
  state.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  renderSidebar();
}

// ---------- Screens (driven by Startup) ----------

function leaveApp(): void {
  resetView();
  state.currentId = null;
  transcript.sessionId = null;
}

/** Token prompt. Startup.signOut() has already cleared the token when this is a sign-out or 401. */
function showLogin(message?: string): void {
  leaveApp();
  ui.app.hidden = true;
  ui.offline.hidden = true;
  ui.login.hidden = false;
  ui.loginError.hidden = !message;
  ui.loginError.textContent = message ?? "";
  ui.loginToken.value = "";
  ui.loginToken.focus();
}

/** Gateway unreachable at startup: the token is kept and Startup retries with backoff. */
function showOffline(message: string, retryInMs: number): void {
  leaveApp();
  ui.app.hidden = true;
  ui.login.hidden = true;
  ui.offline.hidden = false;
  ui.offlineMessage.textContent = message;
  ui.offlineRetryIn.textContent = `Retrying automatically in ${Math.max(1, Math.round(retryInMs / 1000))} s.`;
}

function showApp(): void {
  ui.login.hidden = true;
  ui.offline.hidden = true;
  ui.app.hidden = false;
}

let accountMode = false;
let emailRecovery = true;
let resetting = false;
const accountName = byId<HTMLInputElement>("account-name");
const accountCode = byId<HTMLInputElement>("account-code");
function drawAccountForm() {
  accountName.hidden = byId("account-name-label").hidden = !accountMode;
  accountCode.hidden = byId("account-code-label").hidden = !resetting;
  byId("account-email").hidden = !resetting || !emailRecovery;
  byId("account-reset").hidden = !accountMode;
  byId("account-reset").textContent = resetting ? "Back to sign in" : emailRecovery ? "Set or reset password" : "Set first password";
  byId("login-secret-label").textContent = resetting ? "New password (15 or more characters)" : accountMode ? "Password" : "Device token";
  ui.loginToken.autocomplete = resetting ? "new-password" : "current-password";
  byId("login-submit").textContent = resetting ? "Save password" : "Sign in";
  ui.loginToken.value = accountCode.value = "";
}
async function accountRequest(action:string, body:object, token?:string) {
  if(location.protocol !== "https:") throw Error("Account sign-in requires HTTPS.");
  const r = await fetch("/v1/account/"+action, {method:"POST", headers:{"Content-Type":"application/json", ...(token ? {Authorization:"Bearer "+token} : {})}, body:JSON.stringify(body), redirect:"error", keepalive:action==="logout"});
  const data = await r.json();
  if(!r.ok) throw Error(data.error?.message || "Account request failed.");
  return data;
}
function loginNotice(text:string){ui.loginError.hidden=false;ui.loginError.textContent=text;}
byId("account-reset").addEventListener("click",()=>{resetting=!resetting;drawAccountForm();ui.loginError.hidden=true;});
byId("account-email").addEventListener("click",()=>void accountRequest("request-code",{username:accountName.value})
  .then(()=>loginNotice("Check your recovery email for a 15-minute code.")).catch(e=>loginNotice(errorText(e))));
ui.loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if(accountMode){
    try{
      const body={username:accountName.value,password:ui.loginToken.value};
      if(resetting){
        await accountRequest("password",{...body,code:accountCode.value});
        resetting=false;drawAccountForm();loginNotice("Password saved. Sign in.");
      }else{
        const result=await accountRequest("login",body);
        ui.loginToken.value="";
        await startup.signIn(result.token);
      }
    }catch(err){loginNotice(errorText(err));}
    return;
  }
  const token = ui.loginToken.value.trim();
  if (token) void startup.signIn(token);
});

function signOut() {
  const token=localStorage.getItem(TOKEN_KEY);
  if(accountMode && token) void accountRequest("logout",{},token).catch(()=>{});
  startup.signOut();
  if(accountMode)location.replace(location.pathname);
}
window.addEventListener("storage",event=>{
  if(accountMode && (event.key===TOKEN_KEY || event.key===null))location.replace(location.pathname);
});
ui.signOut.addEventListener("click", signOut);
ui.offlineSignOut.addEventListener("click", signOut);
ui.offlineRetry.addEventListener("click", () => startup.retryNow());

// ---------- Sessions ----------

async function loadApp(): Promise<void> {
  const token=localStorage.getItem(TOKEN_KEY);
  const [{ sessions }, { models, defaultModel }] = await Promise.all([api.listSessions(), api.models()]);
  if(token!==localStorage.getItem(TOKEN_KEY))return;
  state.sessions = sessions;
  state.models = models;
  showApp();
  renderModelPicker(ui.model, models, defaultModel ?? null);
  renderModelPicker(ui.defaultModel, models, defaultModel ?? null);
  ui.defaultModel.disabled = defaultModel === undefined;
  ui.defaultModel.dataset.saved = ui.defaultModel.value;
  renderSidebar();
  const fromHash = location.hash.slice(1);
  const target = sessions.find((s) => s.id === fromHash)?.id ?? sessions[0]?.id ?? null;
  if (target) await selectSession(target);
  else showNoSession();
}

function showNoSession(): void {
  resetView();
  state.currentId = null;
  transcript.sessionId = null;
  newChatOverride = undefined;
  ui.title.textContent = "New chat";
  ui.model.value = ui.defaultModel.value;
  transcript.showEmpty("Type a message, paste an image, or drop files to start.");
  renderSidebar();
}

function resetView(): void {
  state.epoch++;
  stopStream();
  blobs.revokeAll();
  transcript.clear();
  composer.reset();
  setRun(null);
}

function stopStream(): void {
  slot.close();
}

async function selectSession(id: string): Promise<void> {
  document.body.classList.remove("sidebar-open");
  if (id === state.currentId && slot.follows(id)) return;
  resetView();
  const epoch = state.epoch;
  state.currentId = id;
  transcript.sessionId = id;
  if (location.hash !== `#${id}`) history.replaceState(null, "", `#${id}`);
  renderSidebar();
  try {
    const cursor = await loadHistory(id, epoch);
    if (epoch !== state.epoch) return;
    startStream(id, cursor);
    const pending = loadPending(sessionStorage, id);
    if (pending) void dispatchPending(pending);
  } catch (err) {
    if (epoch === state.epoch) toast(`Could not open chat: ${errorText(err)}`);
  }
}

/** Loads session + history; returns the event cursor to stream from. */
async function loadHistory(id: string, epoch: number): Promise<number> {
  // Session first: its lastSeq is ≤ what the history snapshot reflects, so
  // nothing is missed (a terminal run.status reloads history to drop overlap).
  const { session, run } = await api.getSession(id);
  const { messages } = await api.messages(id);
  if (epoch !== state.epoch) return session.lastSeq;
  upsertSession(session);
  ui.title.textContent = session.title || "Untitled";
  if (state.models.length) renderModelPicker(ui.model, state.models, session.model);
  setRun(run ? toRunView(run) : null);
  if (messages.length) transcript.load(messages);
  else transcript.showEmpty("No messages yet.");
  // Run notes are not in the projected history: re-add the latest run's explanation.
  if (run) transcript.showRunNote(run.id, run.status, run.stopReason, run.detail);
  return session.lastSeq;
}

function makeStream(id: string, cursor: number): EventStream {
  const epoch = state.epoch;
  return new EventStream(
    id,
    cursor,
    {
      open: (sid, after, signal) => api.openEvents(sid, after, signal),
      catchUp: (sid, after) => api.eventsPage(sid, after),
      sleep: abortableSleep,
      random: Math.random,
      isFatal: (err) => err instanceof ApiHttpError && (err.status === 401 || err.status === 403 || err.status === 404),
    },
    {
      onEvent: (ev) => {
        if (epoch === state.epoch) onEvent(ev);
      },
      onExpired: () => loadHistory(id, epoch),
      onState: (s) => {
        if (epoch === state.epoch) setConn(s);
      },
      onFatal: (err) => {
        if (epoch === state.epoch) toast(`Live updates stopped: ${errorText(err)}. They resume when you return to this tab.`);
      },
    },
  );
}

function startStream(id: string, cursor: number): void {
  slot.open(id, cursor);
}

function onEvent(ev: AppEvent): void {
  transcript.apply(ev);
  if (ev.type !== "run.status") return;
  setRun({ id: ev.runId, status: ev.status, stopReason: ev.stopReason ?? null, detail: ev.detail ?? null });
  if (isTerminal(ev.status)) void refreshAfterRun(ev.sessionId);
}

/**
 * The server owns truth: once a run ends, re-project history to settle any
 * live-render drift — unless newer live output (e.g. the next run) has been
 * rendered since, which the snapshot would wipe (see settleHistory).
 */
async function refreshAfterRun(id: string): Promise<void> {
  const epoch = state.epoch;
  try {
    await settleHistory(id, {
      getSession: (sid) => api.getSession(sid),
      messages: (sid) => api.messages(sid),
      cursor: () => slot.stream?.cursor ?? 0,
      isCurrent: () => epoch === state.epoch && state.currentId === id,
      runActive,
      apply: (messages, session, run) => {
        transcript.load(messages);
        if (run) transcript.showRunNote(run.id, run.status, run.stopReason, run.detail);
        upsertSession(session);
        ui.title.textContent = session.title || "Untitled";
      },
    });
  } catch {
    // live view stays; next reload will settle it
  }
}

async function createSession(model?: ModelRef): Promise<string> {
  const { session } = await api.createSession(model ? { model } : {});
  upsertSession(session);
  return session.id;
}

async function renameSession(id: string, title: string): Promise<void> {
  try {
    const { session } = await api.updateSession(id, { title });
    upsertSession(session);
    if (id === state.currentId) ui.title.textContent = session.title;
  } catch (err) {
    toast(`Rename failed: ${errorText(err)}`);
  }
}

async function archiveSession(id: string, permanent = false): Promise<void> {
  try {
    if (permanent) {
      await api.deleteSession(id);
      clearPending(sessionStorage, id);
    }
    else await api.archiveSession(id);
    state.sessions = state.sessions.filter((s) => s.id !== id);
    if (id === state.currentId) {
      const next = state.sessions[0]?.id;
      if (next) await selectSession(next);
      else showNoSession();
    } else renderSidebar();
  } catch (err) {
    toast(`${permanent ? "Delete" : "Archive"} failed: ${errorText(err)}`);
  }
}

ui.newChat.addEventListener("click", async () => {
  try {
    await selectSession(await createSession());
    composer.focus();
  } catch (err) {
    toast(`Could not create chat: ${errorText(err)}`);
  }
});

ui.defaultModel.addEventListener("change", async () => {
  const model = state.models.find(m => modelKey(m) === ui.defaultModel.value);
  if (!model) return;
  ui.defaultModel.disabled = true;
  try {
    await api.setDefaultModel({ providerID: model.providerID, modelID: model.modelID });
    ui.defaultModel.dataset.saved = modelKey(model);
    if (!state.currentId) {
      newChatOverride = undefined;
      ui.model.value = modelKey(model);
    }
  } catch (err) {
    ui.defaultModel.value = ui.defaultModel.dataset.saved ?? "";
    toast(`Could not save default: ${errorText(err)}`);
  } finally {
    ui.defaultModel.disabled = false;
  }
});
ui.model.addEventListener("change", async () => {
  const model = selectedModel();
  const s = current();
  if (!model) return;
  if (!s) { newChatOverride = model; return; }
  try {
    upsertSession((await api.updateSession(s.id, { model })).session);
  } catch (err) {
    renderModelPicker(ui.model, state.models, s.model);
    toast(`Model change failed: ${errorText(err)}`);
  }
});

// ---------- Sending ----------

async function submit(): Promise<void> {
  if (state.inflight > 0 || runActive()) return;
  // An unacknowledged earlier send is retried first, with its original clientRequestId.
  const unsent = state.currentId ? loadPending(sessionStorage, state.currentId) : null;
  if (unsent) return dispatchPending(unsent);
  const first = composer.check();
  if (!first.ok) {
    if (first.message) toast(first.message, 8000);
    return;
  }
  state.inflight++;
  updateControls();
  try {
    let sessionId: string;
    try {
      sessionId = await ensureSession();
    } catch (err) {
      toast(`Could not create chat: ${errorText(err)}`);
      return;
    }
    if (sessionId !== state.currentId) {
      toast("Message not sent: you switched chats.");
      return;
    }
    const check = composer.check(); // re-read: the draft may have changed while the chat was created
    if (!check.ok) {
      if (check.message) toast(check.message, 8000);
      return;
    }
    for (const a of check.attachments) {
      const preview = composer.previewFor(a.id);
      if (preview) transcript.previews.set(a.id, preview);
    }
    const pending: PendingSend = {
      sessionId,
      payload: {
        clientRequestId: uuidV4(),
        text: check.text,
        ...(check.attachments.length ? { attachmentIds: check.attachments.map((a) => a.id) } : {}),
      },
    };
    // Cleared now; text AND attachments come back on any rejection (400/409/413/415…).
    report(pending, await sendDraft(composer, pending, sendDeps, () => state.currentId === sessionId));
  } finally {
    state.inflight--;
    updateControls();
  }
}

/** Resends a stored, unacknowledged request (same clientRequestId). */
async function dispatchPending(pending: PendingSend): Promise<void> {
  state.inflight++;
  updateControls();
  try {
    report(pending, await deliver(sendDeps, pending));
  } finally {
    state.inflight--;
    updateControls();
  }
}

function report(pending: PendingSend, outcome: SendOutcome): void {
  switch (outcome.kind) {
    case "accepted": {
      const run = outcome.response.run;
      // Events may already have advanced this run; only adopt it if it is new to us.
      if (pending.sessionId === state.currentId && state.run?.id !== run.id) setRun(toRunView(run));
      break;
    }
    case "saved":
      toast("Message not sent (network). It is saved: press Send or reload to retry.", 8000);
      break;
    case "rejected": {
      const why = errorText(outcome.error).replace(/[.\s]+$/, "");
      toast(`Message rejected: ${why}.${outcome.restored ? " Your text and attachments are back in the composer." : ""}`, 8000);
      break;
    }
  }
}

ui.composerForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void submit();
});

ui.stop.addEventListener("click", async () => {
  const run = state.run;
  if (!run) return;
  ui.stop.disabled = true;
  try {
    const res = await api.cancelRun(run.id);
    if (state.run?.id === res.run.id) setRun(toRunView(res.run));
  } catch (err) {
    toast(`Stop failed: ${errorText(err)}`);
  } finally {
    ui.stop.disabled = false;
  }
});

// Phones have no hover tooltips: tapping the badge shows the explanation.
ui.badge.addEventListener("click", () => {
  if (ui.badge.title) toast(ui.badge.title, 8000);
});

// ---------- Page lifecycle ----------

ui.menu.addEventListener("click", () => document.body.classList.toggle("sidebar-open"));
ui.scrim.addEventListener("click", () => document.body.classList.remove("sidebar-open"));

/** Tab visible again / back online: reconnect now (or restart a stopped stream, or retry startup). */
function resumeLive(): void {
  if (startup.phase === "offline") return startup.retryNow();
  if (startup.phase !== "ready" || !state.currentId) return;
  if (slot.resume(state.currentId) === "none") void selectSession(state.currentId);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") resumeLive();
});
window.addEventListener("online", resumeLive);
window.addEventListener("hashchange", () => {
  const id = location.hash.slice(1);
  if (id && id !== state.currentId && state.sessions.some((s) => s.id === id)) void selectSession(id);
});

void fetch("/v1/health",{cache:"no-store"}).then(r=>r.json()).then(health=>{
  accountMode=health.accounts===true;
  emailRecovery=health.emailRecovery!==false;
  drawAccountForm();
}).catch(()=>{}).finally(()=>startup.start());
