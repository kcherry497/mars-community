// Shows a device token as a QR code in the laptop terminal, for the app's
// "Scan QR" button on the token screen (src/ui/TokenScreen.tsx). The token text
// itself is never printed: only the QR and the last 4 characters.
//
// Pipe the gateway's token command into it (from the repo root):
//   bun run server/src/cli.ts token create iphone | bun run apps/mobile/scripts/token-qr.ts
// or read a token file:
//   bun run apps/mobile/scripts/token-qr.ts --token-file ~/.config/iphone-assistant/phone.token
//
// The QR is drawn black on white with explicit colours, so it scans on light and
// dark terminal themes, with the 4-module quiet zone the QR standard asks for.
import { readFileSync } from "node:fs";
import { toQR } from "toqr";
import { maskToken, parseTokenInput } from "../src/lib/token";

/** QR modules, row by row (true = dark), for `content`. */
export function qrMatrix(content: string): boolean[][] {
  const flat = toQR(content);
  const n = Math.round(Math.sqrt(flat.length));
  if (n * n !== flat.length) throw new Error("QR encoder returned a non-square matrix");
  return Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => flat[y * n + x] === 1));
}

export const QUIET_ZONE = 4;
const DARK_ON_LIGHT = "\x1b[38;2;0;0;0m\x1b[48;2;255;255;255m";
const RESET = "\x1b[0m";

/** Terminal text for a QR matrix: one character cell = two modules stacked (half blocks). */
export function renderQR(matrix: boolean[][], quiet: number = QUIET_ZONE): string {
  const n = matrix.length + quiet * 2;
  const dark = (x: number, y: number): boolean => matrix[y - quiet]?.[x - quiet] === true;
  const lines: string[] = [];
  for (let y = 0; y < n; y += 2) {
    let line = "";
    for (let x = 0; x < n; x++) {
      const top = dark(x, y);
      const bottom = y + 1 < n && dark(x, y + 1);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(DARK_ON_LIGHT + line + RESET);
  }
  return lines.join("\n");
}

async function main(): Promise<number> {
  const i = process.argv.indexOf("--token-file");
  const raw = i >= 0 && process.argv[i + 1] ? readFileSync(process.argv[i + 1]!, "utf8") : await Bun.stdin.text();
  const token = parseTokenInput(raw);
  if (!token) {
    console.error("No token found. Pipe in the output of `token create`, or pass --token-file <file>.");
    return 2;
  }
  console.log(renderQR(qrMatrix(token)));
  console.log(`\nToken ${maskToken(token)}: on the phone, tap "Scan QR" on the token screen and point it at this code.`);
  console.log("The token is not shown as text. Close or clear this terminal once the phone has it.");
  return 0;
}

if (import.meta.main) main().then((code) => process.exit(code));
