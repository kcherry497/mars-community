export const TEXT_WINDOW_LIMIT = 8192;

export function normalizeOutput(output: string | undefined): string {
  return (output ?? "").trim().replace(/\s+/g, " ");
}

export function normalizeTextBlock(block: string): string {
  return normalizeOutput(block.toLowerCase());
}

export function canonicalJson(input: unknown): string | undefined {
  return serialize(input, new Set<object>());
}

function serialize(value: unknown, ancestors: Set<object>): string | undefined {
  if (typeof value === "string") return JSON.stringify(normalizeOutput(value));
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (ancestors.has(value)) throw new TypeError("Cannot normalize cyclic tool input");

  ancestors.add(value);
  let json: string;
  if (Array.isArray(value)) {
    json = `[${Array.from(value, (item: unknown) => serialize(item, ancestors) ?? "null").join(",")}]`;
  } else {
    const record = value as Record<string, unknown>;
    const fields: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const item = serialize(record[key], ancestors);
      if (item !== undefined) fields.push(`${JSON.stringify(key)}:${item}`);
    }
    json = `{${fields.join(",")}}`;
  }
  ancestors.delete(value);
  return json;
}

export function normalizedToolKey(tool: string, input: unknown): string {
  return JSON.stringify([tool, canonicalJson(input)]);
}

export interface TextSegmentation {
  partialLine: string;
  lineStart: string;
  overflowed: boolean;
  paragraph: string | null;
  fence: string | null;
}

export interface LineEntry {
  hash: number;
  chars: number;
}

export function hashText(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function appendPartialLine(state: TextSegmentation, chunk: string): TextSegmentation {
  const line = state.partialLine + chunk;
  const lineStart = state.lineStart.length >= 3 ? state.lineStart : (state.lineStart + chunk).trimStart().slice(0, 3);
  return {
    ...state,
    partialLine: line.slice(-TEXT_WINDOW_LIMIT),
    lineStart,
    overflowed: state.overflowed || line.length > TEXT_WINDOW_LIMIT,
  };
}

export function isMarkupLine(state: TextSegmentation): boolean {
  const { lineStart } = state;
  return state.fence !== null || state.overflowed
    || lineStart.startsWith("```") || lineStart.startsWith("~~~")
    || lineStart.startsWith("|") || lineStart.startsWith(">");
}

export function segmentCompletedLine(
  state: TextSegmentation,
  minChars: number,
): { state: TextSegmentation; blocks: string[]; line: LineEntry | null } {
  const line = state.partialLine.replace(/\r$/, "");
  const normalized = normalizeTextBlock(line);
  const next = { ...state, partialLine: "", lineStart: "", overflowed: false };
  const blocks: string[] = [];

  if (isMarkupLine(state)) {
    if (!state.overflowed) {
      const trimmed = line.trim();
      if (state.fence === null) {
        next.fence = trimmed.match(/^(`{3,}|~{3,})/)?.[0] ?? null;
      } else {
        if (!normalized) return { state: next, blocks, line: null };
        if (trimmed.length >= state.fence.length && trimmed === state.fence.charAt(0).repeat(trimmed.length)) {
          next.fence = null;
        }
      }
    }
    return { state: next, blocks, line: { hash: hashText("m\u0000" + normalized), chars: 0 } };
  }

  if (!normalized || line.length >= minChars) {
    const { paragraph } = state;
    if (paragraph !== null && paragraph.length >= minChars && paragraph.length <= TEXT_WINDOW_LIMIT) {
      blocks.push(paragraph);
    }
    next.paragraph = "";
    if (!normalized) return { state: next, blocks, line: null };
    // Raw length decides the boundary; indentation alone must not make a line substantial.
    if (normalized.length >= minChars) blocks.push(normalized);
  } else if (state.paragraph !== null) {
    const joined = state.paragraph ? `${state.paragraph} ${normalized}` : normalized;
    next.paragraph = joined.length <= TEXT_WINDOW_LIMIT ? joined : null;
  }

  return { state: next, blocks, line: { hash: hashText("p\u0000" + normalized), chars: normalized.length } };
}
