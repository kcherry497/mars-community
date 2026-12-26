import { describe, expect, test } from "bun:test";
import { LIMITS, type Attachment, type UploadResponse } from "@ia/shared";
import {
  decodeDataUri,
  Draft,
  extOf,
  formatBytes,
  mergeDraft,
  mimeForFile,
  nameWithExt,
  pastedTextAction,
  pasteFileName,
  safeFileName,
  sendCheck,
  uploadRejection,
  utf8Length,
  type DraftChip,
  type LocalFile,
} from "../src/lib/composer";
import { ApiHttpError } from "../src/lib/errors";
import { MemoryStore } from "../src/lib/kv";
import { sendDraft, type SendDeps } from "../src/lib/send";

describe("paste decisions (ported)", () => {
  test("text at the limit stays inline; one byte over uploads", () => {
    const limit = LIMITS.inlinePasteMaxBytes;
    expect(pastedTextAction("a".repeat(limit))).toBe("inline");
    expect(pastedTextAction("a".repeat(limit + 1))).toBe("upload");
  });

  test("threshold counts UTF-8 bytes, not characters", () => {
    expect(utf8Length("€")).toBe(3);
    const chars = Math.floor(LIMITS.inlinePasteMaxBytes / 3) + 1;
    expect(pastedTextAction("€".repeat(chars))).toBe("upload");
  });

  test("paste file names carry a timestamp and extension", () => {
    expect(pasteFileName("png", new Date("2026-12-19T12:34:56.789Z"))).toBe("paste-2026-12-19T12-34-56-789.png");
  });

  test("upload pre-check", () => {
    expect(uploadRejection({ mime: "image/png", size: 10 })).toBeNull();
    expect(uploadRejection({ mime: "image/heic", size: 10 })).toBeNull();
    expect(uploadRejection({ mime: "application/octet-stream", size: null })).toBeNull();
    expect(uploadRejection({ mime: "text/markdown", size: 10 })).toBeNull();
    expect(uploadRejection({ mime: "application/zip", size: 10 })).toContain("Unsupported");
    expect(uploadRejection({ mime: "image/png", size: LIMITS.maxUploadBytes + 1 })).toContain("larger");
  });
});

