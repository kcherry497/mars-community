import { describe, expect, test } from "bun:test";
import { LIMITS } from "@ia/shared";
import type { Attachment } from "@ia/shared";
import { mergeDraft, pastedTextAction, pasteFileName, sendCheck, uploadRejection, utf8Length, type DraftChip } from "../src/composer.ts";

describe("paste decisions", () => {
  test("text at the limit stays inline; one byte over uploads", () => {
    const limit = LIMITS.inlinePasteMaxBytes;
    expect(pastedTextAction("a".repeat(limit))).toBe("inline");
    expect(pastedTextAction("a".repeat(limit + 1))).toBe("upload");
  });

  test("threshold counts UTF-8 bytes, not characters", () => {
    const euro = "€"; // 3 bytes
    expect(utf8Length(euro)).toBe(3);
    const chars = Math.floor(LIMITS.inlinePasteMaxBytes / 3) + 1;
    expect(chars).toBeLessThan(LIMITS.inlinePasteMaxBytes);
    expect(pastedTextAction(euro.repeat(chars))).toBe("upload");
  });

  test("paste file names carry a timestamp and extension", () => {
    expect(pasteFileName("png", new Date("2026-12-19T12:34:56.789Z"))).toBe("paste-2026-12-19T12-34-56-789.png");
  });

  test("upload pre-check", () => {
    expect(uploadRejection({ type: "image/png", size: 10 })).toBeNull();
    expect(uploadRejection({ type: "", size: 10 })).toBeNull();
    expect(uploadRejection({ type: "text/markdown", size: 10 })).toBeNull();
    expect(uploadRejection({ type: "application/zip", size: 10 })).toContain("Unsupported");
    expect(uploadRejection({ type: "image/png", size: LIMITS.maxUploadBytes + 1 })).toContain("larger");
  });
});

const att = (id: string): Attachment => ({ id, sessionId: "s_1", name: `${id}.png`, mime: "image/png", size: 1, sha256: "", createdAt: 0 });
const chip = (state: DraftChip["state"], id: string): DraftChip => ({ state, attachment: state === "ready" ? att(id) : null, file: { name: `${id}.png` } });

describe("sendCheck", () => {
  test("sends text and ready attachments in order", () => {
    const r = sendCheck("hi", [chip("ready", "a"), chip("ready", "b")]);
    expect(r.ok && r.attachments.map((a) => a.id)).toEqual(["a", "b"]);
  });

  test("a failed upload blocks the send and names the file", () => {
    const r = sendCheck("hi", [chip("ready", "a"), chip("error", "b")]);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe("failed");
    expect(!r.ok && r.message).toContain("b.png");
  });

  test("uploads in progress and empty drafts are not sendable", () => {
    expect(sendCheck("hi", [chip("uploading", "a")]).ok).toBe(false);
    const empty = sendCheck("   ", []);
    expect(!empty.ok && empty.reason).toBe("empty");
    expect(sendCheck("", [chip("ready", "a")]).ok).toBe(true);
  });
});

describe("mergeDraft", () => {
  test("restores into an empty composer exactly", () => {
    expect(mergeDraft({ text: "t", chips: [1, 2] }, { text: "", chips: [] })).toEqual({ text: "t", chips: [1, 2] });
  });

  test("keeps newer text and chips after the restored ones, without duplicates", () => {
    expect(mergeDraft({ text: "old", chips: [1] }, { text: "new", chips: [1, 2] })).toEqual({ text: "old\nnew", chips: [1, 2] });
    expect(mergeDraft({ text: "same", chips: [] }, { text: "same", chips: [] })).toEqual({ text: "same", chips: [] });
    expect(mergeDraft({ text: "", chips: [] }, { text: "typed", chips: [] })).toEqual({ text: "typed", chips: [] });
  });
});
