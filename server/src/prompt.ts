// Builds harness prompt parts for a user turn (docs/API.md "Prompt construction").
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Attachment } from "@ia/shared";
import type { PromptPart } from "./opencode/types.ts";
import { inputsDir } from "./uploads.ts";

export const CORRECTIVE_PROMPT =
  "Your previous attempt was interrupted because it repeated without useful progress. Use the verified checkpoint and completed tool results. Briefly identify what is established, choose a different next action, and do not repeat failed actions unless new evidence justifies them.";

export function attachmentNote(sessionId: string, attachments: readonly Attachment[]): string {
  const lines = attachments.map((a) => `- inputs/${a.name} (${a.mime}, ${a.size} bytes)`);
  return [
    `[Attached files — session folder sessions/${sessionId}/]`,
    ...lines,
    `Inspect attached images directly when visible. Otherwise use describe_image. Use read_text for documents, spreadsheets and PDFs, including scanned PDFs. Save any files you create under sessions/${sessionId}/outputs/.`,
  ].join("\n");
}

/** Tells the model where its session folder is, and how to reference files in other chats, even when nothing is attached. */
export function sessionSystemPrompt(sessionId: string): string {
  return [
    `This conversation's files live in sessions/${sessionId}/ (inputs/ for uploads).`,
    "Read text files and PDFs there with the read_text tool and inspect attached images directly when visible. Use describe_image for images available only by path.",
    "When the signed-in user references another MARS chat by session ID or file path, you may list and read files there.",
    `Save any files you create under sessions/${sessionId}/outputs/.`,
  ].join(" ");
}

export function buildPromptParts(opts: {
  workspace: string;
  sessionId: string;
  text: string;
  attachments: readonly Attachment[];
  vision: boolean;
}): PromptPart[] {
  const { sessionId, attachments } = opts;
  const note = attachments.length ? attachmentNote(sessionId, attachments) : "";
  const text = [opts.text, note].filter(Boolean).join("\n\n");
  const parts: PromptPart[] = [{ type: "text", text }];
  if (opts.vision) {
    for (const a of attachments) {
      if (!a.mime.startsWith("image/")) continue;
      const url = pathToFileURL(join(inputsDir(opts.workspace, sessionId), a.name)).href;
      parts.push({ type: "file", mime: a.mime, url, filename: a.name });
    }
  }
  return parts;
}
