// Token entry. Accepts what a person is likely to paste or scan:
//   - the bare token (base64url, `ia-token create` prints 43 characters)
//   - the CLI's "token: <value>" line, or the whole CLI output
//   - "Bearer <value>"
//   - a QR payload "ia-token:<value>" or JSON {"token": "<value>"}
// The token is stored only in the iOS Keychain and sent only in the Authorization header.

const TOKEN_RE = /^[A-Za-z0-9_-]{20,256}$/;

export function isPlausibleToken(s: string): boolean {
  return TOKEN_RE.test(s);
}

export function parseTokenInput(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const v = (JSON.parse(text) as { token?: unknown }).token;
      return typeof v === "string" && isPlausibleToken(v.trim()) ? v.trim() : null;
    } catch {
      return null;
    }
  }
  const line = /^token:\s*(\S+)\s*$/im.exec(text);
  if (line) return isPlausibleToken(line[1]!) ? line[1]! : null;
  const prefixed = /^(?:ia-token:|bearer\s+)(\S+)$/i.exec(text);
  if (prefixed) return isPlausibleToken(prefixed[1]!) ? prefixed[1]! : null;
  return isPlausibleToken(text) ? text : null;
}

/** For display only: never shows more than the last 4 characters. */
export function maskToken(token: string): string {
  return token.length <= 4 ? "••••" : `••••${token.slice(-4)}`;
}
