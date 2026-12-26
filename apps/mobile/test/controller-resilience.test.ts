// Controller behaviour the streaming and resend requirements depend on:
// opening a chat while a reply is running, unsent messages, resume() and 5xx retries.
import { afterAll, describe, expect, test } from "bun:test";
import type { Run } from "@ia/shared";
import type { Server } from "bun";
import { Api, type FetchImpl, type HttpResponse } from "../src/lib/api";
import type { LocalFile } from "../src/lib/composer";
import { Connection } from "../src/lib/connection";
import { ChatController } from "../src/lib/controller";
import { MemoryStore, type KeyValueStore } from "../src/lib/kv";
import { loadPending, savePending } from "../src/lib/send";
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

const bunFetch: FetchImpl = (u, i) => fetch(u, i) as Promise<HttpResponse>;

function make(opts: { store?: KeyValueStore; fetchImpl?: FetchImpl; endpoints?: string[] } = {}) {
  const store = opts.store ?? new MemoryStore();
  const connection = new Connection({ endpoints: () => opts.endpoints ?? [gw.base], fetchImpl: (u, i) => fetch(u, i), store, sleep: async () => {}, now: () => Date.now(), timeoutMs: 300 });
  const api = new Api({ endpoints: connection, getToken: () => TOKEN, onUnauthorized: () => {}, fetchImpl: opts.fetchImpl ?? bunFetch });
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

/** Text parts of assistant messages, one entry per part (a split reply shows up as two entries). */
const assistantParts = (ms: TMessage[]): string[] =>
  ms.filter((m) => m.role === "assistant").flatMap((m) => m.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])));
/** Each assistant message's text (history splits a reply into several parts around tool lines). */
const assistantTexts = (ms: TMessage[]): string[] =>
  ms.filter((m) => m.role === "assistant").flatMap((m) => {
    const t = m.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join("");
    return t ? [t] : [];
  });
const userTexts = (ms: TMessage[]): string[] => ms.filter((m) => m.role === "user").flatMap((m) => m.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])));

/** Default script with a pause after the first delta ("Hello"); `release` lets it finish. */
function gated(): { script: (runId: string) => Step[]; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return {
    script: (runId) => {
      const s = defaultScript(runId);
      return [s[0]!, s[1]!, { kind: "wait", promise: gate }, ...s.slice(2)];
    },
    release,
  };
}

