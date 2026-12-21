// ISC-65 / ISC-66: paste → send through the real Composer on the fake DOM.
// A paste event carries clipboardData; when the Composer does not prevent it, the
// test performs the browser's default action (insert at the caret, fire "input").
// Enter then submits the way app.ts submit() does: composer.check() → payload →
// sendDraft → Api.submit, and the JSON body that would go to POST /messages is captured.
// Uploads go through Api.upload with a fake XMLHttpRequest, so the multipart body is checked too.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LIMITS, type Attachment, type SubmitMessageRequest } from "@ia/shared";
import { Api } from "../src/api.ts";
import { Composer, utf8Length } from "../src/composer.ts";
import { sendDraft, type KeyValueStore, type PendingSend, type SendDeps, type SendOutcome } from "../src/send.ts";
import { FakeElement, flush, installFakeDom, type DomEnv, type FakeEvent } from "./fakedom.ts";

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

const SESSION = "s_paste";

interface SentUpload {
  method: string;
  url: string;
  headers: Record<string, string>;
  form: FormData;
}

/** Stands in for XMLHttpRequest in Api.upload: records the request and answers 201 with an attachment. */
class FakeXHR {
  static sent: SentUpload[] = [];
  readonly upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  status = 0;
  responseText = "";
  private method = "";
  private url = "";
  private readonly headers: Record<string, string> = {};
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string): void {
    this.headers[k] = v;
  }
  send(form: FormData): void {
    FakeXHR.sent.push({ method: this.method, url: this.url, headers: this.headers, form });
    const file = form.get("file") as File;
    const attachment: Attachment = { id: `a_${FakeXHR.sent.length}`, sessionId: SESSION, name: file.name, mime: "text/plain", size: file.size, sha256: "", createdAt: 0 };
    setTimeout(() => {
      this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size });
      this.status = 201;
      this.responseText = JSON.stringify({ attachment });
      this.onload?.();
    }, 0);
  }
}

interface Captured {
  path: string;
  method: string;
  body: string;
}

