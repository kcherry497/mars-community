import type { ToolsConfig } from "./config.ts";
import { ToolError } from "./errors.ts";
import { decodeImage, encodeImage, fitLongSide, readImageFile } from "./images.ts";
import { resolveInput } from "./paths.ts";
import { serialQueue } from "./queue.ts";

const MAX_SIDE = 1600;
const TIMEOUT_MS = 120_000;
const DEFAULT_QUESTION = "Describe this image in detail, including any visible text.";

/**
 * One describe_image job at a time per process, covering the file read, decode,
 * downscale and re-encode as well as the Ollama request, so concurrent calls never
 * hold several decoded bitmaps at once.
 */
const enqueue = serialQueue();

/** Re-encode only when needed: downscaled, or not already PNG/JPEG. */
async function imageForModel(absPath: string): Promise<string> {
  const { mime, bytes } = await readImageFile(absPath);
  const image = await decodeImage(mime, bytes);
  const resized = fitLongSide(image, MAX_SIDE);
  if (!resized && (mime === "image/png" || mime === "image/jpeg")) return Buffer.from(bytes).toString("base64");
  const format = mime === "image/png" || mime === "image/gif" ? "png" : "jpeg";
  return (await encodeImage(image, format, 88)).toString("base64");
}

export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*<\/think>/, "").trim();
}

interface OllamaChatResponse {
  message?: { content?: string };
  error?: string;
}

async function askOllama(cfg: ToolsConfig, question: string, imageB64: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${cfg.ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: cfg.visionModel,
        stream: false,
        think: false,
        messages: [{ role: "user", content: question, images: [imageB64] }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    throw new ToolError(timedOut ? "vision model timed out after 120 s" : "vision model is unreachable");
  }
  const body = (await res.json().catch(() => ({}))) as OllamaChatResponse;
  if (!res.ok) throw new ToolError(`vision model error (HTTP ${res.status}): ${(body.error ?? "").slice(0, 200)}`);
  const answer = stripThinking(body.message?.content ?? "");
  if (!answer) throw new ToolError("vision model returned an empty answer");
  return answer;
}

export async function describeImage(cfg: ToolsConfig, path: string, question?: string): Promise<string> {
  const file = await resolveInput(cfg, path);
  return enqueue(async () => askOllama(cfg, question?.trim() || DEFAULT_QUESTION, await imageForModel(file.abs)));
}
