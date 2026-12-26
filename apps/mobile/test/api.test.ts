import { afterAll, describe, expect, test } from "bun:test";
import { readSse, type AppEvent } from "@ia/shared";
import { Api, inputPath, isApiPath, type FetchImpl } from "../src/lib/api";
import { Connection } from "../src/lib/connection";
import { AbortedError, ApiHttpError, plainError } from "../src/lib/errors";
import { MemoryStore } from "../src/lib/kv";
import { FakeGateway, TOKEN } from "./fakeGateway";

const gw = new FakeGateway();
afterAll(() => gw.stop());

const bunFetch: FetchImpl = (url, init) => fetch(url, init);

function client(opts: { endpoints?: string[]; token?: string | null; fetchImpl?: FetchImpl; unauthorized?: () => void; headersTimeoutMs?: number } = {}) {
  const connection = new Connection({
    endpoints: () => opts.endpoints ?? [gw.base],
    fetchImpl: (u, i) => fetch(u, i),
    store: new MemoryStore(),
    sleep: async () => {},
    now: () => Date.now(),
    timeoutMs: 300,
    retryDelaysMs: [],
  });
  const api = new Api({
    endpoints: connection,
    getToken: () => (opts.token === undefined ? TOKEN : opts.token),
    onUnauthorized: opts.unauthorized ?? (() => {}),
    fetchImpl: opts.fetchImpl ?? bunFetch,
    ...(opts.headersTimeoutMs ? { headersTimeoutMs: opts.headersTimeoutMs } : {}),
  });
  return { api, connection };
}

describe("paths", () => {
  test("inputPath encodes the session id and file name", () => {
    expect(inputPath("s_1", "photo.png")).toBe("/v1/sessions/s_1/inputs/photo.png");
    expect(inputPath("s_1", "../x/y.png")).toBe("/v1/sessions/s_1/inputs/..%2Fx%2Fy.png");
  });

  test("isApiPath accepts only gateway /v1/ paths", () => {
    expect(isApiPath("/v1/sessions/s_1/files/a.png")).toBe(true);
    for (const bad of ["https://evil.example/v1/x", "//evil.example/v1/x", "/\\evil.example", "v1/x", "/v2/x", "/v1/\nx", "/v1/a b", "file:///v1/x"]) {
      expect(isApiPath(bad)).toBe(false);
    }
  });
});

