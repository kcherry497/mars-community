import { ApiHttpError, plainError } from "./errors";
import { backoffDelay } from "./stream";

// Ported from clients/web/src/boot.ts. Only two things clear the stored token:
// a 401 from the gateway and an explicit Sign out. Network errors, a restarting
// gateway, 503 or 403 forbidden_source keep it and retry with backoff, so the
// phone never needs the token typed again after a blip.

/** Keychain-backed token with an in-memory copy (SecureStore is async; requests need it synchronously). */
export interface TokenSecureStore {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export const TOKEN_KEY = "ia.token";

export class TokenVault {
  private value: string | null = null;
  /** True when the Keychain read failed; the app then asks for the token instead of hanging. */
  loadFailed = false;

  constructor(private readonly secure: TokenSecureStore) {}

  async load(): Promise<string | null> {
    try {
      this.value = await this.secure.getItemAsync(TOKEN_KEY);
      this.loadFailed = false;
    } catch {
      this.value = null;
      this.loadFailed = true;
    }
    return this.value;
  }

  get(): string | null {
    return this.value;
  }

  async set(token: string): Promise<void> {
    await this.secure.setItemAsync(TOKEN_KEY, token);
    this.value = token;
  }

  async clear(): Promise<void> {
    this.value = null;
    await this.secure.deleteItemAsync(TOKEN_KEY);
  }
}

export interface StartupDeps {
  vault: TokenVault;
  /** Loads sessions + models; rejects with ApiHttpError. */
  load(): Promise<void>;
  onPhase(phase: StartupPhase, info: { message?: string; retryInMs?: number }): void;
  /** Runs fn after ms; returns a cancel function. */
  schedule(fn: () => void, ms: number): () => void;
  random(): number;
}

export type StartupPhase = "signed-out" | "loading" | "ready" | "offline";

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiHttpError && err.status === 401;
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

  private setPhase(phase: StartupPhase, info: { message?: string; retryInMs?: number } = {}): void {
    this.phaseValue = phase;
    this.deps.onPhase(phase, info);
  }

  /** Loads the app with the stored token; on a transient failure schedules a retry. */
  async start(): Promise<void> {
    this.cancelPending();
    if (!this.deps.vault.get()) {
      this.setPhase("signed-out");
      return;
    }
    const run = ++this.run;
    this.setPhase("loading");
    try {
      await this.deps.load();
      if (run !== this.run) return;
      this.attempt = 0;
      this.setPhase("ready");
    } catch (err) {
      if (run !== this.run) return; // signed out (a 401 already handled) or restarted meanwhile
      if (isUnauthorized(err)) {
        await this.signOut("The server did not accept the token. Enter it again.");
        return;
      }
      const delay = backoffDelay(this.attempt++, this.deps.random);
      this.setPhase("offline", { message: plainError(err), retryInMs: delay });
      this.cancelRetry = this.deps.schedule(() => void this.start(), delay);
    }
  }

  async signIn(token: string): Promise<void> {
    await this.deps.vault.set(token);
    this.attempt = 0;
    return this.start();
  }

  /** Retry at once if waiting on a backoff (Retry button, app back in the foreground). */
  retryNow(): void {
    if (this.phaseValue !== "offline") return;
    this.attempt = 0;
    void this.start();
  }

  /** Sign out, or a 401 anywhere: the only paths that clear the token. */
  async signOut(message?: string): Promise<void> {
    this.cancelPending();
    this.run++;
    await this.deps.vault.clear();
    this.setPhase("signed-out", message ? { message } : {});
  }

  private cancelPending(): void {
    this.cancelRetry?.();
    this.cancelRetry = null;
  }
}
