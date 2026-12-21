// Gateway configuration from environment variables. Never log the returned object (it may hold a password).
import { resolve } from "node:path";
import { LIMITS, type ModelInfo, type ModelRef } from "@ia/shared";

export interface GatewayConfig {
  port: number;
  host: string;
  dataDir: string;
  workspace: string;
  dbPath: string;
  opencodeUrl: string;
  opencodePassword?: string;
  allowlist: string[];
  models: ModelInfo[];
  defaultModel: ModelRef | null;
  maxJsonBodyBytes: number;
  maxUploadBytes: number;
  /** Runs active at once across all sessions (IA_MAX_ACTIVE_RUNS); one more answers 429 server_busy. */
  maxActiveRuns: number;
  /** User submits per rolling 24 hours (IA_MAX_RUNS_PER_DAY); corrective attempts do not count. Over it: 429 daily_limit. */
  maxRunsPerDay: number;
  /** Bytes allowed under workspace/sessions (IA_WORKSPACE_QUOTA_BYTES); an upload past it answers 507 storage_full. */
  workspaceQuotaBytes: number;
  /** Ollama base URL probed by /v1/ready for checks.vision (IA_OLLAMA_URL). */
  ollamaUrl: string;
  /** Model describe_image uses; checks.vision is true only when Ollama lists it (IA_VISION_MODEL). */
  visionModel: string;
}

const DEFAULT_ALLOWLIST = "127.0.0.0/8,::1";

export const DEFAULT_LIMITS = {
  maxActiveRuns: 2,
  maxRunsPerDay: 300,
  workspaceQuotaBytes: 20 * 1024 ** 3,
} as const;
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
export const DEFAULT_VISION_MODEL = "qwythos-9b:latest";

/** A whole number >= 1; unset or blank means the default. Anything else stops startup rather than run unbounded. */
function parseLimit(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a whole number of at least 1`);
  return value;
}

function parseHttpUrl(raw: string | undefined, name: string, fallback: string): string {
  const value = raw?.trim() || fallback;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an http(s) URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${name} must be an http(s) URL`);
  return value.replace(/\/+$/, "");
}

export function parseModelRef(value: string): ModelRef | null {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { providerID: value.slice(0, slash), modelID: value.slice(slash + 1) };
}

function parseModels(raw: string | undefined): ModelInfo[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("IA_MODELS must be a JSON array");
  return parsed.map((m, i): ModelInfo => {
    const o = m as Record<string, unknown>;
    if (typeof o.providerID !== "string" || typeof o.modelID !== "string") {
      throw new Error(`IA_MODELS[${i}] needs providerID and modelID strings`);
    }
    return {
      providerID: o.providerID,
      modelID: o.modelID,
      name: typeof o.name === "string" ? o.name : o.modelID,
      vision: o.vision === true,
    };
  });
}

function parsePort(raw: string | undefined): number {
  const port = Number(raw ?? "8811");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("IA_PORT must be 0-65535");
  return port;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): GatewayConfig {
  const dataDir = resolve(env.IA_DATA_DIR ?? "data");
  const models = parseModels(env.IA_MODELS);
  const defaultModel = env.IA_DEFAULT_MODEL ? parseModelRef(env.IA_DEFAULT_MODEL) : (models[0] ?? null);
  if (env.IA_DEFAULT_MODEL && !defaultModel) throw new Error("IA_DEFAULT_MODEL must look like provider/model");
  return {
    port: parsePort(env.IA_PORT),
    host: env.IA_HOST ?? "0.0.0.0",
    dataDir,
    workspace: resolve(env.IA_WORKSPACE ?? resolve(dataDir, "workspace")),
    dbPath: resolve(dataDir, "gateway.db"),
    opencodeUrl: env.IA_OPENCODE_URL ?? "http://127.0.0.1:4096",
    opencodePassword: env.IA_OPENCODE_PASSWORD || undefined,
    allowlist: (env.IA_ALLOWLIST ?? DEFAULT_ALLOWLIST).split(",").map((s) => s.trim()).filter(Boolean),
    models,
    defaultModel: defaultModel ? { providerID: defaultModel.providerID, modelID: defaultModel.modelID } : null,
    maxJsonBodyBytes: LIMITS.maxJsonBodyBytes,
    maxUploadBytes: LIMITS.maxUploadBytes,
    maxActiveRuns: parseLimit(env.IA_MAX_ACTIVE_RUNS, "IA_MAX_ACTIVE_RUNS", DEFAULT_LIMITS.maxActiveRuns),
    maxRunsPerDay: parseLimit(env.IA_MAX_RUNS_PER_DAY, "IA_MAX_RUNS_PER_DAY", DEFAULT_LIMITS.maxRunsPerDay),
    workspaceQuotaBytes: parseLimit(env.IA_WORKSPACE_QUOTA_BYTES, "IA_WORKSPACE_QUOTA_BYTES", DEFAULT_LIMITS.workspaceQuotaBytes),
    ollamaUrl: parseHttpUrl(env.IA_OLLAMA_URL, "IA_OLLAMA_URL", DEFAULT_OLLAMA_URL),
    visionModel: env.IA_VISION_MODEL?.trim() || DEFAULT_VISION_MODEL,
  };
}
