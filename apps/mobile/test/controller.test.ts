import { afterAll, describe, expect, test } from "bun:test";
import { Api, type FetchImpl } from "../src/lib/api";
import type { LocalFile } from "../src/lib/composer";
import { Connection } from "../src/lib/connection";
import { ChatController } from "../src/lib/controller";
import { MemoryStore, type KeyValueStore } from "../src/lib/kv";
import { loadPending } from "../src/lib/send";
import type { TMessage } from "../src/lib/transcript";
import { buildUploadForm } from "../src/lib/upload";
import { defaultScript, FakeGateway, PNG, TOKEN, type Step } from "./fakeGateway";

const gw = new FakeGateway();
afterAll(() => gw.stop());

async function waitFor(cond: () => boolean, ms = 3000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

function make(opts: { store?: KeyValueStore; fetchImpl?: FetchImpl } = {}) {
  const store = opts.store ?? new MemoryStore();
  const connection = new Connection({ endpoints: () => [gw.base], fetchImpl: (u, i) => fetch(u, i), store, sleep: async () => {}, now: () => Date.now(), timeoutMs: 500 });
  const api = new Api({ endpoints: connection, getToken: () => TOKEN, onUnauthorized: () => {}, fetchImpl: opts.fetchImpl ?? ((u, i) => fetch(u, i)) });
  let k = 0;
  const c = new ChatController({
    api,
    connection,
    store,
    uuid: () => crypto.randomUUID(),
    newKey: () => `k${++k}`,
    random: () => 0.5,
    sleep: (ms) => Bun.sleep(Math.min(ms, 20)),
    schedule: (fn) => setTimeout(fn, 0),
    upload: async (sid, file: LocalFile) => api.uploadForm(sid, buildUploadForm(PNG, file)),
    stallMs: 60_000,
  });
  return { c, api, connection, store };
}

const assistantText = (messages: TMessage[]): string =>
  messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.parts)
    .filter((p) => p.kind === "text")
    .map((p) => (p as { text: string }).text)
    .join("");

const userTexts = (messages: TMessage[]): string[] =>
  messages.filter((m) => m.role === "user").flatMap((m) => m.parts.filter((p) => p.kind === "text").map((p) => (p as { text: string }).text));

function gated(): { script: (runId: string) => Step[]; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const script = (runId: string): Step[] => {
    const steps = defaultScript(runId);
    return [steps[0]!, steps[1]!, { kind: "wait", promise: gate }, ...steps.slice(2)];
  };
  return { script, release };
}

