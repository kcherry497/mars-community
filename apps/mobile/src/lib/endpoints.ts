// Endpoint list, ordering, path naming and the reachability probe.
export const DEFAULT_ENDPOINTS: readonly string[] = [];

/** Short connect timeout per endpoint while choosing a path. */
export const CONNECT_TIMEOUT_MS = 3000;

/**
 * Extra LAN attempts while the iOS Local Network prompt may be on screen. The
 * first request to a LAN address can fail before the user answers it; these
 * retries give them time. Only used until a LAN request has worked once.
 */
export const LOCAL_NETWORK_RETRY_DELAYS_MS: readonly number[] = [1500, 3000, 6000];

export type PathKind = "tailscale" | "lan" | "other";

/** "http://host:port" without a trailing slash, or null if it is not an http(s) URL with a host. */
export function normalizeEndpoint(raw: string): string | null {
  const s = raw.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (!u.hostname || u.username || u.password) return null;
    if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function hostOf(base: string): string {
  try {
    return new URL(base).hostname;
  } catch {
    return base;
  }
}

function ipv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number) as [number, number, number, number];
  return parts.every((n) => n >= 0 && n <= 255) ? parts : null;
}

/** Tailscale (MagicDNS name or 100.64.0.0/10), home network (RFC 1918, link-local, .local) or other. */
export function pathKind(base: string): PathKind {
  const host = hostOf(base).toLowerCase();
  if (host.endsWith(".ts.net")) return "tailscale";
  if (host.endsWith(".local")) return "lan";
  const ip = ipv4(host);
  if (!ip) return "other";
  const [a, b] = ip;
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return "lan";
  return "other";
}

export function pathLabel(kind: PathKind): string {
  return kind === "tailscale" ? "Tailscale" : kind === "lan" ? "home Wi-Fi" : "custom address";
}

/**
 * Prefer fresh Tailscale endpoints. Within each group, prefer the last success.
 * Recently failed addresses come last in configured order.
 */
export function orderEndpoints(all: readonly string[], lastGood: string | null, demoted: readonly string[] = []): string[] {
  const unique = [...new Set(all)];
  const down = new Set(demoted);
  const fresh = unique.filter((e) => !down.has(e));
  const stale = unique.filter((e) => down.has(e));
  if (lastGood && fresh.includes(lastGood)) {
    fresh.splice(fresh.indexOf(lastGood), 1);
    fresh.unshift(lastGood);
  }
  // Prefer the private tunnel on each selection, even after a successful LAN session.
  return [...fresh.filter((e) => pathKind(e) === "tailscale"), ...fresh.filter((e) => pathKind(e) !== "tailscale"), ...stale];
}

// ---------- Probe ----------

export interface ProbeResponse {
  ok: boolean;
  status: number;
}

export type ProbeFetch = (url: string, init: { method: string; signal: AbortSignal }) => Promise<ProbeResponse>;

export type ProbeReason = "timeout" | "network" | "forbidden" | "http";

export interface ProbeFailure {
  base: string;
  kind: PathKind;
  reason: ProbeReason;
  status?: number;
}

