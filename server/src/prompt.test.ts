// The text every model is given about its files (docs/API.md "Prompt construction"). ISC-153/155: it names read_text
// for text and PDF attachments and describes cross-session reads.
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { Attachment } from "@ia/shared";
import { attachmentNote, buildPromptParts, sessionSystemPrompt } from "./prompt.ts";

const SID = "s_Q7cXo2LmZ9aB4kVt1RwE";
const file = (name: string, mime: string, size: number): Attachment => ({ id: `a_${name}`, sessionId: SID, name, mime, size, sha256: "0".repeat(64), createdAt: 0 });
const NOTES = file("notes.txt", "text/plain", 120);
const SCAN = file("bill.pdf", "application/pdf", 48_211);
const PHOTO = file("photo.png", "image/png", 9_001);

describe("prompt text", () => {
  test("the system line names the session folder, read_text, describe_image and the cross-session read rule", () => {
    expect(sessionSystemPrompt(SID)).toBe(
      `This conversation's files live in sessions/${SID}/ (inputs/ for uploads). ` +
        "Read text files and PDFs there with the read_text tool and inspect attached images directly when visible. Use describe_image for images available only by path. " +
        "When the signed-in user references another MARS chat by session ID or file path, you may list and read files there. " +
        `Save any files you create under sessions/${SID}/outputs/.`,
    );
  });

  test("the attachment note lists each file and says which tool reads it", () => {
    expect(attachmentNote(SID, [NOTES, SCAN, PHOTO])).toBe(
      [
        `[Attached files — session folder sessions/${SID}/]`,
        "- inputs/notes.txt (text/plain, 120 bytes)",
        "- inputs/bill.pdf (application/pdf, 48211 bytes)",
        "- inputs/photo.png (image/png, 9001 bytes)",
        `Inspect attached images directly when visible. Otherwise use describe_image. Use read_text for documents, spreadsheets and PDFs, including scanned PDFs. Save any files you create under sessions/${SID}/outputs/.`,
      ].join("\n"),
    );
  });

  test("neither text names any session but its own", () => {
    const texts = [sessionSystemPrompt(SID), attachmentNote(SID, [NOTES])].join("\n");
    expect(texts.match(/s_[A-Za-z0-9_-]{10,}/g)!.every((id) => id === SID)).toBe(true);
  });

  test("text and PDF attachments are never inlined as file parts; a vision model gets its images only", () => {
    const opts = { workspace: "/var/lib/ws", sessionId: SID, text: "summarise these", attachments: [NOTES, SCAN, PHOTO] };
    const plain = buildPromptParts({ ...opts, vision: false });
    expect(plain).toEqual([{ type: "text", text: `summarise these\n\n${attachmentNote(SID, [NOTES, SCAN, PHOTO])}` }]);
    const vision = buildPromptParts({ ...opts, vision: true });
    expect(vision).toHaveLength(2);
    expect(vision[0]).toEqual(plain[0]!);
    expect(vision[1]).toMatchObject({ type: "file", mime: "image/png", filename: "photo.png" });
    expect(fileURLToPath(vision[1]!.url!)).toBe(`/var/lib/ws/sessions/${SID}/inputs/photo.png`);
  });

  test("without attachments the prompt is the user's text alone", () => {
    expect(buildPromptParts({ workspace: "/var/lib/ws", sessionId: SID, text: "hello", attachments: [], vision: true })).toEqual([{ type: "text", text: "hello" }]);
  });
});
