// The page is served over plain HTTP (not a secure context), so crypto.randomUUID
// is unavailable; crypto.getRandomValues works everywhere.

export type RandomFill = (bytes: Uint8Array) => Uint8Array;

const defaultFill: RandomFill = (bytes) => crypto.getRandomValues(bytes);

/** RFC 4122 version-4 UUID built from getRandomValues. */
export function uuidV4(fill: RandomFill = defaultFill): string {
  const b = fill(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Short random key for DOM bookkeeping (not sent to the server). */
export function localId(fill: RandomFill = defaultFill): string {
  return Array.from(fill(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join("");
}
