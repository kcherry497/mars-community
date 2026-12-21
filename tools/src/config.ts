import { realpathSync } from "node:fs";
import { join } from "node:path";

export interface ToolsConfig {
  /** realpath of IA_WORKSPACE */
  workspace: string;
  ollamaUrl: string;
  visionModel: string;
}

const FONT_DIR = join(import.meta.dir, "..", "fonts");

export const FONTS = {
  body: join(FONT_DIR, "DejaVuSans.ttf"),
  bold: join(FONT_DIR, "DejaVuSans-Bold.ttf"),
  mono: join(FONT_DIR, "DejaVuSansMono.ttf"),
} as const;

export type FontName = keyof typeof FONTS;

export function loadConfig(env: Record<string, string | undefined>): ToolsConfig {
  const root = env.IA_WORKSPACE;
  if (!root) throw new Error("IA_WORKSPACE is not set");
  return {
    workspace: realpathSync(root),
    ollamaUrl: (env.IA_OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, ""),
    visionModel: env.IA_VISION_MODEL || "qwythos-9b:latest",
  };
}