describe("Api against the fake gateway", () => {
  test("the token travels only in the Authorization header, never in a URL", async () => {
    const { api } = client();
    const { session } = await api.createSession({ title: "t" });
    await api.listSessions();
    await api.getSession(session.id);
    await api.messages(session.id);
    const target = await api.authorized(`/v1/sessions/${session.id}/files/x.png`);
    expect(target.url).not.toContain(TOKEN);
    expect(target.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    const authed = gw.requests.filter((r) => r.path !== "/v1/health");
    expect(authed.length).toBeGreaterThan(3);
    for (const r of gw.requests) expect(r.url).not.toContain(TOKEN);
    for (const r of authed) expect(r.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("authorized() refuses non-gateway URLs before choosing an endpoint", async () => {
    const { api } = client();
    await expect(api.authorized("https://evil.example/v1/x")).rejects.toThrow("non-gateway");
  });

  test("a 401 calls onUnauthorized and surfaces as ApiHttpError(401)", async () => {
    let signedOut = 0;
    const { api } = client({ token: "wrong-token-aaaaaaaaaaaaaaaaaaaa", unauthorized: () => signedOut++ });
    const err = await api.listSessions().catch((e) => e);
    expect(err).toBeInstanceOf(ApiHttpError);
    expect((err as ApiHttpError).status).toBe(401);
    expect(signedOut).toBe(1);
    expect(plainError(err)).toContain("token");
  });

  test("API error bodies become ApiHttpError with the gateway's code", async () => {
    const { api } = client();
    const err = (await api.getSession("s_missing").catch((e) => e)) as ApiHttpError;
    expect(err.status).toBe(404);
    expect(err.code).toBe("not_found");
  });

  test("idempotent GETs fail over to the next endpoint when the first one drops the request", async () => {
    const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const deadBase = `http://127.0.0.1:${dead.port}`;
    const { api, connection } = client({ endpoints: [deadBase, gw.base] });
    expect(await connection.base()).toBe(deadBase); // healthy during selection…
    dead.stop(true); // …then the path dies (e.g. Wi-Fi lost)
    const { sessions } = await api.listSessions();
    expect(Array.isArray(sessions)).toBe(true);
    expect(connection.status.base).toBe(gw.base);
    expect(connection.status.lastError).toContain("stopped answering");
  });

  test("no response headers within the timeout → ApiHttpError(0, timeout) and the endpoint is dropped", async () => {
    const hanging = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req) => (new URL(req.url).pathname === "/v1/health" ? Response.json({ ok: true }) : new Promise<Response>(() => {})) });
    try {
      const base = `http://127.0.0.1:${hanging.port}`;
      const { api, connection } = client({ endpoints: [base], headersTimeoutMs: 150 });
      const err = (await api.submit("s_x", { clientRequestId: "r", text: "hi" }).catch((e) => e)) as ApiHttpError;
      expect(err.isNetwork).toBe(true);
      expect(err.code).toBe("timeout");
      expect(connection.status.base).toBeNull();
    } finally {
      hanging.stop(true);
    }
  });

  test("a signal that is already aborted ends the request before it is sent", async () => {
    const { api, connection } = client();
    await connection.base();
    const ctl = new AbortController();
    ctl.abort();
    const before = gw.requests.length;
    const err = await api.openEvents("s_any", 0, ctl.signal).catch((e) => e);
    expect(err).toBeInstanceOf(AbortedError);
    expect(gw.requests.length).toBe(before);
    expect(connection.status.state).toBe("connected");
  });

  test("an abort while the request is in flight is AbortedError and does not demote the endpoint", async () => {
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    const hanging: FetchImpl = (_u, init) =>
      new Promise((_, reject) => {
        started();
        init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
      });
    const { api, connection } = client({ fetchImpl: hanging });
    const base = await connection.base();
    const ctl = new AbortController();
    const pending = api.openEvents("s_any", 0, ctl.signal).catch((e) => e);
    await inFlight;
    ctl.abort();
    const err = await pending;
    expect(err).toBeInstanceOf(AbortedError);
    expect(connection.status).toMatchObject({ state: "connected", base });
  });

  test("an SSE body stays open past the headers timeout (only the wait for headers is timed)", async () => {
    const { api } = client({ headersTimeoutMs: 80 });
    const { session } = await api.createSession({});
    const ctl = new AbortController();
    const body = await api.openEvents(session.id, 0, ctl.signal);
    const frames = readSse(body);
    expect((await frames.next()).value?.type).toBe("heartbeat"); // sent at once by the gateway
    await Bun.sleep(250); // three headers timeouts later, the stream must still be alive
    gw.emit(session.id, { type: "error", runId: null, message: "late" });
    const next = await frames.next();
    ctl.abort();
    expect(next.done).toBe(false);
    expect((next.value as AppEvent).type).toBe("error");
  });

  test("openEvents sends the cursor as ?after and Last-Event-ID and streams through readSse", async () => {
    const { api } = client();
    const { session } = await api.createSession({});
    gw.emit(session.id, { type: "error", runId: null, message: "one" });
    gw.emit(session.id, { type: "error", runId: null, message: "two" });
    gw.emit(session.id, { type: "error", runId: null, message: "three" });
    const ctl = new AbortController();
    const body = await api.openEvents(session.id, 1, ctl.signal);
    const seen: number[] = [];
    let beats = 0;
    for await (const ev of readSse(body)) {
      if (ev.type === "heartbeat") {
        beats++;
        break;
      }
      seen.push((ev as AppEvent).seq);
    }
    ctl.abort();
    expect(seen).toEqual([2, 3]);
    expect(beats).toBe(1);
    const req = gw.requests.filter((r) => r.path.endsWith("/events")).at(-1)!;
    expect(new URL(req.url).searchParams.get("after")).toBe("1");
    expect(req.lastEventId).toBe("1");
  });

  test("openEvents asks for an event stream (Accept: text/event-stream), so proxies do not buffer or cache it", async () => {
    let accept = "";
    const { api } = client({
      fetchImpl: (url, init) => {
        if (url.includes("/events")) accept = new Headers(init?.headers).get("accept") ?? "";
        return bunFetch(url, init);
      },
    });
    const { session } = await api.createSession({});
    const ctl = new AbortController();
    await api.openEvents(session.id, 0, ctl.signal);
    ctl.abort();
    expect(accept).toBe("text/event-stream");
  });
});
