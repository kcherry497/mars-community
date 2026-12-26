import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ENDPOINTS, loadEndpoints } from "../src/lib/endpoints";
import { serveWeb } from "../scripts/serve-web";
import { FakeGateway, TOKEN } from "./fakeGateway";

/** In-memory Web Storage, enough for the web adapter. */
class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, String(v));
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

describe("web build adapter (native.web.ts)", () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { localStorage: g.localStorage, sessionStorage: g.sessionStorage, window: g.window };
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  beforeAll(() => {
    g.localStorage = local;
    g.sessionStorage = session;
    g.window = { location: { origin: "http://127.0.0.1:8090" } };
  });
  afterAll(() => Object.assign(g, saved));

  test("the token lives in sessionStorage only; app state goes to localStorage through the atomic store", async () => {
    const web = await import("../src/platform/native.web");
    const vault = web.createTokenVault();
    await vault.set("tok-1234567890abcdefghijklmnop");
    const store = web.createAppStore();
    store.setItem("ia.pending.s_1", "unsent");
    expect(await web.createTokenVault().load()).toBe("tok-1234567890abcdefghijklmnop");
    expect([...local.map.values()].join("")).not.toContain("tok-1234567890");
    expect(web.createAppStore().getItem("ia.pending.s_1")).toBe("unsent");
    expect([...local.map.keys()]).toEqual(["ia.file.app-state.json"]);
  });

  test("the built-in endpoint on the web is the page's own origin (the gateway sends no CORS headers)", async () => {
    const web = await import("../src/platform/native.web");
    expect(web.defaultEndpoints()).toEqual(["http://127.0.0.1:8090"]);
    const empty = { getItem: () => null };
    expect(loadEndpoints(empty, web.defaultEndpoints())).toEqual(["http://127.0.0.1:8090"]);
    expect(loadEndpoints(empty)).toEqual([...DEFAULT_ENDPOINTS]);
  });
});

describe("serve-web.ts: the web export and the API on one origin", () => {
  let gw: FakeGateway;
  let dist: string;
  let web: ReturnType<typeof serveWeb>;
  let origin: string;
  beforeAll(() => {
    gw = new FakeGateway();
    dist = mkdtempSync(join(tmpdir(), "ia-dist-"));
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>app</title>");
    mkdirSync(join(dist, "_expo"));
    writeFileSync(join(dist, "_expo", "app.js"), "console.log(1)");
    writeFileSync(join(dist, "..", "secret-outside-dist.txt"), "outside");
    web = serveWeb({ dist, gateway: gw.base });
    origin = `http://127.0.0.1:${web.port}`;
  });
  afterAll(() => {
    web.stop(true);
    gw.stop();
    rmSync(dist, { recursive: true, force: true });
    rmSync(join(dist, "..", "secret-outside-dist.txt"), { force: true });
  });

  test("listens on loopback only", () => {
    expect(web.hostname).toBe("127.0.0.1");
  });

  test("/v1 is forwarded with the Authorization header; without it the gateway says 401", async () => {
    const ok = await fetch(`${origin}/v1/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toHaveProperty("sessions");
    expect((await fetch(`${origin}/v1/sessions`)).status).toBe(401);
    const created = await fetch(`${origin}/v1/sessions`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({}) });
    expect(created.status).toBeLessThan(300);
  });

  test("event streams are passed through live, not buffered until the run ends", async () => {
    const s = gw.createSession();
    const ac = new AbortController();
    const res = await fetch(`${origin}/v1/sessions/${s.id}/events?after=0`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    setTimeout(() => gw.emit(s.id, { type: "run.status", runId: "r_1", status: "running" }), 50);
    let text = "";
    const dec = new TextDecoder();
    while (!text.includes("run.status")) text += dec.decode((await reader.read()).value);
    expect(text).toContain('"seq":1');
    ac.abort();
  });

  test("static files are served; app routes and paths outside dist/ get index.html", async () => {
    expect(await (await fetch(`${origin}/_expo/app.js`)).text()).toBe("console.log(1)");
    expect(await (await fetch(`${origin}/chats/s_1`)).text()).toContain("<title>app</title>");
    expect(await (await fetch(`${origin}/..%2fsecret-outside-dist.txt`)).text()).toContain("<title>app</title>");
    expect(await (await fetch(`${origin}/%2e%2e/secret-outside-dist.txt`)).text()).toContain("<title>app</title>");
    expect((await fetch(`${origin}/index.html`, { method: "POST" })).status).toBe(405);
  });

  test("a gateway that does not answer is a JSON 502 the app can classify", async () => {
    const dead = serveWeb({ dist, gateway: "http://127.0.0.1:9" });
    try {
      const res = await fetch(`http://127.0.0.1:${dead.port}/v1/health`);
      expect(res.status).toBe(502);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_gateway");
    } finally {
      dead.stop(true);
    }
  });
});