/** Submits a message the way another device would (straight to the gateway). */
async function submitDirect(sessionId: string, text: string): Promise<Run> {
  const res = await fetch(`${gw.base}/v1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ clientRequestId: crypto.randomUUID(), text }),
  });
  return ((await res.json()) as { run: Run }).run;
}

const deltas = (sid: string): number => gw.sessions.get(sid)!.events.filter((e) => e.type === "text.delta").length;
const runDone = (runId: string): boolean => ["completed", "interrupted", "failed", "uncertain"].includes(gw.runs.get(runId)?.status ?? "");
const eventOpens = (sid: string, from: number) => gw.requests.slice(from).filter((r) => r.path === `/v1/sessions/${sid}/events`);

describe("opening a chat while a reply is streaming", () => {
  test("an event that lands between GET /sessions/:id and GET /messages is shown once, in one part", async () => {
    const g = gated();
    gw.script = g.script;
    const sess = gw.createSession("mid-run");
    const run = await submitDirect(sess.id, "go");
    await waitFor(() => deltas(sess.id) === 1, 3000, "first delta");
    // The phone opens the chat; " there" is emitted after its session read and before its history read.
    let injected = false;
    const racing: FetchImpl = async (u, i) => {
      if (!injected && u.endsWith(`/v1/sessions/${sess.id}/messages`) && (i.method ?? "GET") === "GET") {
        injected = true;
        gw.emit(sess.id, { type: "text.delta", runId: run.id, messageId: `m_${run.id}`, partId: "p1", delta: " there" });
      }
      return bunFetch(u, i);
    };
    const { c } = make({ fetchImpl: racing });
    await c.load();
    await c.selectSession(sess.id);
    expect(injected).toBe(true);
    await waitFor(() => (c.flush(), assistantParts(c.state.transcript.messages).join("") === "Hello there"), 3000, "replayed text");
    await Bun.sleep(30);
    c.flush();
    expect(assistantParts(c.state.transcript.messages)).toEqual(["Hello there"]);
    expect(userTexts(c.state.transcript.messages)).toEqual(["go"]);
    expect(c.phase().phase).toBe("receiving");
    g.release();
    await waitFor(() => c.state.run?.status === "completed", 3000, "completed");
    await waitFor(() => (c.flush(), assistantParts(c.state.transcript.messages).join("") === "Hello there, world!"), 3000, "full text");
    expect(userTexts(c.state.transcript.messages)).toEqual(["go"]);
    c.closeChat();
  });

  test("the run in flight is replayed from its message.user; earlier turns stay from history", async () => {
    gw.script = defaultScript;
    const sess = gw.createSession("two turns");
    const first = await submitDirect(sess.id, "first");
    await waitFor(() => runDone(first.id), 3000, "first run");
    const g = gated();
    gw.script = g.script;
    const second = await submitDirect(sess.id, "second");
    await waitFor(() => deltas(sess.id) === 4, 3000, "second run's first delta");
    const start = gw.sessions.get(sess.id)!.events.find((e) => e.type === "message.user" && e.runId === second.id)!.seq;
    const from = gw.requests.length;
    const { c } = make();
    await c.load();
    await c.selectSession(sess.id);
    await waitFor(() => (c.flush(), assistantTexts(c.state.transcript.messages).length === 2), 3000, "both replies");
    await Bun.sleep(30);
    c.flush();
    expect(Number(eventOpens(sess.id, from)[0]!.lastEventId)).toBe(start - 1);
    expect(userTexts(c.state.transcript.messages)).toEqual(["first", "second"]);
    expect(assistantTexts(c.state.transcript.messages)).toEqual(["Hello, world!", "Hello"]);
    expect(c.state.transcript.messages[0]!.history).toBe(true); // the finished turn came from the snapshot
    expect(assistantParts(c.state.transcript.messages).at(-1)).toBe("Hello"); // the live reply is one part
    g.release();
    await waitFor(() => c.state.run?.status === "completed", 3000, "completed");
    await waitFor(() => (c.flush(), assistantTexts(c.state.transcript.messages).join("|") === "Hello, world!|Hello, world!"), 3000, "settled");
    c.closeChat();
  });

  test("an idle chat streams from the session's lastSeq, not from the start", async () => {
    gw.script = defaultScript;
    const sess = gw.createSession("idle");
    const run = await submitDirect(sess.id, "hi");
    await waitFor(() => runDone(run.id), 3000, "run");
    const from = gw.requests.length;
    const { c } = make();
    await c.load();
    await c.selectSession(sess.id);
    await waitFor(() => c.state.stream === "live");
    expect(Number(eventOpens(sess.id, from)[0]!.lastEventId)).toBe(gw.sessions.get(sess.id)!.session.lastSeq);
    expect(assistantTexts(c.state.transcript.messages)).toEqual(["Hello, world!"]);
    c.closeChat();
  });

  test("a new turn that starts between the two GETs of an idle chat is not doubled", async () => {
    gw.script = defaultScript;
    const sess = gw.createSession("race on idle");
    const first = await submitDirect(sess.id, "first");
    await waitFor(() => runDone(first.id), 3000, "first run");
    const g = gated();
    gw.script = g.script;
    let injected = false;
    const racing: FetchImpl = async (u, i) => {
      if (!injected && u.endsWith(`/v1/sessions/${sess.id}/messages`) && (i.method ?? "GET") === "GET") {
        injected = true;
        await submitDirect(sess.id, "second"); // another device sends; its first delta lands before the snapshot
        await waitFor(() => deltas(sess.id) === 4, 3000, "second run's first delta");
      }
      return bunFetch(u, i);
    };
    const { c } = make({ fetchImpl: racing });
    await c.load();
    await c.selectSession(sess.id);
    await waitFor(() => c.state.stream === "live");
    await Bun.sleep(50);
    c.flush();
    expect(userTexts(c.state.transcript.messages)).toEqual(["first", "second"]);
    expect(assistantTexts(c.state.transcript.messages)).toEqual(["Hello, world!", "Hello"]);
    expect(assistantParts(c.state.transcript.messages).at(-1)).toBe("Hello");
    g.release();
    await waitFor(() => c.state.run?.status === "completed", 3000, "completed");
    c.closeChat();
  });
});

describe("unsent messages", () => {
  test("a send that fails on the network stays visible with Retry; Retry resends it with the same clientRequestId", async () => {
    gw.script = defaultScript;
    let down = true;
    const flaky: FetchImpl = async (u, i) => {
      if (down && i.method === "POST" && u.endsWith("/messages")) throw new TypeError("The Internet connection appears to be offline.");
      return bunFetch(u, i);
    };
    const { c, store } = make({ fetchImpl: flaky });
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    c.draft.setText("hello");
    await c.send();
    const saved = loadPending(store, id)!;
    expect(saved.payload.text).toBe("hello");
    expect(c.state.pending?.payload.clientRequestId).toBe(saved.payload.clientRequestId);
    expect(c.draft.text).toBe("");
    expect(c.sendAction()).toEqual({ label: "Retry", enabled: true }); // the composer's button, though the draft is empty
    expect(c.state.toast?.text).toContain("tap Retry");
    down = false;
    await c.send(); // the Retry button
    await waitFor(() => c.state.run?.status === "completed", 3000, "resent run");
    expect(c.state.pending).toBeNull();
    expect(loadPending(store, id)).toBeNull();
    expect(c.sendAction()).toEqual({ label: "Send", enabled: false });
    const runs = [...gw.runs.values()].filter((r) => r.sessionId === id);
    expect(runs.map((r) => r.clientRequestId)).toEqual([saved.payload.clientRequestId]);
    await waitFor(() => (c.flush(), userTexts(c.state.transcript.messages).length === 1));
    expect(userTexts(c.state.transcript.messages)).toEqual(["hello"]);
    c.closeChat();
  });

  test("Send with a stored unsent message resends that one first (same id) and keeps the new draft", async () => {
    gw.script = defaultScript;
    const { c, store } = make();
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    const stored = { sessionId: id, payload: { clientRequestId: crypto.randomUUID(), text: "from before" } };
    savePending(store, stored);
    c.draft.setText("new draft");
    await c.send();
    await waitFor(() => c.state.run?.status === "completed", 3000, "resent run");
    const runs = [...gw.runs.values()].filter((r) => r.sessionId === id);
    expect(runs.map((r) => r.clientRequestId)).toEqual([stored.payload.clientRequestId]);
    expect(c.draft.text).toBe("new draft");
    expect(loadPending(store, id)).toBeNull();
    await waitFor(() => (c.flush(), userTexts(c.state.transcript.messages).length === 1));
    expect(userTexts(c.state.transcript.messages)).toEqual(["from before"]);
    c.closeChat();
  });

  test("resume() resends a stored unsent message with its original clientRequestId", async () => {
    gw.script = defaultScript;
    const { c, store } = make();
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    const stored = { sessionId: id, payload: { clientRequestId: crypto.randomUUID(), text: "while away" } };
    savePending(store, stored);
    await c.resume(); // AppState "active"
    await waitFor(() => c.state.run?.status === "completed", 3000, "resent run");
    const runs = [...gw.runs.values()].filter((r) => r.sessionId === id);
    expect(runs.map((r) => r.clientRequestId)).toEqual([stored.payload.clientRequestId]);
    expect(loadPending(store, id)).toBeNull();
    c.closeChat();
  });

  test("when only the 202s were lost, the stored message is dropped (the run is visible) and never resent", async () => {
    gw.script = defaultScript;
    let lose = true;
    const posts: string[] = [];
    const lossy: FetchImpl = async (u, i) => {
      const res = await bunFetch(u, i);
      if (i.method === "POST" && u.endsWith("/messages")) {
        posts.push(u);
        if (lose) throw new Error("The network connection was lost."); // the gateway accepted it; the answer never arrived
      }
      return res;
    };
    const { c, store } = make({ fetchImpl: lossy });
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    c.draft.setText("only once");
    await c.send();
    expect(posts.length).toBe(3);
    await waitFor(() => c.state.pending === null, 3000, "pending dropped");
    expect(loadPending(store, id)).toBeNull();
    lose = false;
    c.closeChat();
    await c.selectSession(id);
    await waitFor(() => c.state.stream === "live");
    await Bun.sleep(30);
    expect(posts.length).toBe(3); // nothing was resent on reopen
    expect([...gw.runs.values()].filter((r) => r.sessionId === id).length).toBe(1);
    c.closeChat();
  });

  test("a pending message the gateway already accepted is not resent when the chat opens", async () => {
    gw.script = defaultScript;
    const store = new MemoryStore();
    const sess = gw.createSession("accepted");
    const run = await submitDirect(sess.id, "already there");
    await waitFor(() => runDone(run.id));
    savePending(store, { sessionId: sess.id, payload: { clientRequestId: run.clientRequestId, text: "already there" } });
    const from = gw.requests.length;
    const { c } = make({ store });
    await c.load();
    await c.selectSession(sess.id);
    await waitFor(() => c.state.stream === "live");
    await Bun.sleep(30);
    expect(gw.requests.slice(from).filter((r) => r.method === "POST").length).toBe(0);
    expect(loadPending(store, sess.id)).toBeNull();
    expect(c.state.pending).toBeNull();
    c.closeChat();
  });
});

describe("retries and coming back to the app", () => {
  test("a 503 on submit is retried with the same clientRequestId and the message goes out once", async () => {
    gw.script = defaultScript;
    const ids: string[] = [];
    let failures = 1;
    const busy: FetchImpl = async (u, i) => {
      if (i.method === "POST" && u.endsWith("/messages")) {
        ids.push((JSON.parse(String(i.body)) as { clientRequestId: string }).clientRequestId);
        if (failures-- > 0) {
          return new Response(JSON.stringify({ error: { code: "harness_unavailable", message: "restarting" } }), { status: 503, headers: { "Content-Type": "application/json" } }) as unknown as HttpResponse;
        }
      }
      return bunFetch(u, i);
    };
    const { c, store } = make({ fetchImpl: busy });
    await c.load();
    const id = (await c.newChat())!;
    await waitFor(() => c.state.stream === "live");
    c.draft.setText("retry me");
    await c.send();
    expect(ids.length).toBe(2);
    expect(ids[1]).toBe(ids[0]!);
    expect(c.state.toast?.text ?? "").not.toContain("rejected");
    await waitFor(() => c.state.run?.status === "completed", 3000, "completed");
    expect([...gw.runs.values()].filter((r) => r.sessionId === id).map((r) => r.clientRequestId)).toEqual([ids[0]!]);
    expect(loadPending(store, id)).toBeNull();
    c.closeChat();
  });

  test("resume() re-checks the address in use and moves off a dead one before reconnecting", async () => {
    gw.script = defaultScript;
    const wifi = silentProxy(gw.base); // e.g. the home-LAN address
    const lanBase = `http://127.0.0.1:${wifi.server.port}`;
    try {
      const { c, connection } = make({ endpoints: [lanBase, gw.base] });
      await c.load();
      await c.newChat();
      await waitFor(() => c.state.stream === "live");
      expect(connection.status.base).toBe(lanBase);
      wifi.die(); // Wi-Fi gone while in the background: the address stops answering, the socket goes silent
      await c.resume();
      expect(connection.status.base).toBe(gw.base);
      await waitFor(() => c.state.stream === "live", 3000, "stream on the other path");
      c.draft.setText("after the switch");
      await c.send();
      await waitFor(() => c.state.run?.status === "completed", 3000, "completed");
      c.closeChat();
    } finally {
      wifi.server.stop(true);
    }
  });
});

/** A forwarding proxy that can go silent: new requests hang and open streams stop delivering, nothing is closed. */
function silentProxy(target: string): { server: Server<unknown>; die(): void } {
  let dead = false;
  const hang = <T,>(): Promise<T> => new Promise<T>(() => {});
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(req, srv) {
      srv.timeout(req, 0);
      if (dead) return hang<Response>();
      const u = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      const upstream = await fetch(`${target}${u.pathname}${u.search}`, { method: req.method, headers: req.headers, body });
      if (!upstream.body) return new Response(null, { status: upstream.status, headers: upstream.headers });
      const reader = upstream.body.getReader();
      const piped = new ReadableStream<Uint8Array>({
        async pull(ctl) {
          const r = await reader.read();
          if (dead) return hang<void>();
          if (r.done) ctl.close();
          else ctl.enqueue(r.value);
        },
        cancel() {
          void reader.cancel();
        },
      });
      return new Response(piped, { status: upstream.status, headers: upstream.headers });
    },
  });
  return {
    server,
    die() {
      dead = true;
    },
  };
}
