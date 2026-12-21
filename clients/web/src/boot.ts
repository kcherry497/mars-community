import { ApiHttpError, TOKEN_KEY } from "./api.ts";
import type { KeyValueStore } from "./send.ts";
import { backoffDelay } from "./stream.ts";

/**
 * Startup and sign-in state. Only two things clear the stored device token:
 * a 401 from the gateway and an explicit Sign out. Anything else (network
 * error, gateway restarting, 503 while the harness comes up, 403
 * forbidden_source) keeps the token and shows a retry screen that retries
 * with backoff, so a phone never has to paste the token again after a blip.
 */

export interface StartupDeps {
  store: KeyValueStore;
  /** Loads sessions + models and renders the app; rejects with ApiHttpError. */
  load(): Promise<void>;
  showApp(): void;
  showSignIn(message?: string): void;
  showOffline(message: string, retryInMs: number): void;
  /** Runs fn after ms; returns a cancel function. */
  schedule(fn: () => void, ms: number): () => void;
  random(): number;
}

export type StartupPhase = "signed-out" | "loading" | "ready" | "offline";

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiHttpError && err.status === 401;
}

/** Fixed, human-readable explanation for a non-401 startup failure. */
export function offlineMessage(err: unknown): string {
  if (err instanceof ApiHttpError) {
    if (err.isNetwork) return "Cannot reach the gateway (network error).";
    if (err.status === 403) return "The gateway refused this device's network address (403). Connect from the home network or Tailscale.";
    if (err.status >= 500) return `The gateway is unavailable right now (${err.status}): ${err.message}`;
    return `The gateway answered with an error (${err.status}): ${err.message}`;
  }
  return `Could not start: ${err instanceof Error ? err.message : String(err)}`;
}

export class Startup {
  private attempt = 0;
  private run = 0;
  private cancelRetry: (() => void) | null = null;
  private phaseValue: StartupPhase = "signed-out";

  constructor(private readonly deps: StartupDeps) {}

  get phase(): StartupPhase {
    return this.phaseValue;
  }

  hasToken(): boolean {
    return Boolean(this.deps.store.getItem(TOKEN_KEY));
  }

  /** Loads the app with the stored token; on a transient failure schedules a retry. */
  async start(): Promise<void> {
    this.cancelPending();
    if (!this.hasToken()) {
      this.phaseValue = "signed-out";
      this.deps.showSignIn();
      return;
    }
    const run = ++this.run;
    this.phaseValue = "loading";
    try {
      await this.deps.load();
      if (run !== this.run) return;
      this.attempt = 0;
      this.phaseValue = "ready";
      this.deps.showApp();
    } catch (err) {
      if (run !== this.run) return; // signed out (e.g. a 401 already handled) or restarted meanwhile
      if (isUnauthorized(err)) {
        this.signOut("Token rejected — sign in again.");
        return;
      }
      const delay = backoffDelay(this.attempt++, this.deps.random);
      this.phaseValue = "offline";
      this.deps.showOffline(offlineMessage(err), delay);
      this.cancelRetry = this.deps.schedule(() => void this.start(), delay);
    }
  }

  signIn(token: string): Promise<void> {
    this.deps.store.setItem(TOKEN_KEY, token);
    this.attempt = 0;
    return this.start();
  }

  /** Retry at once if waiting on a backoff (Retry button, tab visible, back online). */
  retryNow(): void {
    if (this.phaseValue !== "offline") return;
    this.attempt = 0;
    void this.start();
  }

  /** Sign out, or a 401 anywhere: the only paths that clear the token. */
  signOut(message?: string): void {
    this.cancelPending();
    this.run++;
    this.phaseValue = "signed-out";
    this.deps.store.removeItem(TOKEN_KEY);
    this.deps.showSignIn(message);
  }

  private cancelPending(): void {
    this.cancelRetry?.();
    this.cancelRetry = null;
  }
}
