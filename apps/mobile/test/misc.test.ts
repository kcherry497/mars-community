import { describe, expect, test } from "bun:test";
import { Startup, TOKEN_KEY, TokenVault, type StartupPhase, type TokenSecureStore } from "../src/lib/boot";
import { AbortedError, ApiHttpError, isFatalForStream, isRetryable, plainError } from "../src/lib/errors";
import { localId, uuidV4 } from "../src/lib/ids";
import { createJsonFileStore, JsonFileStore, type FileOps, type TextFile } from "../src/lib/kv";
import { maskToken, parseTokenInput } from "../src/lib/token";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fill = (b: Uint8Array) => crypto.getRandomValues(b);

describe("ids", () => {
  test("uuidV4 forces version and variant bits", () => {
    expect(uuidV4((b) => b.fill(0xff))).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(uuidV4((b) => b.fill(0))).toBe("00000000-0000-4000-8000-000000000000");
    expect(uuidV4(fill)).toMatch(UUID_V4);
  });

  test("ids are unique across many draws", () => {
    expect(new Set(Array.from({ length: 2000 }, () => uuidV4(fill))).size).toBe(2000);
    expect(localId(fill)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("token input", () => {
  const T = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWpr"; // 43 chars, base64url
  test("accepts the bare token, the CLI line or whole output, Bearer, and QR payloads", () => {
    expect(parseTokenInput(`  ${T}\n`)).toBe(T);
    expect(parseTokenInput(`token: ${T}`)).toBe(T);
    expect(parseTokenInput(`id:    t_1\nname:  iphone\ntoken: ${T}\n(shown once; store it on the device now)`)).toBe(T);
    expect(parseTokenInput(`Bearer ${T}`)).toBe(T);
    expect(parseTokenInput(`ia-token:${T}`)).toBe(T);
    expect(parseTokenInput(JSON.stringify({ token: T }))).toBe(T);
  });

  test("rejects empty, short, spaced or URL-ish input", () => {
    for (const bad of ["", "short", "has space inside token value", `http://x/?token=${T}`, "{not json", JSON.stringify({ token: 5 })]) {
      expect(parseTokenInput(bad)).toBeNull();
    }
  });

  test("maskToken never reveals more than four characters", () => {
    expect(maskToken(T)).toBe(`••••${T.slice(-4)}`);
    expect(maskToken("abc")).toBe("••••");
  });
});

describe("JsonFileStore", () => {
  const memFile = (initial: string | null) => {
    let content = initial;
    let writes = 0;
    const f: TextFile = {
      exists: () => content !== null,
      read: () => content ?? "",
      write: (t) => {
        content = t;
        writes++;
      },
    };
    return { f, get: () => content, writes: () => writes };
  };

  test("writes through on every change and reloads the same data", () => {
    const m = memFile(null);
    const s = new JsonFileStore(m.f);
    s.setItem("a", "1");
    s.setItem("b", "2");
    s.removeItem("a");
    s.removeItem("missing");
    expect(m.writes()).toBe(3);
    const again = new JsonFileStore(m.f);
    expect(again.getItem("a")).toBeNull();
    expect(again.getItem("b")).toBe("2");
    expect(again.getItem("toString")).toBeNull();
  });

  test("a corrupt file starts empty instead of crashing", () => {
    expect(new JsonFileStore(memFile("{nope").f).getItem("x")).toBeNull();
    expect(new JsonFileStore(memFile("[1,2]").f).getItem("0")).toBeNull();
    expect(new JsonFileStore(memFile('{"a":1,"b":"ok"}').f).getItem("a")).toBeNull();
  });
});

describe("app-state.json survives an app kill mid-write", () => {
  class Killed extends Error {}
  /** A folder in memory; the kill lands on operation number `killAt` (a write is left cut in half). */
  function disk() {
    const files = new Map<string, string>();
    let ops = 0;
    let killAt = Infinity;
    const step = (): boolean => ++ops === killAt;
    const fs: FileOps = {
      exists: (n) => files.has(n),
      read: (n) => files.get(n) ?? "",
      write: (n, text) => {
        if (step()) {
          files.set(n, text.slice(0, Math.floor(text.length / 2)));
          throw new Killed();
        }
        files.set(n, text);
      },
      remove: (n) => {
        if (step()) throw new Killed();
        files.delete(n);
      },
      rename: (from, to) => {
        if (step()) throw new Killed();
        if (files.has(to)) throw new Error("destination exists");
        files.set(to, files.get(from)!);
        files.delete(from);
      },
    };
    return { fs, files, killAfter: (n: number) => ((ops = 0), (killAt = n)), heal: () => (killAt = Infinity) };
  }

  test("a kill at any step of a save keeps the earlier unsent message (old or new state, never empty)", () => {
    const pendingKey = "ia.pending.s_1";
    for (let killAt = 1; killAt <= 6; killAt++) {
      const d = disk();
      const s = createJsonFileStore(d.fs, "app-state.json");
      s.setItem(pendingKey, "unsent message");
      s.setItem("ia.endpoint.lastGood", "http://a:1");
      d.killAfter(killAt);
      try {
        s.setItem("ia.endpoint.lastGood", "http://b:2");
      } catch (e) {
        expect(e).toBeInstanceOf(Killed);
      }
      d.heal();
      const relaunched = createJsonFileStore(d.fs, "app-state.json");
      expect(relaunched.getItem(pendingKey)).toBe("unsent message");
      expect(["http://a:1", "http://b:2"]).toContain(relaunched.getItem("ia.endpoint.lastGood")!);
      // …and the next save after the relaunch keeps everything.
      relaunched.setItem("x", "1");
      const again = createJsonFileStore(d.fs, "app-state.json");
      expect(again.getItem(pendingKey)).toBe("unsent message");
      expect(again.getItem("x")).toBe("1");
      expect([...d.files.keys()]).toEqual(["app-state.json"]);
    }
  });
});

describe("error classes", () => {
  test("a stream stops for good only on 401, 403 and 404; network errors and 5xx reconnect", () => {
    for (const status of [401, 403, 404]) expect(isFatalForStream(new ApiHttpError(status, "x", "y"))).toBe(true);
    for (const [status, code] of [[0, "network"], [0, "timeout"], [0, "offline"], [500, "x"], [503, "x"], [409, "session_busy"]] as const) {
      expect(isFatalForStream(new ApiHttpError(status, code, "y"))).toBe(false);
    }
    expect(isFatalForStream(new AbortedError())).toBe(false);
    expect(isFatalForStream(new Error("404"))).toBe(false);
  });

  test("network failures and 5xx are retried with the same clientRequestId; 4xx and aborts are not", () => {
    for (const [status, code] of [[0, "network"], [0, "timeout"], [500, "x"], [502, "x"], [503, "harness_unavailable"]] as const) {
      expect(isRetryable(new ApiHttpError(status, code, "y"))).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 409, 413, 415]) expect(isRetryable(new ApiHttpError(status, "x", "y"))).toBe(false);
    expect(isRetryable(new AbortedError())).toBe(false);
  });
});

describe("plainError", () => {
  test("one plain sentence per failure class", () => {
    expect(plainError(new ApiHttpError(0, "network", "Network request failed"))).toBe("Could not reach the server.");
    expect(plainError(new ApiHttpError(0, "timeout", "The server did not answer in time."))).toBe("The server did not answer in time.");
    expect(plainError(new ApiHttpError(403, "forbidden_source", "x"))).toBe("The server refused this network address.");
    expect(plainError(new ApiHttpError(409, "session_busy", "x"))).toBe("A reply is already running in this chat.");
    expect(plainError(new ApiHttpError(503, "x", "y"))).toBe("The server had a problem (HTTP 503).");
    expect(plainError(new ApiHttpError(400, "bad_request", "text too long"))).toBe("text too long.");
    expect(plainError("weird")).toBe("Something went wrong.");
  });
});

// ---------- Startup (ported from clients/web/test/boot.test.ts) ----------

class FakeKeychain implements TokenSecureStore {
  readonly m = new Map<string, string>();
  async getItemAsync(k: string) {
    return this.m.get(k) ?? null;
  }
  async setItemAsync(k: string, v: string) {
    this.m.set(k, v);
  }
  async deleteItemAsync(k: string) {
    this.m.delete(k);
  }
}

async function boot(outcomes: Array<"ok" | Error>, token: string | null = "tok") {
  const keychain = new FakeKeychain();
  if (token) keychain.m.set(TOKEN_KEY, token);
  const vault = new TokenVault(keychain);
  await vault.load();
  const phases: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const s = new Startup({
    vault,
    load: async () => {
      const o = outcomes.shift() ?? "ok";
      if (o !== "ok") throw o;
    },
    onPhase: (p: StartupPhase, info) => phases.push(`${p}${info.message ? `: ${info.message}` : ""}${info.retryInMs ? ` (${info.retryInMs})` : ""}`),
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    random: () => 0.5,
  });
  return { s, keychain, vault, phases, timers };
}

describe("Startup", () => {
  test("no token → signed out; a token → loading → ready", async () => {
    const none = await boot([], null);
    await none.s.start();
    expect(none.phases).toEqual(["signed-out"]);
    const ok = await boot(["ok"]);
    await ok.s.start();
    expect(ok.phases).toEqual(["loading", "ready"]);
  });

  test("network errors keep the token and retry with backoff; only a 401 clears it", async () => {
    const b = await boot([new ApiHttpError(0, "offline", "No server address answered."), new ApiHttpError(503, "x", "down"), new ApiHttpError(401, "unauthorized", "no")]);
    await b.s.start();
    expect(b.phases.at(-1)).toBe("offline: No server address answered. (500)");
    expect(b.keychain.m.get(TOKEN_KEY)).toBe("tok");
    b.timers.at(-1)!.fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.phases.at(-1)).toBe("offline: The server had a problem (HTTP 503). (1000)");
    b.timers.at(-1)!.fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.phases.at(-1)).toContain("signed-out: The server did not accept the token");
    expect(b.keychain.m.has(TOKEN_KEY)).toBe(false);
    expect(b.vault.get()).toBeNull();
  });

  test("403 forbidden_source and 503 keep the token and retry; they are not a sign-out", async () => {
    const b = await boot([new ApiHttpError(403, "forbidden_source", "source address not allowed"), new ApiHttpError(503, "harness_unavailable", "x"), "ok"]);
    await b.s.start();
    expect(b.phases.at(-1)).toBe("offline: The server refused this network address. (500)");
    expect(b.keychain.m.get(TOKEN_KEY)).toBe("tok");
    b.timers.at(-1)!.fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.phases.at(-1)).toBe("offline: The server had a problem (HTTP 503). (1000)");
    expect(b.vault.get()).toBe("tok");
    b.timers.at(-1)!.fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.s.phase).toBe("ready");
    expect(b.phases.some((p) => p.startsWith("signed-out"))).toBe(false);
  });

  test("signIn stores the token in the keychain before loading; retryNow skips the wait", async () => {
    const b = await boot([new ApiHttpError(0, "network", "x"), "ok"], null);
    await b.s.signIn("new-token");
    expect(b.keychain.m.get(TOKEN_KEY)).toBe("new-token");
    expect(b.s.phase).toBe("offline");
    b.s.retryNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.s.phase).toBe("ready");
    expect(b.timers[0]!.cancelled).toBe(true);
  });
});

describe("TokenVault", () => {
  test("a failing Keychain read leaves the app signed out instead of hanging", async () => {
    const vault = new TokenVault({
      getItemAsync: async () => {
        throw new Error("keychain unavailable");
      },
      setItemAsync: async () => {},
      deleteItemAsync: async () => {},
    });
    expect(await vault.load()).toBeNull();
    expect(vault.loadFailed).toBe(true);
    const phases: StartupPhase[] = [];
    const s = new Startup({ vault, load: async () => {}, onPhase: (p) => phases.push(p), schedule: () => () => {}, random: () => 0.5 });
    await s.start();
    expect(phases).toEqual(["signed-out"]);
  });
});