let env: DomEnv;
let savedXhr: unknown;
beforeEach(() => {
  env = installFakeDom();
  savedXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;
  (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;
  FakeXHR.sent = [];
});
afterEach(() => {
  env.restore();
  (globalThis as Record<string, unknown>).XMLHttpRequest = savedXhr;
});

function mount() {
  const el = {
    textarea: new FakeElement("textarea"),
    chips: new FakeElement("div"),
    fileInput: new FakeElement("input"),
    attachButton: new FakeElement("button"),
    dropZone: new FakeElement("main"),
  };
  const requests: Captured[] = [];
  const api = new Api({
    getToken: () => "tok",
    onUnauthorized: () => {},
    fetchImpl: async (path, init) => {
      requests.push({ path, method: String(init.method), body: String(init.body) });
      const run = { id: "r_1", sessionId: SESSION, status: "queued" };
      return new Response(JSON.stringify({ run, deduplicated: false }), { status: 202, headers: { "Content-Type": "application/json" } });
    },
  });
  const sendDeps: SendDeps = { submit: (sid, req) => api.submit(sid, req), isRetryable: () => false, sleep: async () => {}, store: new MemStore() };
  const uploads: File[] = [];
  const notes: string[] = [];
  const sends: Promise<SendOutcome>[] = [];
  const composer: Composer = new Composer(el as never, {
    ensureSession: async () => SESSION,
    upload: (sid, file, onProgress) => {
      uploads.push(file);
      return api.upload(sid, file, onProgress);
    },
    trackUrl: (u) => u,
    onSubmit: () => sends.push(submit()),
    notify: (m) => notes.push(m),
  });
  // Same payload construction as app.ts submit().
  async function submit(): Promise<SendOutcome> {
    const check = composer.check();
    if (!check.ok) throw new Error(`draft not sendable: ${check.reason}`);
    const pending: PendingSend = {
      sessionId: SESSION,
      payload: {
        clientRequestId: "req-paste",
        text: check.text,
        ...(check.attachments.length ? { attachmentIds: check.attachments.map((a) => a.id) } : {}),
      },
    };
    return sendDraft(composer, pending, sendDeps);
  }
  /** Presses Enter in the textarea and waits for the send to finish; returns the submitted body. */
  async function pressEnter(): Promise<SubmitMessageRequest> {
    const before = requests.length;
    const ev = el.textarea.dispatch("keydown", { key: "Enter", shiftKey: false, isComposing: false });
    expect(ev.defaultPrevented).toBe(true);
    const outcome = await sends.at(-1);
    expect(outcome?.kind).toBe("accepted");
    expect(requests.length).toBe(before + 1);
    const req = requests.at(-1)!;
    expect({ method: req.method, path: req.path }).toEqual({ method: "POST", path: `/v1/sessions/${SESSION}/messages` });
    return JSON.parse(req.body) as SubmitMessageRequest;
  }
  return { el, uploads, notes, requests, pressEnter };
}

/** A browser paste: listeners run first; unless one prevents it, the text is inserted at the caret and "input" fires. */
function paste(textarea: FakeElement, text: string): FakeEvent {
  const clipboardData = {
    types: ["text/plain"],
    items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  };
  const ev = textarea.dispatch("paste", { clipboardData });
  if (!ev.defaultPrevented) {
    textarea.value += text; // caret at the end
    textarea.dispatch("input");
  }
  return ev;
}

const bytes = (s: string): Buffer => Buffer.from(s, "utf8");

// No "\r": a textarea normalises CRLF to LF on insertion, so CR can never reach the inline path.
const TRICKY = [
  "  leading spaces, then trailing spaces   ",
  "",
  "\ttab-indented line\t",
  "unicode: café naïve — “quotes” ≥ Ω 中文 Привет שלום",
  "emoji: 😀 👍🏽 👨‍👩‍👧 🏳️‍🌈",
  "invisible: zero\u200Bwidth, nbsp\u00A0here, bom\uFEFF, combining e\u0301",
  "",
  "",
  "trailing blank lines follow   ",
  "",
  "",
].join("\n");

/**
 * Text of exactly n UTF-8 bytes: leading blank line and indent, multi-byte lines with
 * trailing spaces, and trailing spaces + blank lines at the very end.
 */
function textOfBytes(n: number, lineEnd = "\n"): string {
  const head = `${lineEnd}  `;
  const tail = `   ${lineEnd}${lineEnd}`;
  const unit = `ünïcödé € 😀 line with trailing spaces   ${lineEnd}`;
  let s = head;
  while (utf8Length(s) + utf8Length(unit) + utf8Length(tail) <= n) s += unit;
  s += "a".repeat(n - utf8Length(s) - utf8Length(tail)) + tail;
  expect(utf8Length(s)).toBe(n);
  expect(s.trim().length).toBeLessThan(s.length);
  return s;
}

describe("ISC-65: pasted text is submitted verbatim", () => {
  test("newlines, tabs, unicode, emoji, invisible characters and trailing whitespace reach POST /messages byte-identical", async () => {
    const { el, uploads, notes, pressEnter } = mount();
    const ev = paste(el.textarea, TRICKY);
    expect(ev.defaultPrevented).toBe(false); // small text paste: the browser inserts it
    expect(el.textarea.value).toBe(TRICKY);
    const body = await pressEnter();
    expect(body).toEqual({ clientRequestId: "req-paste", text: TRICKY });
    expect(bytes(body.text).equals(bytes(TRICKY))).toBe(true);
    expect(uploads).toEqual([]);
    expect(notes).toEqual([]);
    expect(el.textarea.value).toBe(""); // accepted: the composer is cleared
  });

  test("a paste after typed text is submitted as typed text + pasted text, unchanged", async () => {
    const { el, pressEnter } = mount();
    el.textarea.value = "Summarise this:\n";
    paste(el.textarea, TRICKY);
    const body = await pressEnter();
    expect(bytes(body.text).equals(bytes(`Summarise this:\n${TRICKY}`))).toBe(true);
  });

  test("a paste of exactly the inline limit (multi-byte) stays inline and is submitted byte-identical", async () => {
    const { el, uploads, pressEnter } = mount();
    const atLimit = textOfBytes(LIMITS.inlinePasteMaxBytes);
    expect(paste(el.textarea, atLimit).defaultPrevented).toBe(false);
    await flush();
    expect(uploads).toEqual([]);
    const body = await pressEnter();
    expect(utf8Length(body.text)).toBe(LIMITS.inlinePasteMaxBytes);
    expect(bytes(body.text).equals(bytes(atLimit))).toBe(true);
  });
});

describe("ISC-66: a paste over 20 KB becomes an uploaded text attachment", () => {
  const PASTE_NAME = /^paste-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}\.txt$/;

  async function pasteLarge(text: string, typed = "") {
    const m = mount();
    m.el.textarea.value = typed;
    const ev = paste(m.el.textarea, text);
    expect(ev.defaultPrevented).toBe(true);
    expect(m.el.textarea.value).toBe(typed); // the pasted text never lands in the composer
    await flush();
    expect(m.uploads.length).toBe(1);
    const file = m.uploads[0]!;
    expect(file.name).toMatch(PASTE_NAME);
    expect(file.type.split(";")[0]).toBe("text/plain"); // Bun's File appends ";charset=utf-8", browsers do not
    expect(file.size).toBe(utf8Length(text));
    expect(bytes(await file.text()).equals(bytes(text))).toBe(true);
    expect(Buffer.from(await file.arrayBuffer()).equals(bytes(text))).toBe(true);
    // The same bytes go out as the multipart "file" field of POST /uploads.
    expect(FakeXHR.sent.length).toBe(1);
    const sent = FakeXHR.sent[0]!;
    expect({ method: sent.method, url: sent.url, auth: sent.headers.Authorization }).toEqual({
      method: "POST",
      url: `/v1/sessions/${SESSION}/uploads`,
      auth: "Bearer tok",
    });
    // Serialise the FormData as a request body and parse it back: that is the multipart the gateway receives.
    const wire = await new Request("http://gateway.test/", { method: "POST", body: sent.form }).formData();
    expect([...wire.keys()]).toEqual(["file"]);
    const part = wire.get("file") as File;
    expect(part.name).toBe(file.name);
    expect(part.type.split(";")[0]).toBe("text/plain");
    expect(Buffer.from(await part.arrayBuffer()).equals(bytes(text))).toBe(true);
    expect(m.notes).toEqual([expect.stringContaining("attached as a text file")]);
    expect(m.el.chips.textContent).toContain(file.name);
    expect(m.el.textarea.value).toBe(typed);
    return { ...m, file };
  }

  test("one byte over the limit: uploaded as paste-*.txt with the exact content; the textarea stays empty", async () => {
    const text = textOfBytes(LIMITS.inlinePasteMaxBytes + 1);
    const { pressEnter, el } = await pasteLarge(text);
    const body = await pressEnter();
    expect(body).toEqual({ clientRequestId: "req-paste", text: "", attachmentIds: ["a_1"] });
    expect(el.textarea.value).toBe("");
  });

  test("a 64 KB CRLF log with unicode is uploaded byte-for-byte; typed text is untouched and sent alongside", async () => {
    const text = textOfBytes(64 * 1024, "\r\n");
    expect(text).toContain("\r\n");
    const { pressEnter, requests } = await pasteLarge(text, "Please review the attached log.");
    const body = await pressEnter();
    expect(body).toEqual({ clientRequestId: "req-paste", text: "Please review the attached log.", attachmentIds: ["a_1"] });
    expect(requests.at(-1)!.body.length).toBeLessThan(200); // the paste is not inlined in the message
  });
});
