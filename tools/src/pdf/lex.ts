import { getDefaults, Lexer, type Token, Tokenizer } from "marked";

/**
 * A regex that only ever tries to match at index 0.
 *
 * Under Bun (JavaScriptCore) several of marked's anchored block rules (hr, blockquote,
 * html, lheading) do not fail fast: a failing exec costs time proportional to the whole
 * remaining input, and marked runs them once per block, so lexing is quadratic. Measured:
 * 8,000 paragraphs of 100 characters (816 KB, under the 1 MB markdown cap) took 115 s.
 * The sticky flag stops the engine scanning other start positions; for a pattern whose
 * every alternative starts with "^" the matches are identical.
 */
class AnchoredRegExp extends RegExp {
  static override get [Symbol.species](): RegExpConstructor {
    return RegExp;
  }

  constructor(re: RegExp) {
    super(re.source, re.flags.includes("y") ? re.flags : `${re.flags}y`);
  }

  override exec(text: string): RegExpExecArray | null {
    this.lastIndex = 0;
    return super.exec(text);
  }
}

/** True if the pattern starts with "^" and has no top-level "|" that would escape the anchor. */
export function isFullyAnchored(re: RegExp): boolean {
  const src = re.source;
  if (!src.startsWith("^") || re.flags.includes("m") || re.flags.includes("g")) return false;
  let depth = 0;
  let inClass = false;
  for (let i = 1; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") i += 1;
    else if (inClass) inClass = c !== "]";
    else if (c === "[") inClass = true;
    else if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    else if (c === "|" && depth === 0) return false;
  }
  return true;
}

/** marked.lexer with the anchored block rules made sticky, on a private tokenizer (marked's globals are untouched). */
export function lexMarkdown(markdown: string): Token[] {
  const tokenizer = new Tokenizer();
  const lexer = new Lexer({ ...getDefaults(), tokenizer });
  const block: Record<string, unknown> = { ...tokenizer.rules.block };
  for (const [name, rule] of Object.entries(block)) {
    if (rule instanceof RegExp && isFullyAnchored(rule)) block[name] = new AnchoredRegExp(rule);
  }
  tokenizer.rules = { ...tokenizer.rules, block: block as typeof tokenizer.rules.block };
  return lexer.lex(markdown);
}
