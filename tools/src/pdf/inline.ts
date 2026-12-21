import type { Token } from "marked";
import type { FontName } from "../config.ts";
import { drawable } from "./glyphs.ts";

export interface Run {
  text: string;
  font: FontName;
  link?: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", "#39": "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_m, name: string) => ENTITIES[name] ?? "");
}

function childTokens(token: Token): Token[] | undefined {
  return "tokens" in token && Array.isArray(token.tokens) ? (token.tokens as Token[]) : undefined;
}

/** Flatten marked inline tokens into font runs. Images are skipped (rendered as blocks). */
export function inlineRuns(tokens: Token[], font: FontName = "body", link?: string): Run[] {
  const runs: Run[] = [];
  const push = (text: string, f: FontName, href?: string): void => {
    const safe = drawable(text, f);
    if (safe) runs.push(href ? { text: safe, font: f, link: href } : { text: safe, font: f });
  };
  for (const token of tokens) {
    const children = childTokens(token);
    switch (token.type) {
      case "strong":
        runs.push(...inlineRuns(children ?? [], font === "mono" ? "mono" : "bold", link));
        break;
      case "codespan":
        push(decodeEntities(token.text), "mono", link);
        break;
      case "link": {
        const href = /^(https?:|mailto:)/i.test(token.href) ? token.href : undefined;
        runs.push(...inlineRuns(children ?? [], font, href));
        break;
      }
      case "br":
        push("\n", font);
        break;
      case "image":
      case "html":
      case "checkbox":
        break;
      default:
        if (children) runs.push(...inlineRuns(children, font, link));
        else if ("text" in token && typeof token.text === "string") push(decodeEntities(token.text), font, link);
    }
  }
  return runs;
}

export function plainText(tokens: Token[]): string {
  return inlineRuns(tokens).map((r) => r.text).join("");
}
