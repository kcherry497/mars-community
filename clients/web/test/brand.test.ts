// Branding of the browser client: the product is "MARS", subtitle "My AI Relay System".
// The page is bundled the way the gateway bundles it (server/src/main.ts buildClient), because the gateway serves it
// under `default-src 'self'; img-src 'self' blob: data:`: the favicon and the logo must come out as bundled files.
import { beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface Built {
  type: string;
  body: Uint8Array;
}

const repo = resolve(import.meta.dir, "../../..");
let site: Map<string, Built>;
let html: string;

/** Width and height from a PNG's IHDR; throws when the bytes are not a PNG. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((b, i) => bytes[i] === b)) throw new Error("not a PNG file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The bundled file an attribute value such as "./logo-abc123.png" points at. */
function bundled(ref: string | undefined): Built {
  if (!ref) throw new Error("reference missing from the page");
  const file = site.get(ref.replace(/^\.?\//, ""));
  if (!file) throw new Error(`${ref} is not in the bundle (${[...site.keys()].join(", ")})`);
  return file;
}

/** The markup of the element with this id, up to its closing tag at the same indentation. */
function section(id: string): string {
  const m = new RegExp(`\\n([ \\t]*)<(\\w+) id="${id}"[\\s\\S]*?\\n\\1</\\2>`).exec(html);
  if (!m) throw new Error(`#${id} not found`);
  return m[0];
}

beforeAll(() => {
  // A child process outside the repo, as production runs it (see server/src/gateway.test.ts for why not in-process).
  const script = `const { buildClient } = await import(${JSON.stringify(join(repo, "server/src/main.ts"))});
    const s = await buildClient(${JSON.stringify(join(repo, "clients/web/src/index.html"))}, (l) => console.error(l));
    console.log(JSON.stringify(s ? [...s].map(([k, v]) => [k, v.type, Buffer.from(v.body).toString("base64")]) : null));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
  const files = JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "null") as [string, string, string][] | null;
  if (!files) throw new Error(`client build failed: ${child.stderr.toString().slice(0, 2000)}`);
  site = new Map(files.map(([k, type, b64]) => [k, { type, body: new Uint8Array(Buffer.from(b64, "base64")) }]));
  html = new TextDecoder().decode(bundled("index.html").body);
}, 60_000);

describe("MARS branding in the bundled page", () => {
  test("the tab title is MARS", () => {
    expect(html.match(/<title>([^<]*)<\/title>/)?.[1]).toBe("MARS");
  });

  test("the login screen shows the logo, MARS and the subtitle My AI Relay System, above the token field", () => {
    const login = section("login");
    expect(login).toMatch(/<h1 class="brand-name">MARS<\/h1>\s*<p class="brand-subtitle">My AI Relay System<\/p>/);
    const logo = bundled(login.match(/<img class="brand-logo" src="([^"]+)"/)?.[1]);
    expect(logo.type).toBe("image/png");
    expect(pngSize(logo.body)).toEqual({ width: 192, height: 192 });
    expect(login.indexOf("brand-subtitle")).toBeLessThan(login.indexOf('id="login-token"'));
  });

  test("the favicon is a bundled PNG cut from the icon", () => {
    const tag = html.match(/<link rel="icon"[^>]*>/)?.[0] ?? "";
    expect(tag).toContain('type="image/png"');
    const icon = bundled(tag.match(/href="([^"]+)"/)?.[1]);
    expect(icon.type).toBe("image/png");
    expect(pngSize(icon.body)).toEqual({ width: 64, height: 64 });
    // iOS "Add to Home Screen" takes the larger image.
    const touch = bundled(html.match(/<link rel="apple-touch-icon" href="([^"]+)"/)?.[1]);
    expect(pngSize(touch.body).width).toBeGreaterThanOrEqual(180);
  });

  test("every image and icon reference is a file in the bundle (CSP: 'self' only, no other hosts)", () => {
    const refs = [...html.matchAll(/<(?:img|link|script)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThanOrEqual(5);
    for (const ref of refs) {
      expect(ref).toMatch(/^\.\/[\w.-]+$/);
      expect(site.has(ref.slice(2))).toBe(true);
    }
  });

  test("the offline screen and the chat header say MARS; the old name is gone", () => {
    expect(section("offline")).toContain("<h1>MARS</h1>");
    expect(html).toMatch(/<h2 id="chat-title" class="chat-title">MARS<\/h2>/);
    expect(html).not.toContain("Assistant");
  });
});