describe("ChatController against the fake gateway", () => {
  test("load, new chat, send with an attachment, stream to completion, settle from history", async () => {
    gw.script = defaultScript;
    const { c, store } = make();
    await c.load();
    expect(c.state.models.map((m) => m.name)).toContain("Qwythos 9B (local, vision)");
    const id = await c.newChat();
    expect(id).not.toBeNull();
    await waitFor(() => c.state.stream === "live", 3000, "live stream");
    c.draft.addFiles([{ uri: "file:///cache/probe.png", name: "probe.png", mime: "image/png", size: PNG.length }]);
    c.draft.setText("describe this");
    await waitFor(() => c.draft.chips[0]?.state === "ready", 3000, "upload");
    expect(c.canSend()).toBe(true);
    const sending = c.send();
    expect(c.state.inflight).toBe(1);
    await sending;
    expect(loadPending(store, id!)).toBeNull();
    expect(c.draft.text).toBe("");
    await waitFor(() => c.state.run?.status === "completed", 3000, "completed");
    c.flush();
    expect(c.phase()).toMatchObject({ phase: "completed", active: false });
    await waitFor(() => assistantText(c.state.transcript.messages) === "Hello, world!", 3000, "settled text");
    const kinds = c.state.transcript.messages.flatMap((m) => m.parts.map((p) => p.kind));
    expect(kinds).toContain("attachment");
    expect(kinds).toContain("tool");
    expect(kinds).toContain("artifact");
    expect(userTexts(c.state.transcript.messages)).toEqual(["describe this"]);
    const att = c.state.transcript.messages[0]!.parts.find((p) => p.kind === "attachment");
    expect(att && c.state.localPreviews[(att as { attachment: { id: string } }).attachment.id]).toBe("file:///cache/probe.png");
    c.closeChat();
  });

  test("a dropped stream mid-reply resumes from the cursor: no lost or duplicated text", async () => {
    const g = gated();
    gw.script = g.script;
    const { c } = make();
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    c.draft.setText("go");
    await c.send();
    await waitFor(() => (c.flush(), assistantText(c.state.transcript.messages) === "Hello"), 3000, "first delta");
    expect(c.phase().phase).toBe("receiving");
    const opensBefore = gw.requests.filter((r) => r.path.endsWith("/events")).length;
    expect(gw.dropStreams()).toBeGreaterThan(0); // e.g. Wi-Fi → cellular
    g.release();
    await waitFor(() => c.state.run?.status === "completed", 5000, "completed after reconnect");
    c.flush();
    await waitFor(() => assistantText(c.state.transcript.messages) === "Hello, world!", 3000, "full text once");
    const reopen = gw.requests.filter((r) => r.path.endsWith("/events")).slice(opensBefore);
    expect(reopen.length).toBeGreaterThanOrEqual(1);
    expect(Number(reopen[0]!.lastEventId)).toBeGreaterThan(0);
    expect(gw.sessions.get(id)!.events.filter((e) => e.type === "text.delta").length).toBe(3);
    c.closeChat();
  });

  test("resume() (AppState active) closes and reopens the stream from the saved cursor", async () => {
    gw.script = defaultScript;
    const { c } = make();
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    c.draft.setText("hi");
    await c.send();
    await waitFor(() => c.state.run?.status === "completed");
    await waitFor(() => assistantText(c.state.transcript.messages) === "Hello, world!");
    const lastSeq = gw.sessions.get(id)!.session.lastSeq;
    const opensBefore = gw.requests.filter((r) => r.path.endsWith("/events")).length;
    await c.resume();
    await waitFor(() => gw.requests.filter((r) => r.path.endsWith("/events")).length > opensBefore, 3000, "reopen");
    const reopen = gw.requests.filter((r) => r.path.endsWith("/events")).at(-1)!;
    expect(Number(reopen.lastEventId)).toBe(lastSeq);
    await waitFor(() => c.state.stream === "live");
    expect(assistantText(c.state.transcript.messages)).toBe("Hello, world!");
    expect(gw.openStreams()).toBe(1); // the old connection was closed, not leaked
    c.closeChat();
  });

  test("a submit whose answer is lost is retried with the same clientRequestId: one run, one user message", async () => {
    gw.script = defaultScript;
    let dropped = 0;
    const lossy: FetchImpl = async (url, init) => {
      const res = await fetch(url, init);
      if (init.method === "POST" && url.endsWith("/messages") && dropped === 0) {
        dropped++;
        throw new Error("The network connection was lost."); // server accepted it; the 202 never arrived
      }
      return res;
    };
    const { c } = make({ fetchImpl: lossy });
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    const runsBefore = gw.runs.size;
    c.draft.setText("only once");
    await c.send();
    await waitFor(() => c.state.run?.status === "completed");
    await waitFor(() => assistantText(c.state.transcript.messages) === "Hello, world!");
    expect(dropped).toBe(1);
    expect(gw.runs.size - runsBefore).toBe(1);
    const posts = gw.requests.filter((r) => r.method === "POST" && r.path === `/v1/sessions/${id}/messages`);
    expect(posts.length).toBe(2);
    expect(userTexts(c.state.transcript.messages)).toEqual(["only once"]);
    c.closeChat();
  });

  test("Stop cancels the run and the stop-reason sentence is shown", async () => {
    gw.script = gated().script; // never released: the run would hang without Stop
    const { c } = make();
    await c.load();
    await c.newChat();
    await waitFor(() => c.state.stream === "live");
    c.draft.setText("long task");
    await c.send();
    await waitFor(() => (c.flush(), c.phase().phase === "receiving"), 3000, "receiving");
    expect(c.canSend()).toBe(false);
    await c.stop();
    await waitFor(() => c.state.run?.status === "interrupted", 3000, "interrupted");
    c.flush();
    expect(c.phase()).toMatchObject({ phase: "interrupted", sentence: "Interrupted: You stopped this reply.", active: false });
    await waitFor(() => c.state.transcript.messages.some((m) => m.parts.some((p) => p.kind === "note")), 3000, "note");
    c.closeChat();
  });

  test("an unsent message survives an app restart and goes out once when the chat reopens", async () => {
    gw.script = defaultScript;
    const store = new MemoryStore(); // stands in for the JSON file on the phone
    const offline: FetchImpl = async (url, init) => {
      if (init.method === "POST" && url.endsWith("/messages")) throw new Error("The Internet connection appears to be offline.");
      return fetch(url, init);
    };
    const first = make({ store, fetchImpl: offline });
    await first.c.load();
    const id = (await first.c.newChat())!;
    await waitFor(() => first.c.state.stream === "live");
    first.c.draft.setText("send me later");
    await first.c.send();
    expect(first.c.state.toast?.text).toContain("tap Retry");
    const pending = loadPending(store, id);
    expect(pending?.payload.text).toBe("send me later");
    first.c.closeChat(); // app killed

    const second = make({ store });
    await second.c.load();
    await second.c.selectSession(id);
    await waitFor(() => second.c.state.run?.status === "completed", 3000, "resent run");
    expect(loadPending(store, id)).toBeNull();
    const runs = [...gw.runs.values()].filter((r) => r.sessionId === id);
    expect(runs.length).toBe(1);
    expect(runs[0]!.clientRequestId).toBe(pending!.payload.clientRequestId);
    second.c.closeChat();
  });

  test("rename and archive update the list; the model picker patches the session", async () => {
    gw.script = defaultScript;
    const { c } = make();
    await c.load();
    const id = (await c.newChat())!;
    await c.rename(id, "  Groceries  ");
    expect(c.state.sessions.find((s) => s.id === id)?.title).toBe("Groceries");
    expect(c.state.title).toBe("Groceries");
    await c.setModel({ providerID: "ollama", modelID: "qwythos-9b" });
    expect(gw.sessions.get(id)!.session.model.modelID).toBe("qwythos-9b");
    expect(c.state.model?.modelID).toBe("qwythos-9b");
    await c.archive(id);
    expect(c.state.sessions.some((s) => s.id === id)).toBe(false);
    expect(c.state.currentId).toBeNull();
    await c.refreshSessions();
    expect(c.state.sessions.some((s) => s.id === id)).toBe(false);
  });

  test("confirmed permanent deletion closes the open chat and removes it after refresh", async () => {
    const { c } = make();
    await c.load();
    const id = (await c.newChat())!;
    await c.archive(id, true);
    expect(gw.sessions.has(id)).toBe(false);
    expect(c.state.currentId).toBeNull();
    await c.refreshSessions();
    expect(c.state.sessions.some(s => s.id === id)).toBe(false);
  });
});
