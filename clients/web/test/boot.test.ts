import { describe, expect, test } from "bun:test";
import { ApiHttpError, TOKEN_KEY } from "../src/api.ts";
import { offlineMessage, Startup } from "../src/boot.ts";
import type { KeyValueStore } from "../src/send.ts";

class MemStore implements KeyValueStore {
  readonly m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

type Outcome = "ok" | Error;

function boot(outcomes: Outcome[], token: string | null = "tok") {
  const store = new MemStore();
  if (token) store.setItem(TOKEN_KEY, token);
  const screens: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  let loads = 0;
  const s = new Startup({
    store,
    load: async () => {
      loads++;
      const o = outcomes.shift() ?? "ok";
      if (o !== "ok") throw o;
    },
    showApp: () => screens.push("app"),
    showSignIn: (m) => screens.push(`signin${m ? `: ${m}` : ""}`),
    showOffline: (m, ms) => screens.push(`offline(${ms}): ${m}`),
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    },
    random: () => 0.5,
  });
  return {
    s,
    store,
    screens,
    timers,
    loads: () => loads,
    fire: async () => {
      const t = timers.filter((x) => !x.cancelled).at(-1);
      if (!t) throw new Error("no pending timer");
      t.cancelled = true;
      t.fn();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const err = (status: number, code = `http_${status}`, message = "boom") => new ApiHttpError(status, code, message);

describe("Startup keeps the device token on anything but a 401", () => {
  for (const [label, e] of [
    ["network error", err(0, "network", "Failed to fetch")],
    ["503 while the harness starts", err(503, "not_ready", "harness starting")],
    ["502 gateway restarting", err(502)],
    ["403 forbidden_source", err(403, "forbidden_source", "source not allowed")],
    ["unexpected exception", new Error("bad json")],
  ] as const) {
    test(label, async () => {
      const b = boot([e]);
      await b.s.start();
      expect(b.store.getItem(TOKEN_KEY)).toBe("tok");
      expect(b.s.phase).toBe("offline");
      expect(b.screens).toEqual([`offline(500): ${offlineMessage(e)}`]);
      expect(b.timers.map((t) => t.ms)).toEqual([500]);
    });
  }

  test("retries with growing backoff, then shows the app with the same token", async () => {
    const b = boot([err(503), err(0, "network")]);
    await b.s.start();
    await b.fire();
    expect(b.timers.map((t) => t.ms)).toEqual([500, 1000]);
    await b.fire();
    expect(b.screens.at(-1)).toBe("app");
    expect(b.s.phase).toBe("ready");
    expect(b.loads()).toBe(3);
    expect(b.store.getItem(TOKEN_KEY)).toBe("tok");
  });

  test("Retry now (or tab visible) retries at once and cancels the scheduled retry", async () => {
    const b = boot([err(503)]);
    await b.s.start();
    b.s.retryNow();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.timers[0]!.cancelled).toBe(true);
    expect(b.screens.at(-1)).toBe("app");
  });

  test("a 401 clears the token and returns to the prompt, without retrying", async () => {
    const b = boot([err(401, "unauthorized")]);
    await b.s.start();
    expect(b.store.getItem(TOKEN_KEY)).toBeNull();
    expect(b.screens).toEqual(["signin: Token rejected — sign in again."]);
    expect(b.timers).toEqual([]);
  });

  test("Sign out clears the token and cancels a pending retry", async () => {
    const b = boot([err(503)]);
    await b.s.start();
    b.s.signOut();
    expect(b.store.getItem(TOKEN_KEY)).toBeNull();
    expect(b.timers[0]!.cancelled).toBe(true);
    expect(b.s.phase).toBe("signed-out");
  });

  test("a 401 handled mid-load by onUnauthorized is not followed by an offline screen", async () => {
    const store = new MemStore();
    store.setItem(TOKEN_KEY, "tok");
    const screens: string[] = [];
    const s: Startup = new Startup({
      store,
      load: async () => {
        s.signOut("Token rejected — sign in again."); // what Api.onUnauthorized does
        throw err(401, "unauthorized");
      },
      showApp: () => screens.push("app"),
      showSignIn: (m) => screens.push(`signin: ${m}`),
      showOffline: () => screens.push("offline"),
      schedule: () => () => {},
      random: () => 0.5,
    });
    await s.start();
    expect(screens).toEqual(["signin: Token rejected — sign in again."]);
    expect(store.getItem(TOKEN_KEY)).toBeNull();
  });

  test("no stored token shows the prompt without calling the gateway; signIn stores and loads", async () => {
    const b = boot([], null);
    await b.s.start();
    expect(b.loads()).toBe(0);
    expect(b.screens).toEqual(["signin"]);
    await b.s.signIn("new-token");
    expect(b.store.getItem(TOKEN_KEY)).toBe("new-token");
    expect(b.screens.at(-1)).toBe("app");
  });

  test("offline messages are fixed sentences that name the cause", () => {
    expect(offlineMessage(err(0, "network"))).toContain("Cannot reach the gateway");
    expect(offlineMessage(err(403, "forbidden_source"))).toContain("403");
    expect(offlineMessage(err(503, "not_ready", "harness starting"))).toContain("unavailable");
  });
});
