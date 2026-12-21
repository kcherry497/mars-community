// Live probe of an OpenCode harness: reachable, pinned version, at least one allowed model served.
// CLI: bun scripts/probe-opencode.ts --url http://127.0.0.1:4096 --dir /path [--model provider/model ...]
// Password is read from OPENCODE_SERVER_PASSWORD (never from argv) and never printed.
import { parseArgs } from "node:util";
import { createOpenCodeHarness, type AllowedModel } from "../server/src/opencode/client.ts";
import type { Harness } from "../server/src/opencode/types.ts";

export const PINNED_OPENCODE_VERSION = "1.19.6";

export interface ProbeResult {
  ok: boolean;
  checks: Record<string, boolean>;
  version?: string;
}

export async function probeHarness(h: Harness): Promise<ProbeResult> {
  const checks: Record<string, boolean> = { health: false, version: false, models: false };
  let version: string | undefined;
  try {
    const health = await h.health();
    checks.health = health.healthy;
    version = health.version;
    checks.version = version === PINNED_OPENCODE_VERSION;
  } catch {
    // unreachable: health stays false
  }
  try {
    checks.models = (await h.listModels()).length > 0;
  } catch {
    // models stays false
  }
  const result: ProbeResult = { ok: Object.values(checks).every(Boolean), checks };
  if (version !== undefined) result.version = version;
  return result;
}

function parseModel(spec: string): AllowedModel {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) throw new Error(`model must be provider/model: ${spec}`);
  return { providerID: spec.slice(0, slash), modelID: spec.slice(slash + 1) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: "http://127.0.0.1:4096" },
      dir: { type: "string", default: process.env.IA_WORKSPACE ?? process.cwd() },
      model: { type: "string", multiple: true, default: [] },
    },
  });
  const harness = createOpenCodeHarness({
    baseUrl: values.url,
    directory: values.dir,
    password: process.env.OPENCODE_SERVER_PASSWORD || undefined,
    allowedModels: values.model.map(parseModel),
  });
  const result = await probeHarness(harness);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.main) await main();
