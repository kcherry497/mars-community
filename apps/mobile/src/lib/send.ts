// Ported from clients/web/src/send.ts. On the phone the store is a JSON file, so an
// unacknowledged send survives an app kill and is resent with the same clientRequestId.
import type { SubmitMessageRequest, SubmitMessageResponse } from "@ia/shared";
import type { KeyValueStore } from "./kv";

/** A submit that has not yet been acknowledged with 202. */
export interface PendingSend {
  sessionId: string;
  payload: SubmitMessageRequest;
}

const pendingKey = (sessionId: string): string => `ia.pending.${sessionId}`;

export function savePending(store: KeyValueStore, p: PendingSend): void {
  store.setItem(pendingKey(p.sessionId), JSON.stringify(p));
}

export function loadPending(store: KeyValueStore, sessionId: string): PendingSend | null {
  const raw = store.getItem(pendingKey(sessionId));
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as PendingSend;
    return p.sessionId === sessionId && typeof p.payload?.clientRequestId === "string" ? p : null;
  } catch {
    return null;
  }
}

export function clearPending(store: KeyValueStore, sessionId: string): void {
  store.removeItem(pendingKey(sessionId));
}

export const MAX_SEND_TRIES = 3;

export interface SendDeps {
  submit(sessionId: string, req: SubmitMessageRequest): Promise<SubmitMessageResponse>;
  /** True for failures worth retrying with the same clientRequestId (network, 5xx). */
  isRetryable(err: unknown): boolean;
  sleep(ms: number): Promise<void>;
  store: KeyValueStore;
}

/**
 * Persists the request, then submits it with the SAME clientRequestId up to
 * MAX_SEND_TRIES times. The pending record is cleared on 202 or on a
 * non-retryable error; it survives retry exhaustion so a reload can resend it.
 */
export async function sendWithRetry(deps: SendDeps, p: PendingSend): Promise<SubmitMessageResponse> {
  savePending(deps.store, p);
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_SEND_TRIES; attempt++) {
    if (attempt > 0) await deps.sleep(500 * 2 ** (attempt - 1));
    try {
      const res = await deps.submit(p.sessionId, p.payload);
      clearPending(deps.store, p.sessionId);
      return res;
    } catch (err) {
      lastErr = err;
      if (!deps.isRetryable(err)) {
        clearPending(deps.store, p.sessionId);
        throw err;
      }
    }
  }
  throw lastErr;
}

/** What happened to a send, from the user's point of view. */
export type SendOutcome =
  | { kind: "accepted"; response: SubmitMessageResponse }
  /** Retries exhausted on network/5xx: the pending record is kept so Send or a reload resends it. */
  | { kind: "saved"; error: unknown }
  /** The gateway refused it (400/409/413/415…): nothing is pending any more. */
  | { kind: "rejected"; error: unknown; restored: boolean };

export async function deliver(deps: SendDeps, p: PendingSend): Promise<SendOutcome> {
  try {
    return { kind: "accepted", response: await sendWithRetry(deps, p) };
  } catch (error) {
    return loadPending(deps.store, p.sessionId) ? { kind: "saved", error } : { kind: "rejected", error, restored: false };
  }
}

/** A composer draft that can be cleared for a send and put back if the send is rejected. */
export interface DraftLike<S> {
  snapshot(): S;
  clear(): void;
  restore(saved: S): void;
}

/**
 * Sends `p` built from `draft`. The draft is cleared at once (instant feedback,
 * no double send) and restored — text AND attachments — on any rejection, as
 * long as `canRestore()` still holds (the user has not switched to another chat).
 */
export async function sendDraft<S>(draft: DraftLike<S>, p: PendingSend, deps: SendDeps, canRestore: () => boolean = () => true): Promise<SendOutcome> {
  const saved = draft.snapshot();
  draft.clear();
  const outcome = await deliver(deps, p);
  if (outcome.kind === "rejected" && canRestore()) {
    draft.restore(saved);
    return { ...outcome, restored: true };
  }
  return outcome;
}
