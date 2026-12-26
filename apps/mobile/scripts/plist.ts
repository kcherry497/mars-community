// A small XML property-list reader (the format `expo prebuild` writes Info.plist in),
// and the exact Info.plist settings the iOS app needs (docs/IOS_REQUIREMENTS.md,
// "Native configuration"). Used by scripts/prebuild-ios.ts after every prebuild.

export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };
export type PlistDict = { [key: string]: PlistValue };

interface Token {
  kind: "open" | "close" | "empty" | "text";
  name: string;
  text: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? whole;
  });
}

function tokenize(xml: string): Token[] {
  const body = xml
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!DOCTYPE[^>]*>/gi, "");
  const tokens: Token[] = [];
  const re = /<(\/?)([A-Za-z]+)(?:\s[^>]*?)?(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    if (m[4] !== undefined) tokens.push({ kind: "text", name: "", text: m[4] });
    else tokens.push({ kind: m[1] ? "close" : m[3] ? "empty" : "open", name: m[2]!, text: "" });
  }
  return tokens;
}

/** Parses an XML plist. Throws on anything malformed. */
export function parsePlist(xml: string): PlistValue {
  const tokens = tokenize(xml);
  let i = 0;
  const skipSpace = (): void => {
    while (tokens[i]?.kind === "text" && tokens[i]!.text.trim() === "") i++;
  };
  const next = (): Token => {
    skipSpace();
    const t = tokens[i++];
    if (!t) throw new Error("unexpected end of plist");
    return t;
  };
  const expectClose = (name: string): void => {
    const t = next();
    if (t.kind !== "close" || t.name !== name) throw new Error(`expected </${name}>, found ${t.kind} ${t.name || JSON.stringify(t.text.trim())}`);
  };
  const textUntil = (name: string): string => {
    let text = "";
    while (tokens[i]?.kind === "text") text += tokens[i++]!.text;
    const t = tokens[i++];
    if (!t || t.kind !== "close" || t.name !== name) throw new Error(`unterminated <${name}>`);
    return decode(text);
  };
  const value = (): PlistValue => {
    const t = next();
    if (t.kind === "empty") {
      switch (t.name) {
        case "true":
          return true;
        case "false":
          return false;
        case "string":
          return "";
        case "dict":
          return {};
        case "array":
          return [];
      }
      throw new Error(`unexpected <${t.name}/>`);
    }
    if (t.kind !== "open") throw new Error(`expected a value, found ${t.kind} ${t.name || JSON.stringify(t.text.trim())}`);
    switch (t.name) {
      case "dict": {
        const out: PlistDict = {};
        for (;;) {
          const k = next();
          if (k.kind === "close" && k.name === "dict") return out;
          if (k.kind !== "open" || k.name !== "key") throw new Error(`expected <key> in <dict>, found ${k.kind} ${k.name}`);
          const key = textUntil("key");
          if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error(`duplicate key ${key}`);
          out[key] = value();
        }
      }
      case "array": {
        const out: PlistValue[] = [];
        for (;;) {
          skipSpace();
          const peek = tokens[i];
          if (peek?.kind === "close" && peek.name === "array") {
            i++;
            return out;
          }
          out.push(value());
        }
      }
      case "string":
      case "date":
      case "data":
        return textUntil(t.name);
      case "integer":
      case "real": {
        const n = Number(textUntil(t.name).trim());
        if (!Number.isFinite(n)) throw new Error(`bad <${t.name}>`);
        return n;
      }
    }
    throw new Error(`unknown element <${t.name}>`);
  };
  const root = next();
  if (root.kind !== "open" || root.name !== "plist") throw new Error("not a plist (no <plist> root)");
  const v = value();
  expectClose("plist");
  skipSpace();
  if (i < tokens.length) throw new Error("content after </plist>");
  return v;
}

// ---------- The app's required settings ----------

export const EXPECTED_ATS: PlistDict = {
  NSAllowsLocalNetworking: true,
};

export const REQUIRED_USAGE_STRINGS = ["NSLocalNetworkUsageDescription", "NSPhotoLibraryUsageDescription", "NSPhotoLibraryAddUsageDescription", "NSCameraUsageDescription", "NSFaceIDUsageDescription"] as const;

const show = (v: PlistValue | undefined): string => (v === undefined ? "nothing" : JSON.stringify(v));

function isDict(v: PlistValue | undefined): v is PlistDict {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Every difference between `actual` and `expected`, as "path: expected X, found Y" lines. */
export function diffPlist(path: string, expected: PlistValue, actual: PlistValue | undefined): string[] {
  if (isDict(expected)) {
    if (!isDict(actual)) return [`${path}: expected a dictionary, found ${show(actual)}`];
    const out: string[] = [];
    for (const k of Object.keys(expected)) out.push(...diffPlist(`${path}.${k}`, expected[k]!, actual[k]));
    for (const k of Object.keys(actual)) if (!(k in expected)) out.push(`${path}.${k}: not allowed (found ${show(actual[k])})`);
    return out;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return [`${path}: expected ${show(expected)}, found ${show(actual)}`];
    return expected.flatMap((e, idx) => diffPlist(`${path}[${idx}]`, e, actual[idx]));
  }
  return actual === expected ? [] : [`${path}: expected ${show(expected)}, found ${show(actual)}`];
}

/**
 * Problems with a generated Info.plist; empty when it has exactly the ATS dictionary and the usage strings.
 * With `displayName` (app.json `expo.name`, "MARS") the label under the home-screen icon is checked too.
 */
export function checkInfoPlist(xml: string, displayName?: string): string[] {
  let root: PlistValue;
  try {
    root = parsePlist(xml);
  } catch (err) {
    return [`Info.plist is not a valid XML plist: ${err instanceof Error ? err.message : String(err)}`];
  }
  if (!isDict(root)) return ["Info.plist root is not a dictionary"];
  const problems = diffPlist("NSAppTransportSecurity", EXPECTED_ATS, root.NSAppTransportSecurity);
  if (displayName !== undefined) problems.push(...diffPlist("CFBundleDisplayName", displayName, root.CFBundleDisplayName));
  for (const key of REQUIRED_USAGE_STRINGS) {
    const v = root[key];
    if (typeof v !== "string" || v.trim() === "") problems.push(`${key}: expected a non-empty string, found ${show(v)}`);
  }
  return problems;
}
