import { afterEach, describe, expect, test } from "bun:test";
import type { Attachment, SubmitMessageRequest, SubmitMessageResponse, UploadResponse } from "@ia/shared";
import { ApiHttpError } from "../src/api.ts";
import { Composer, mergeDraft, type DraftSnapshot } from "../src/composer.ts";
import {
  deliver,
  loadPending,
  MAX_SEND_TRIES,
  sendDraft,
  sendWithRetry,
  type DraftLike,
  type KeyValueStore,
  type PendingSend,
  type SendDeps,
} from "../src/send.ts";
import { FakeElement, flush, installFakeDom, type DomEnv } from "./fakedom.ts";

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

describe("Composer (on a fake DOM)", () => {
  let env: DomEnv;
  afterEach(() => env.restore());

  function composer(upload: (name: string) => Promise<UploadResponse>) {
    env = installFakeDom();
    const el = {
      textarea: new FakeElement("textarea"),
      chips: new FakeElement("div"),
      fileInput: new FakeElement("input"),
      attachButton: new FakeElement("button"),
      dropZone: new FakeElement("main"),
    };
    const notes: string[] = [];
    const c = new Composer(el as never, {
      ensureSession: async () => "s_1",
      upload: (_sid, file) => upload(file.name),
      trackUrl: (u) => u,
      onSubmit: () => {},
      notify: (m) => notes.push(m),
    });
    return { c, el, notes };
  }

  const attachment = (name: string): Attachment => ({ id: `a_${name}`, sessionId: "s_1", name, mime: "text/plain", size: 3, sha256: "", createdAt: 0 });

  test("a rejected send puts the text and the attachment chips back into the real composer", async () => {
    const { c, el } = composer(async (name) => ({ attachment: attachment(name) }));
    c.addFiles([new File(["abc"], "notes.txt", { type: "text/plain" })]);
    await flush();
    c.setText("please read this");
    const check = c.check();
    expect(check.ok && check.attachments.map((a) => a.name)).toEqual(["notes.txt"]);
    const out = await sendDraft(c, pending, apiDeps(new MemStore(), new ApiHttpError(413, "too_large", "too big")));
    expect(out.kind).toBe("rejected");
    expect(el.textarea.value).toBe("please read this");
    expect(el.chips.textContent).toContain("notes.txt");
    const again = c.check();
    expect(again.ok && again.attachments.map((a) => a.id)).toEqual(["a_notes.txt"]);
  });

  test("a failed upload blocks sending (it is not silently dropped) and can be retried", async () => {
    let fail = true;
    const { c, el } = composer(async (name) => {
      if (fail) throw new Error("Upload failed: network error");
      return { attachment: attachment(name) };
    });
    c.addFiles([new File(["abc"], "a.txt", { type: "text/plain" })]);
    c.setText("hi");
    await flush();
    const blocked = c.check();
    expect(blocked.ok).toBe(false);
    expect(!blocked.ok && blocked.reason).toBe("failed");
    expect(!blocked.ok && blocked.message).toContain("a.txt");
    fail = false;
    const retry = el.chips.querySelectorAll("button").find((b) => b.textContent === "Retry")!;
    retry.click();
    await flush();
    const okNow = c.check();
    expect(okNow.ok && okNow.attachments.map((a) => a.name)).toEqual(["a.txt"]);
  });

  test("chip buttons are type=button so they never submit the surrounding composer form", async () => {
    const { c, el } = composer(async () => {
      throw new Error("x");
    });
    c.addFiles([new File(["abc"], "a.txt", { type: "text/plain" })]);
    await flush();
    const buttons = el.chips.querySelectorAll("button");
    expect(buttons.length).toBe(2); // Retry + Remove
    for (const b of buttons) expect(b.getAttribute("type")).toBe("button");
  });
});
