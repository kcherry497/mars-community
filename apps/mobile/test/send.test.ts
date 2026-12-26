import { describe, expect, test } from "bun:test";
import type { SubmitMessageRequest, SubmitMessageResponse } from "@ia/shared";
import { ApiHttpError } from "../src/lib/errors";
import { mergeDraft, type DraftSnapshot } from "../src/lib/composer";
import {
  deliver,
  loadPending,
  MAX_SEND_TRIES,
  sendDraft,
  sendWithRetry,
  type DraftLike,
  type PendingSend,
  type SendDeps,
} from "../src/lib/send";
import type { KeyValueStore } from "../src/lib/kv";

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

class NetErr extends Error {}

const pending: PendingSend = { sessionId: "s_1", payload: { clientRequestId: "req-1", text: "hi" } };
const ok = { run: { id: "r_1" }, deduplicated: false } as unknown as SubmitMessageResponse;

function deps(store: MemStore, results: Array<"net" | "bad" | "ok">, seen: SubmitMessageRequest[]) {
  return {
    store,
    sleep: async () => {},
    isRetryable: (e: unknown) => e instanceof NetErr,
    submit: async (_sid: string, req: SubmitMessageRequest) => {
      seen.push(req);
      expect(loadPending(store, "s_1")?.payload.clientRequestId).toBe("req-1"); // persisted before sending
      const r = results.shift();
      if (r === "net") throw new NetErr("offline");
      if (r === "bad") throw new Error("409");
      return ok;
    },
  };
}

describe("sendWithRetry", () => {
  test("retries network failures with the same clientRequestId and clears on success", async () => {
    const store = new MemStore();
    const seen: SubmitMessageRequest[] = [];
    expect(await sendWithRetry(deps(store, ["net", "net", "ok"], seen), pending)).toBe(ok);
    expect(seen.map((r) => r.clientRequestId)).toEqual(["req-1", "req-1", "req-1"]);
    expect(loadPending(store, "s_1")).toBeNull();
  });

  test("gives up after MAX_SEND_TRIES and keeps the pending record for a later resend", async () => {
    const store = new MemStore();
    const seen: SubmitMessageRequest[] = [];
    await expect(sendWithRetry(deps(store, ["net", "net", "net", "net"], seen), pending)).rejects.toBeInstanceOf(NetErr);
    expect(seen.length).toBe(MAX_SEND_TRIES);
    expect(loadPending(store, "s_1")?.payload).toEqual(pending.payload);
  });

  test("non-retryable errors clear the pending record immediately", async () => {
    const store = new MemStore();
    const seen: SubmitMessageRequest[] = [];
    await expect(sendWithRetry(deps(store, ["bad"], seen), pending)).rejects.toThrow("409");
    expect(seen.length).toBe(1);
    expect(loadPending(store, "s_1")).toBeNull();
  });
});

// ---------- Rejected sends give the draft back ----------


function apiDeps(store: MemStore, fail: ApiHttpError | null): SendDeps {
  return {
    store,
    sleep: async () => {},
    isRetryable: (e) => e instanceof ApiHttpError && (e.isNetwork || e.status >= 500),
    submit: async () => {
      if (fail) throw fail;
      return ok;
    },
  };
}

/** In-memory draft with the same merge rule as the Composer. */
class MemDraft implements DraftLike<DraftSnapshot<string>> {
  constructor(
    public text: string,
    public chips: string[],
  ) {}
  snapshot(): DraftSnapshot<string> {
    return { text: this.text, chips: [...this.chips] };
  }
  clear(): void {
    this.text = "";
    this.chips = [];
  }
  restore(saved: DraftSnapshot<string>): void {
    const m = mergeDraft(saved, this.snapshot());
    this.text = m.text;
    this.chips = m.chips;
  }
}

describe("deliver / sendDraft", () => {
  for (const [status, code] of [
    [400, "bad_request"],
    [409, "request_id_conflict"],
    [409, "session_busy"],
    [413, "too_large"],
    [415, "unsupported_media_type"],
  ] as const) {
    test(`a ${status} ${code} rejection restores text AND attachments`, async () => {
      const store = new MemStore();
      const draft = new MemDraft("hello", ["a_1", "a_2"]);
      const out = await sendDraft(draft, pending, apiDeps(store, new ApiHttpError(status, code, "no")));
      expect(out.kind).toBe("rejected");
      expect(out.kind === "rejected" && out.restored).toBe(true);
      expect(draft.snapshot()).toEqual({ text: "hello", chips: ["a_1", "a_2"] });
      expect(loadPending(store, "s_1")).toBeNull();
    });
  }

  test("accepted sends leave the draft cleared", async () => {
    const draft = new MemDraft("hello", ["a_1"]);
    const out = await sendDraft(draft, pending, apiDeps(new MemStore(), null));
    expect(out.kind).toBe("accepted");
    expect(draft.snapshot()).toEqual({ text: "", chips: [] });
  });

  test("network failures keep the request pending (resend later) instead of restoring", async () => {
    const store = new MemStore();
    const draft = new MemDraft("hello", []);
    const out = await sendDraft(draft, pending, apiDeps(store, new ApiHttpError(0, "network", "offline")));
    expect(out.kind).toBe("saved");
    expect(loadPending(store, "s_1")?.payload.text).toBe("hi");
    expect(draft.text).toBe("");
  });

  test("nothing is restored once the user switched to another chat", async () => {
    const draft = new MemDraft("hello", ["a_1"]);
    const out = await sendDraft(draft, pending, apiDeps(new MemStore(), new ApiHttpError(400, "bad", "no")), () => false);
    expect(out.kind === "rejected" && out.restored).toBe(false);
    expect(draft.snapshot()).toEqual({ text: "", chips: [] });
  });

  test("text typed while the send was in flight is kept after the restored text", async () => {
    const draft = new MemDraft("first", ["a_1"]);
    const deps = apiDeps(new MemStore(), null);
    deps.submit = async () => {
      draft.text = "second";
      draft.chips = ["a_9"];
      throw new ApiHttpError(400, "bad", "no");
    };
    await sendDraft(draft, pending, deps);
    expect(draft.snapshot()).toEqual({ text: "first\nsecond", chips: ["a_1", "a_9"] });
  });

  test("deliver classifies without touching any draft", async () => {
    expect((await deliver(apiDeps(new MemStore(), null), pending)).kind).toBe("accepted");
    expect((await deliver(apiDeps(new MemStore(), new ApiHttpError(409, "session_busy", "busy")), pending)).kind).toBe("rejected");
    expect((await deliver(apiDeps(new MemStore(), new ApiHttpError(503, "x", "down")), pending)).kind).toBe("saved");
  });
});
