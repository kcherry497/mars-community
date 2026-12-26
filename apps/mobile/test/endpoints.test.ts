import { afterAll, describe, expect, test } from "bun:test";
import { Connection, connectionLine, LAN_PROVEN_KEY, LAST_GOOD_KEY } from "../src/lib/connection";
import {
  DEFAULT_ENDPOINTS,
  ENDPOINTS_KEY,
  loadEndpoints,
  parseEndpointList,
  describeFailure,
  LOCAL_NETWORK_HINT,
  needsLocalNetworkHint,
  normalizeEndpoint,
  orderEndpoints,
  pathKind,
  pathLabel,
  probeEndpoint,
  selectEndpoint,
  type ProbeFetch,
} from "../src/lib/endpoints";
import { ApiHttpError } from "../src/lib/errors";
import { MemoryStore } from "../src/lib/kv";

const TS_DNS = "http://mars.example.ts.net:8811";
const TS_IP = "http://100.64.0.2:8811";
const LAN = "http://192.168.0.2:8811";

describe("endpoint list and naming", () => {
  test("no server is configured before setup", () => {
    expect(DEFAULT_ENDPOINTS).toEqual([]);
  });

  test("normalizeEndpoint keeps scheme://host:port and refuses paths, credentials and other schemes", () => {
    expect(normalizeEndpoint(" http://192.168.0.2:8811/ ")).toBe(LAN);
    expect(normalizeEndpoint("https://Example.com")).toBe("https://example.com");
    for (const bad of ["192.168.0.2:8811", "ftp://x", "http://u:p@host", "http://h/v1", "http://h/?token=x", "javascript:alert(1)", ""]) {
      expect(normalizeEndpoint(bad)).toBeNull();
    }
  });

  test("pathKind names Tailscale (MagicDNS or 100.64/10) and the home network (RFC 1918, .local)", () => {
    expect(pathKind(TS_DNS)).toBe("tailscale");
    expect(pathKind(TS_IP)).toBe("tailscale");
    expect(pathKind("http://100.127.255.1:1")).toBe("tailscale");
    expect(pathKind("http://100.128.0.1:1")).toBe("other");
    expect(pathKind(LAN)).toBe("lan");
    expect(pathKind("http://10.0.0.5")).toBe("lan");
    expect(pathKind("http://172.20.1.1")).toBe("lan");
    expect(pathKind("http://172.32.1.1")).toBe("other");
    expect(pathKind("http://server.local:8811")).toBe("lan");
    expect(pathKind("https://example.com")).toBe("other");
    expect(pathLabel("tailscale")).toBe("Tailscale");
    expect(pathLabel("lan")).toBe("home Wi-Fi");
  });

  test("orderEndpoints: last good first, recently failed last, otherwise configured order", () => {
    expect(orderEndpoints([TS_DNS, TS_IP, LAN], null)).toEqual([TS_DNS, TS_IP, LAN]);
    expect(orderEndpoints([TS_DNS, TS_IP, LAN], LAN)).toEqual([TS_DNS, TS_IP, LAN]);
    expect(orderEndpoints([TS_DNS, TS_IP, LAN], LAN, [LAN])).toEqual([TS_DNS, TS_IP, LAN]);
    expect(orderEndpoints([TS_DNS, TS_IP, LAN], TS_IP, [TS_DNS])).toEqual([TS_IP, LAN, TS_DNS]);
    expect(orderEndpoints([TS_DNS, TS_IP, LAN], "http://gone:1")).toEqual([TS_DNS, TS_IP, LAN]);
    expect(orderEndpoints([LAN, LAN, TS_IP], null)).toEqual([TS_IP, LAN]);
  });
});

// ---------- Real sockets: healthy, hanging, refused ----------

