import { ApiHttpError } from "./errors";
import {
  CONNECT_TIMEOUT_MS,
  describeFailure,
  hostOf,
  needsLocalNetworkHint,
  orderEndpoints,
  pathLabel,
  probeEndpoint,
  selectEndpoint,
  type PathKind,
  type ProbeFetch,
} from "./endpoints";
import type { KeyValueStore } from "./kv";

export const LAST_GOOD_KEY = "ia.endpoint.lastGood";
export const LAN_PROVEN_KEY = "ia.endpoint.lanProven";
/** An endpoint that failed a live request is tried last for this long. */
export const DEMOTE_MS = 60_000;

export type ConnectionState = "idle" | "connecting" | "connected" | "offline";

export interface ConnectionStatus {
  state: ConnectionState;
  base: string | null;
  kind: PathKind | null;
  /** Most recent failure in plain words; kept after recovery so the user can see what happened. */
  lastError: string | null;
  lastErrorAt: number | null;
  /** Show the Settings → Local Network explanation. */
  localNetworkHint: boolean;
}

export interface ConnectionDeps {
  endpoints(): readonly string[];
  fetchImpl: ProbeFetch;
  store: KeyValueStore;
  sleep(ms: number): Promise<void>;
  now(): number;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
}

/** The slice of Connection the API client needs. */
export interface EndpointSource {
  base(): Promise<string>;
  reportFailure(base: string): void;
}

/**
 * Owns "which server address are we using": ordered failover with a short
 * connect timeout, last-good memory (persisted), demotion of an address that
 * just failed, and the status shown on the connection line.
 */
export class Connection implements EndpointSource {
  private value: ConnectionStatus = { state: "idle", base: null, kind: null, lastError: null, lastErrorAt: null, localNetworkHint: false };
  private selecting: Promise<string> | null = null;
  private readonly demotedAt = new Map<string, number>();
  private readonly listeners = new Set<(s: ConnectionStatus) => void>();

  constructor(private readonly deps: ConnectionDeps) {}

  get status(): ConnectionStatus {
    return this.value;
  }

  subscribe(fn: (s: ConnectionStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<ConnectionStatus>): void {
    this.value = { ...this.value, ...patch };
    for (const l of this.listeners) l(this.value);
  }

  private get timeoutMs(): number {
    return this.deps.timeoutMs ?? CONNECT_TIMEOUT_MS;
  }

  /** Base URL of the address in use, choosing one first if needed. Concurrent callers share one selection. */
  base(): Promise<string> {
    if (this.value.state === "connected" && this.value.base) return Promise.resolve(this.value.base);
    return this.select();
  }

  /** Runs the selection now (also the manual "Retry"). Rejects with ApiHttpError(0, "offline") if nothing answers. */
  select(): Promise<string> {
    if (!this.selecting) {
      this.selecting = this.run().finally(() => {
        this.selecting = null;
      });
    }
    return this.selecting;
  }

  private async run(): Promise<string> {
    this.set({ state: "connecting" });
    const now = this.deps.now();
    const demoted = [...this.demotedAt].filter(([, at]) => now - at < DEMOTE_MS).map(([e]) => e);
    const ordered = orderEndpoints(this.deps.endpoints(), this.deps.store.getItem(LAST_GOOD_KEY), demoted);
    const unproven = this.deps.store.getItem(LAN_PROVEN_KEY) !== "1";
    const result = await selectEndpoint(ordered, {
      fetchImpl: this.deps.fetchImpl,
      sleep: (ms) => this.deps.sleep(ms),
      timeoutMs: this.timeoutMs,
      localNetworkUnproven: unproven,
      ...(this.deps.retryDelaysMs ? { retryDelaysMs: this.deps.retryDelaysMs } : {}),
    });
    const hint = needsLocalNetworkHint(result.failures, unproven);
    const failureText = result.failures.map((f) => describeFailure(f, this.timeoutMs)).join(" ");
    const errorPatch = failureText ? { lastError: failureText, lastErrorAt: this.deps.now() } : {};
    if (result.ok) {
      this.deps.store.setItem(LAST_GOOD_KEY, result.base);
      if (result.kind === "lan") this.deps.store.setItem(LAN_PROVEN_KEY, "1");
      this.demotedAt.delete(result.base);
      this.set({ state: "connected", base: result.base, kind: result.kind, localNetworkHint: hint, ...errorPatch });
      return result.base;
    }
    this.set({
      state: "offline",
      base: null,
      kind: null,
      localNetworkHint: hint,
      lastError: failureText || "No server addresses are configured.",
      lastErrorAt: this.deps.now(),
    });
    throw new ApiHttpError(0, "offline", "No server address answered.");
  }

  /** A live request to `base` got no HTTP response: stop using it; the next call chooses again. */
  reportFailure(base: string): void {
    this.demotedAt.set(base, this.deps.now());
    if (this.value.base !== base) return;
    const kind = this.value.kind;
    this.set({
      state: "idle",
      base: null,
      kind: null,
      lastError: `${kind ? pathLabel(kind) : "The server"} (${hostOf(base)}) stopped answering.`,
      lastErrorAt: this.deps.now(),
    });
  }

  /**
   * Back in the foreground: the network may have changed (Wi-Fi ↔ cellular).
   * Probe the address in use and choose again if it no longer answers.
   */
  async revalidate(): Promise<void> {
    const base = this.value.state === "connected" ? this.value.base : null;
    if (base && this.value.kind !== "lan") {
      const failure = await probeEndpoint(base, this.deps.fetchImpl, this.timeoutMs);
      if (!failure) return;
      this.reportFailure(base);
    }
    await this.select().catch(() => {});
  }
}

/** The connection line: which path is in use, then the last error in plain words. */
export function connectionLine(s: ConnectionStatus, formatTime: (ms: number) => string = defaultTime): { primary: string; secondary: string | null } {
  let primary: string;
  switch (s.state) {
    case "connected":
      primary = `Connected via ${s.kind ? pathLabel(s.kind) : "server"} · ${s.base ? hostOf(s.base) : ""}`;
      break;
    case "connecting":
      primary = "Connecting…";
      break;
    case "offline":
      primary = "Offline: no server address answered.";
      break;
    default:
      primary = "Not connected";
  }
  const secondary = s.lastError ? `${s.lastErrorAt !== null ? `Last error ${formatTime(s.lastErrorAt)}: ` : "Last error: "}${s.lastError}` : null;
  return { primary, secondary };
}

function defaultTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
