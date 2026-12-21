import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serialQueue } from "../../tools/src/queue.ts";
import type { PromptPart } from "./opencode/types.ts";

export const ATTACHMENT_PROCESSOR = { providerID: "oathbreaker", modelID: "oathbreaker-glm-5.3-flash" };
const enqueue = serialQueue();
const execute = promisify(execFile);
export async function prepareImageParts(workspace: string, sid: string, parts: PromptPart[]): Promise<PromptPart[]> {
  for (const part of parts) {
    if (part.type !== "file" || part.mime !== "image/heic" || !part.url) continue;
    const file = await realpath(fileURLToPath(part.url));
    if (!file.startsWith(join(await realpath(workspace), "sessions", sid, "inputs") + sep)) throw new Error("invalid photo path");
    const { stdout } = await enqueue(() => execute(process.execPath, [join(import.meta.dir, "../../tools/src/transport-jpeg.ts"), file], {
      encoding: "buffer", env: { PATH: "/usr/bin:/bin" }, timeout: 30000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
    }));
    part.url = "data:image/jpeg;base64," + stdout.toString("base64");
    part.mime = "image/jpeg";
    part.filename = (part.filename ?? "photo").replace(/\.(heif|heic)$/i, "") + ".jpg";
  }
  return parts;
}