const healthy = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/v1/health" ? Response.json({ ok: true }) : new Response("no", { status: 404 })) });
const hanging = Bun.serve({ port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
const forbidden = Bun.serve({ port: 0, fetch: () => Response.json({ error: { code: "forbidden_source", message: "no" } }, { status: 403 }) });
const closed = Bun.serve({ port: 0, fetch: () => new Response("x") });
const closedBase = `http://127.0.0.1:${closed.port}`;
closed.stop(true);
afterAll(() => {
  healthy.stop(true);
  hanging.stop(true);
  forbidden.stop(true);
});
const HEALTHY = `http://127.0.0.1:${healthy.port}`;
const HANGING = `http://127.0.0.1:${hanging.port}`;
const FORBIDDEN = `http://127.0.0.1:${forbidden.port}`;
const realFetch: ProbeFetch = (url, init) => fetch(url, init);

describe("probeEndpoint", () => {
  test("OK, timeout, refused and 403 are told apart", async () => {
    expect(await probeEndpoint(HEALTHY, realFetch, 500)).toBeNull();
    const t0 = Date.now();
    expect((await probeEndpoint(HANGING, realFetch, 150))?.reason).toBe("timeout");
    expect(Date.now() - t0).toBeLessThan(1000);
    expect((await probeEndpoint(closedBase, realFetch, 500))?.reason).toBe("network");
    expect(await probeEndpoint(FORBIDDEN, realFetch, 500)).toMatchObject({ reason: "forbidden", status: 403 });
  });

  test("failures read as plain words", () => {
    expect(describeFailure({ base: TS_IP, kind: "tailscale", reason: "timeout" }, 3000)).toBe("Tailscale (100.64.0.2) did not answer within 3 s.");
    expect(describeFailure({ base: LAN, kind: "lan", reason: "network" })).toBe("home Wi-Fi (192.168.0.2) could not be reached.");
    expect(describeFailure({ base: LAN, kind: "lan", reason: "forbidden", status: 403 })).toContain("refused");
  });
});

describe("selectEndpoint", () => {
  test("tries in order and returns the first that answers, with the failures before it", async () => {
    const r = await selectEndpoint([closedBase, HANGING, HEALTHY], { fetchImpl: realFetch, sleep: async () => {}, timeoutMs: 150, localNetworkUnproven: false });
    expect(r.ok && r.base).toBe(HEALTHY);
    expect(r.failures.map((f) => f.reason)).toEqual(["network", "timeout"]);
  });

  test("a LAN endpoint is retried while the Local Network prompt may be pending, then succeeds", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl: ProbeFetch = async () => {
      calls++;
      if (calls < 3) throw new Error("The Internet connection appears to be offline."); // prompt not answered yet
      return { ok: true, status: 200 };
    };
    const r = await selectEndpoint([LAN], { fetchImpl, sleep: async (ms) => void sleeps.push(ms), localNetworkUnproven: true, retryDelaysMs: [10, 20, 30] });
    expect(r.ok).toBe(true);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  test("no LAN retries once Local Network access has worked before, and none for Tailscale", async () => {
    let calls = 0;
    const fetchImpl: ProbeFetch = async () => {
      calls++;
      throw new Error("offline");
    };
    await selectEndpoint([LAN], { fetchImpl, sleep: async () => {}, localNetworkUnproven: false, retryDelaysMs: [1, 1, 1] });
    expect(calls).toBe(1);
    calls = 0;
    await selectEndpoint([TS_IP], { fetchImpl, sleep: async () => {}, localNetworkUnproven: true, retryDelaysMs: [1, 1, 1] });
    expect(calls).toBe(1);
  });

  test("the Local Network hint shows only for a LAN network failure before LAN ever worked", () => {
    const lanFail = [{ base: LAN, kind: "lan" as const, reason: "network" as const }];
    expect(needsLocalNetworkHint(lanFail, true)).toBe(true);
    expect(needsLocalNetworkHint(lanFail, false)).toBe(false);
    expect(needsLocalNetworkHint([{ base: TS_IP, kind: "tailscale", reason: "timeout" }], true)).toBe(false);
    expect(LOCAL_NETWORK_HINT).toContain("Settings → Privacy & Security → Local Network");
  });
});

describe("Connection", () => {
  const conn = (endpoints: string[], store = new MemoryStore(), fetchImpl: ProbeFetch = realFetch) =>
    new Connection({ endpoints: () => endpoints, fetchImpl, store, sleep: async () => {}, now: () => 1_000_000, timeoutMs: 150, retryDelaysMs: [] });

  test("fails over in order, remembers the last good endpoint, and tries it first next launch", async () => {
    const store = new MemoryStore();
    const c1 = conn([closedBase, HANGING, HEALTHY], store);
    expect(await c1.base()).toBe(HEALTHY);
    expect(store.getItem(LAST_GOOD_KEY)).toBe(HEALTHY);
    expect(c1.status.state).toBe("connected");
    expect(c1.status.lastError).toContain("could not be reached");
    expect(c1.status.lastError).toContain("did not answer within");

    const probed: string[] = [];
    const counting: ProbeFetch = (url, init) => {
      probed.push(new URL(url).port);
      return fetch(url, init);
    };
    const c2 = conn([closedBase, HANGING, HEALTHY], store, counting);
    expect(await c2.base()).toBe(HEALTHY);
    expect(probed).toEqual([String(healthy.port)]); // last good first: no time lost on dead paths
  });

  test("concurrent callers share one selection; a connected endpoint is reused without probing", async () => {
    let probes = 0;
    const c = conn([HEALTHY], new MemoryStore(), (u, i) => {
      probes++;
      return fetch(u, i);
    });
    await Promise.all([c.base(), c.base(), c.base()]);
    await c.base();
    expect(probes).toBe(1);
  });

  test("reportFailure demotes the endpoint so the next call chooses another", async () => {
    const other = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
    try {
      const OTHER = `http://127.0.0.1:${other.port}`;
      const c = conn([HEALTHY, OTHER]);
      expect(await c.base()).toBe(HEALTHY);
      c.reportFailure(HEALTHY);
      expect(c.status.state).toBe("idle");
      expect(c.status.lastError).toContain("stopped answering");
      expect(await c.base()).toBe(OTHER);
    } finally {
      other.stop(true);
    }
  });

  test("nothing answering → offline with every failure explained, and a typed error", async () => {
    const c = conn([closedBase, HANGING]);
    const err = await c.base().catch((e) => e);
    expect(err).toBeInstanceOf(ApiHttpError);
    expect((err as ApiHttpError).code).toBe("offline");
    expect(c.status.state).toBe("offline");
    expect(c.status.lastError).toContain("could not be reached");
    expect(c.status.lastError).toContain("did not answer");
  });

  test("a LAN success records Local Network access as proven", async () => {
    const store = new MemoryStore();
    const c = new Connection({ endpoints: () => [LAN], fetchImpl: async () => ({ ok: true, status: 200 }), store, sleep: async () => {}, now: () => 0 });
    await c.base();
    expect(store.getItem(LAN_PROVEN_KEY)).toBe("1");
    expect(c.status.kind).toBe("lan");
  });

  test("revalidate moves from a working LAN to Tailscale when the tunnel returns", async () => {
    let tunnelUp = false;
    const fetchImpl: ProbeFetch = async (url) => {
      if (url.startsWith(TS_IP) && !tunnelUp) throw new Error("no route");
      return { ok: true, status: 200 };
    };
    const store = new MemoryStore();
    store.setItem(LAST_GOOD_KEY, LAN);
    store.setItem(LAN_PROVEN_KEY, "1");
    const c = new Connection({ endpoints: () => [TS_IP, LAN], fetchImpl, store, sleep: async () => {}, now: () => 0 });
    expect(await c.base()).toBe(LAN);
    await c.revalidate();
    expect(c.status.base).toBe(LAN);
    tunnelUp = true;
    await c.revalidate();
    expect(c.status.base).toBe(TS_IP);
    expect(c.status.kind).toBe("tailscale");
  });

  test("connection line names the path and the last error in plain words", () => {
    const line = connectionLine(
      { state: "connected", base: TS_DNS, kind: "tailscale", lastError: "home Wi-Fi (192.168.0.2) could not be reached.", lastErrorAt: 0, localNetworkHint: false },
      () => "12:03",
    );
    expect(line.primary).toBe("Connected via Tailscale · mars.example.ts.net");
    expect(line.secondary).toBe("Last error 12:03: home Wi-Fi (192.168.0.2) could not be reached.");
    expect(connectionLine({ state: "connected", base: LAN, kind: "lan", lastError: null, lastErrorAt: null, localNetworkHint: false }).primary).toBe(
      "Connected via home Wi-Fi · 192.168.0.2",
    );
    expect(connectionLine({ state: "offline", base: null, kind: null, lastError: "x", lastErrorAt: null, localNetworkHint: true }).primary).toContain("Offline");
  });
});

describe("editable endpoint list", () => {
  test("parseEndpointList normalizes, de-duplicates and reports invalid lines", () => {
    const r = parseEndpointList(`https://mars.example.ts.net:8443/\n\n http://192.168.0.2:8811, http://192.168.0.2:8811/\nnot a url`);
    expect(r.endpoints).toEqual(["https://mars.example.ts.net:8443", LAN]);
    expect(r.invalid).toEqual(["not a url"]);
  });

  test("loadEndpoints falls back to the defaults when nothing valid is saved", () => {
    const store = new MemoryStore();
    expect(loadEndpoints(store)).toEqual([...DEFAULT_ENDPOINTS]);
    store.setItem(ENDPOINTS_KEY, "{bad");
    expect(loadEndpoints(store)).toEqual([...DEFAULT_ENDPOINTS]);
    store.setItem(ENDPOINTS_KEY, JSON.stringify(["ftp://x", 5]));
    expect(loadEndpoints(store)).toEqual([...DEFAULT_ENDPOINTS]);
    store.setItem(ENDPOINTS_KEY, JSON.stringify(["https://example.com/", LAN]));
    expect(loadEndpoints(store)).toEqual(["https://example.com", LAN]);
  });
});