/** GET /v1/health (no auth) with a hard timeout. Returns null when the endpoint answered OK. */
export async function probeEndpoint(base: string, fetchImpl: ProbeFetch, timeoutMs: number = CONNECT_TIMEOUT_MS): Promise<ProbeFailure | null> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const kind = pathKind(base);
  try {
    const res = await fetchImpl(`${base}/v1/health`, { method: "GET", signal: ctl.signal });
    if (res.ok) return null;
    return { base, kind, reason: res.status === 403 ? "forbidden" : "http", status: res.status };
  } catch {
    return { base, kind, reason: timedOut ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** Plain words for one failed endpoint. */
export function describeFailure(f: ProbeFailure, timeoutMs: number = CONNECT_TIMEOUT_MS): string {
  const where = `${pathLabel(f.kind)} (${hostOf(f.base)})`;
  switch (f.reason) {
    case "timeout":
      return `${where} did not answer within ${Math.round(timeoutMs / 1000)} s.`;
    case "network":
      return `${where} could not be reached.`;
    case "forbidden":
      return `${where} refused this device's network address.`;
    case "http":
      return `${where} answered with an error (HTTP ${f.status ?? "?"}).`;
  }
}

export interface SelectDeps {
  fetchImpl: ProbeFetch;
  sleep(ms: number): Promise<void>;
  timeoutMs?: number;
  /** True until a LAN endpoint has answered once on this install (Local Network permission unproven). */
  localNetworkUnproven: boolean;
  retryDelaysMs?: readonly number[];
}

export type SelectResult =
  | { ok: true; base: string; kind: PathKind; failures: ProbeFailure[] }
  | { ok: false; failures: ProbeFailure[] };

/**
 * Tries `ordered` one at a time with a short timeout and returns the first that
 * answers. A LAN endpoint that fails while Local Network access is unproven is
 * retried after LOCAL_NETWORK_RETRY_DELAYS_MS (the iOS prompt may be showing).
 */
export async function selectEndpoint(ordered: readonly string[], deps: SelectDeps): Promise<SelectResult> {
  const failures: ProbeFailure[] = [];
  const timeoutMs = deps.timeoutMs ?? CONNECT_TIMEOUT_MS;
  for (const base of ordered) {
    let failure = await probeEndpoint(base, deps.fetchImpl, timeoutMs);
    if (failure && failure.kind === "lan" && deps.localNetworkUnproven && (failure.reason === "network" || failure.reason === "timeout")) {
      for (const delay of deps.retryDelaysMs ?? LOCAL_NETWORK_RETRY_DELAYS_MS) {
        await deps.sleep(delay);
        failure = await probeEndpoint(base, deps.fetchImpl, timeoutMs);
        if (!failure || (failure.reason !== "network" && failure.reason !== "timeout")) break;
      }
    }
    if (!failure) return { ok: true, base, kind: pathKind(base), failures };
    failures.push(failure);
  }
  return { ok: false, failures };
}

/**
 * Whether to show the Local Network help: a LAN endpoint failed at the network
 * level and LAN access has never worked on this install (prompt denied or pending).
 */
export function needsLocalNetworkHint(failures: readonly ProbeFailure[], localNetworkUnproven: boolean): boolean {
  return localNetworkUnproven && failures.some((f) => f.kind === "lan" && (f.reason === "network" || f.reason === "timeout"));
}

export const LOCAL_NETWORK_HINT =
  "If you turned off Local Network access for this app, turn it on in Settings → Privacy & Security → Local Network. Tailscale keeps working without it.";

// ---------- User-editable list (scheme stays configurable for the later HTTPS move) ----------

export const ENDPOINTS_KEY = "ia.endpoints";

/** One address per line (or comma separated); invalid lines are reported, duplicates dropped. */
export function parseEndpointList(text: string): { endpoints: string[]; invalid: string[] } {
  const endpoints: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\n,]+/)) {
    const line = raw.trim();
    if (!line) continue;
    const n = normalizeEndpoint(line);
    if (!n) invalid.push(line);
    else if (!endpoints.includes(n)) endpoints.push(n);
  }
  return { endpoints, invalid };
}

/** The saved list, or the defaults when nothing valid is saved. */
export function loadEndpoints(store: { getItem(key: string): string | null }, defaults: readonly string[] = DEFAULT_ENDPOINTS): string[] {
  try {
    const saved: unknown = JSON.parse(store.getItem(ENDPOINTS_KEY) ?? "null");
    if (Array.isArray(saved)) {
      const valid = saved.filter((e): e is string => typeof e === "string").map(normalizeEndpoint).filter((e): e is string => e !== null);
      if (valid.length > 0) return valid;
    }
  } catch {
    // fall through to defaults
  }
  return [...defaults];
}
