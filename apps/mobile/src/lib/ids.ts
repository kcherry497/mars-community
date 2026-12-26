// Request ids. Hermes has no guaranteed crypto global, so the random source is
// injected: expo-crypto on the phone, crypto.getRandomValues in Bun tests.

export type RandomFill = (bytes: Uint8Array) => Uint8Array;

/** RFC 4122 version-4 UUID built from a random byte source. */
export function uuidV4(fill: RandomFill): string {
  const b = fill(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Short random key for local bookkeeping (never sent to the server). */
export function localId(fill: RandomFill): string {
  return Array.from(fill(new Uint8Array(8)), (x) => x.toString(16).padStart(2, "0")).join("");
}