describe("file naming and types", () => {
  test("mime from the picker wins; otherwise from the extension", () => {
    expect(mimeForFile("IMG_0001.HEIC", null)).toBe("image/heic");
    expect(mimeForFile("x.heif", "image/heif")).toBe("image/heic");
    expect(mimeForFile("doc.pdf", "application/octet-stream")).toBe("application/pdf");
    expect(mimeForFile("notes.md", "")).toBe("text/plain");
    expect(mimeForFile("a.jpg", "image/jpeg; q=1")).toBe("image/jpeg");
    expect(mimeForFile("blob", null)).toBe("application/octet-stream");
    expect(extOf("a.b.PNG")).toBe("png");
  });

  test("safeFileName strips path separators and control characters", () => {
    expect(safeFileName("../../etc/passwd")).toBe("_.._etc_passwd");
    expect(safeFileName("a\u0000b\nc.png")).toBe("abc.png");
    expect(safeFileName("...")).toBe("file");
    expect(safeFileName("x".repeat(300) + ".png").length).toBeLessThanOrEqual(120);
  });

  test("nameWithExt fixes a mismatched extension only", () => {
    expect(nameWithExt("IMG_1.HEIC", "image/jpeg")).toBe("IMG_1.jpg");
    expect(nameWithExt("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
    expect(nameWithExt("paste", "image/png")).toBe("paste.png");
    expect(nameWithExt("x.bin", "application/zip")).toBe("x.bin");
  });

  test("formatBytes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(25 * 1024 * 1024)).toBe("25.0 MB");
  });

  test("decodeDataUri decodes the clipboard image format", () => {
    const d = decodeDataUri("data:image/png;base64,iVBORw0KGgo=");
    expect(d?.mime).toBe("image/png");
    expect(Array.from(d!.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(decodeDataUri("data:text/plain,hello")).toBeNull(); // not base64
    expect(decodeDataUri("http://x/y.png")).toBeNull();
    expect(decodeDataUri("data:image/png;base64,***")).toBeNull();
  });
});

const att = (id: string): Attachment => ({ id, sessionId: "s_1", name: `${id}.png`, mime: "image/png", size: 1, sha256: "", createdAt: 0 });
const chip = (state: DraftChip["state"], id: string): DraftChip => ({ state, attachment: state === "ready" ? att(id) : null, file: { name: `${id}.png` } });

describe("sendCheck / mergeDraft (ported)", () => {
  test("sends text and ready attachments in order", () => {
    const r = sendCheck("hi", [chip("ready", "a"), chip("ready", "b")]);
    expect(r.ok && r.attachments.map((a) => a.id)).toEqual(["a", "b"]);
  });

  test("a failed upload blocks the send and names the file", () => {
    const r = sendCheck("hi", [chip("ready", "a"), chip("error", "b")]);
    expect(!r.ok && r.reason).toBe("failed");
    expect(!r.ok && r.message).toContain("b.png");
  });

  test("uploads in progress and empty drafts are not sendable", () => {
    expect(sendCheck("hi", [chip("uploading", "a")]).ok).toBe(false);
    const empty = sendCheck("   ", []);
    expect(!empty.ok && empty.reason).toBe("empty");
    expect(sendCheck("", [chip("ready", "a")]).ok).toBe(true);
  });

  test("merge keeps newer text and chips after the restored ones", () => {
    expect(mergeDraft({ text: "old", chips: [1] }, { text: "new", chips: [1, 2] })).toEqual({ text: "old\nnew", chips: [1, 2] });
  });
});

// ---------- Draft (the phone's composer state) ----------

const file = (name: string, mime = "image/png"): LocalFile => ({ uri: `file:///cache/${name}`, name, mime, size: 4 });

function draft(upload: (f: LocalFile) => Promise<UploadResponse>) {
  const notes: string[] = [];
  let k = 0;
  const sessions: string[] = [];
  const d = new Draft({
    ensureSession: async () => {
      sessions.push("s_1");
      return "s_1";
    },
    upload: (_sid, f, onProgress) => {
      onProgress(0.5);
      return upload(f);
    },
    notify: (m) => notes.push(m),
    newKey: () => `k${++k}`,
  });
  return { d, notes, sessions };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const uploaded = (f: LocalFile): UploadResponse => ({ attachment: { ...att(`a_${f.name}`), name: f.name } });

const rejectDeps = (err: ApiHttpError | null): SendDeps => ({
  store: new MemoryStore(),
  sleep: async () => {},
  isRetryable: (e) => e instanceof ApiHttpError && (e.isNetwork || e.status >= 500),
  submit: async () => {
    if (err) throw err;
    return { run: { id: "r_1" }, deduplicated: false } as never;
  },
});

describe("Draft", () => {
  test("files upload as soon as they are added (chat created on demand) and become sendable", async () => {
    const { d, sessions } = draft(async (f) => uploaded(f));
    d.addFiles([file("a.png")]);
    expect(d.uploading).toBe(true);
    expect(d.check().ok).toBe(false);
    await flush();
    expect(sessions).toEqual(["s_1"]);
    expect(d.chips[0]?.state).toBe("ready");
    const c = d.check();
    expect(c.ok && c.attachments.map((a) => a.name)).toEqual(["a.png"]);
    expect(d.localUriFor("a_a.png")).toBe("file:///cache/a.png");
  });

  test("unsupported types are refused with a note and never uploaded", async () => {
    let calls = 0;
    const { d, notes } = draft(async (f) => {
      calls++;
      return uploaded(f);
    });
    d.addFiles([file("x.zip", "application/zip")]);
    await flush();
    expect(calls).toBe(0);
    expect(d.chips.length).toBe(0);
    expect(notes[0]).toContain("Unsupported");
  });

  test("a failed upload blocks sending and can be retried", async () => {
    let fail = true;
    const { d } = draft(async (f) => {
      if (fail) throw new Error("Upload failed: network error");
      return uploaded(f);
    });
    d.addFiles([file("a.txt", "text/plain")]);
    d.setText("hi");
    await flush();
    const blocked = d.check();
    expect(!blocked.ok && blocked.reason).toBe("failed");
    fail = false;
    d.retry(d.chips[0]!.key);
    await flush();
    const ok = d.check();
    expect(ok.ok && ok.attachments.map((a) => a.name)).toEqual(["a.txt"]);
  });

  test("a rejected send puts text AND chips back (sendDraft integration)", async () => {
    const { d } = draft(async (f) => uploaded(f));
    d.addFiles([file("notes.txt", "text/plain")]);
    await flush();
    d.setText("please read this");
    const out = await sendDraft(d, { sessionId: "s_1", payload: { clientRequestId: "x", text: "please read this" } }, rejectDeps(new ApiHttpError(413, "too_large", "too big")));
    expect(out.kind).toBe("rejected");
    expect(d.text).toBe("please read this");
    const again = d.check();
    expect(again.ok && again.attachments.map((a) => a.id)).toEqual(["a_notes.txt"]);
  });

  test("restore matches chips by key even after progress updates replaced them", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { d } = draft(async (f) => {
      await gate;
      return uploaded(f);
    });
    d.addFiles([file("a.png")]);
    const saved = d.snapshot();
    release();
    await flush();
    d.restore(saved); // the live chip (same key, new object) must not be duplicated
    expect(d.chips.length).toBe(1);
  });

  test("long pasted text becomes a staged .txt attachment; short text is inline", async () => {
    const { d, notes } = draft(async (f) => uploaded(f));
    d.pasteText("short", () => file("never.txt", "text/plain"));
    expect(d.text).toBe("short");
    d.pasteText("x".repeat(LIMITS.inlinePasteMaxBytes + 1), (_t, name) => file(name, "text/plain"));
    expect(d.chips[0]?.file.name).toMatch(/^paste-.*\.txt$/);
    expect(notes[0]).toContain("attached as a text file");
    expect(d.text).toBe("short");
  });
});
