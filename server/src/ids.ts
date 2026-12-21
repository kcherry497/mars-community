// Id generation. Message ids follow OpenCode's ascending scheme because OpenCode orders messages by id.
import { randomBytes } from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function randomBase62(length: number): string {
  const bytes = randomBytes(length);
  let out = "";
  for (const b of bytes) out += BASE62[b % 62];
  return out;
}

export const newSessionId = (): string => `s_${randomBase62(20)}`;
export const newRunId = (): string => `r_${randomBase62(20)}`;
export const newAttachmentId = (): string => `a_${randomBase62(20)}`;
export const newTokenId = (): string => `t_${randomBase62(12)}`;

let lastMs = 0;
let counter = 0;

/** "msg_" + 12 hex digits of the low 48 bits of (ms * 0x1000 + counter) + 14 random base62 chars (OpenCode-compatible). */
export function newMessageId(nowMs: number = Date.now()): string {
  if (nowMs !== lastMs) {
    lastMs = nowMs;
    counter = 0;
  }
  counter++;
  const value = (BigInt(nowMs) * 0x1000n + BigInt(counter)) & 0xffffffffffffn;
  return `msg_${value.toString(16).padStart(12, "0")}${randomBase62(14)}`;
}
