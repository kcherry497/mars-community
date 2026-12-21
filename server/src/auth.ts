// Device bearer tokens: 32 random bytes (base64url), stored only as SHA-256 hex digests.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { newTokenId } from "./ids.ts";

export interface TokenInfo {
  id: string;
  name: string;
  created: number;
  revoked: number | null;
}

const digestOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export function createToken(db: Database, name: string, now: number = Date.now()): { id: string; token: string } {
  const token = randomBytes(32).toString("base64url");
  const id = newTokenId();
  db.query("INSERT INTO tokens(id, name, digest, created) VALUES (?, ?, ?, ?)").run(id, name, digestOf(token), now);
  return { id, token };
}

export function listTokens(db: Database): TokenInfo[] {
  return db.query<TokenInfo, []>("SELECT id, name, created, revoked FROM tokens ORDER BY created").all();
}

export function revokeToken(db: Database, id: string, now: number = Date.now()): boolean {
  return db.query("UPDATE tokens SET revoked = ? WHERE id = ? AND revoked IS NULL").run(now, id).changes > 0;
}

/** Extracts the token from an "Authorization: Bearer <token>" header value. */
export function bearerToken(header: string | null): string | null {
  const m = header?.match(/^Bearer\s+([A-Za-z0-9_-]{16,128})\s*$/);
  return m?.[1] ?? null;
}

/** True when the token belongs to a non-revoked device. Looked up on every request so revocation is immediate. */
export function verifyToken(db: Database, token: string): boolean {
  const digest = digestOf(token);
  const row = db.query<{ digest: string }, [string]>("SELECT digest FROM tokens WHERE digest = ? AND revoked IS NULL").get(digest);
  if (!row) return false;
  return timingSafeEqual(Buffer.from(row.digest, "hex"), Buffer.from(digest, "hex"));
}
