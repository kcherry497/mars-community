// Browser smoke of the web export: headless Chrome loads dist/ from serve-web.ts,
// signs in with a token, starts a chat, sends a message and waits for the reply.
// It exercises the exported bundle itself (native.web.ts, browser fetch streaming,
// sessionStorage/localStorage, blob: artifacts), not the lib layer under Bun.
// On the way it checks the branding: the tab title and favicon, the icon, name and
// subtitle on the sign-in screen, and the About row in Settings.
//
// Default target: the in-process fake gateway from test/fakeGateway.ts (hermetic,
// deterministic reply "Hello, world!" with a chart artifact). With --gateway the
// real gateway is used; the token is read from --token-file into memory, typed
// into the page through the DevTools protocol, and never printed. Sessions the run
// creates on a real gateway are archived afterwards unless --keep is given.
//
// Usage (from apps/mobile, after `bunx expo export --platform web`):
//   bun run smoke:web
//   bun run smoke:web -- --gateway http://127.0.0.1:8811 [--token-file <path>] [--message "..."]
//                        [--screenshot <file.png>] [--timeout-s 180] [--keep] [--chrome google-chrome]
//   bun run smoke:web -- --screenshot-signin <file.png> --screenshot-about <file.png>   (also save those two screens)
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatMessage, Session } from "@ia/shared";
import { APP_NAME, APP_SUBTITLE, APP_VERSION } from "../src/lib/brand";
import { parseTokenInput } from "../src/lib/token";
import { FakeGateway, TOKEN as FAKE_TOKEN } from "../test/fakeGateway";
import { serveWeb } from "./serve-web";

const appRoot = resolve(import.meta.dir, "..");

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const realGateway = process.argv.includes("--gateway") ? arg("gateway", "") : null;
const tokenFile = arg("token-file", join(process.env.HOME ?? "", ".config", "iphone-assistant", "claude-test.token"));
const dist = resolve(arg("dist", join(appRoot, "dist")));
const chromeBin = arg("chrome", "google-chrome");
const timeoutMs = Number(arg("timeout-s", realGateway ? "240" : "30")) * 1000;
const message = arg("message", realGateway ? "Reply with the single word: pong" : "hello from the web export");
const screenshot = process.argv.includes("--screenshot") ? resolve(arg("screenshot", "smoke-web.png")) : null;
const screenshotSignIn = process.argv.includes("--screenshot-signin") ? resolve(arg("screenshot-signin", "smoke-web-signin.png")) : null;
const screenshotAbout = process.argv.includes("--screenshot-about") ? resolve(arg("screenshot-about", "smoke-web-about.png")) : null;
const keep = process.argv.includes("--keep");

function readToken(): string {
  const t = realGateway ? parseTokenInput(readFileSync(tokenFile, "utf8")) : FAKE_TOKEN;
  if (!t) {
    console.error(`No usable token in ${tokenFile}`);
    process.exit(2);
  }
  return t;
}
const token = readToken();

const t0 = Date.now();
const scrub = (s: string): string => s.split(token).join("[token]");
const log = (s: string): void => console.log(`+${((Date.now() - t0) / 1000).toFixed(2).padStart(6)}s  ${scrub(s)}`);

// ---------- Minimal DevTools protocol client ----------

type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string };

class Cdp {
  private seq = 0;
  private readonly waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private readonly listeners: Array<(e: CdpEvent) => void> = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (m) => {
      const msg = JSON.parse(String(m.data)) as { id?: number; result?: unknown; error?: { message: string } } & Partial<CdpEvent>;
      if (msg.id !== undefined) {
        const w = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        if (msg.error) w?.reject(new Error(msg.error.message));
        else w?.resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg as CdpEvent);
      }
    });
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((res, rej) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => res(new Cdp(ws)), { once: true });
      ws.addEventListener("error", () => rej(new Error("DevTools connection failed")), { once: true });
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise<T>((resolve, reject) => this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject }));
  }

  on(fn: (e: CdpEvent) => void): void {
    this.listeners.push(fn);
  }

  close(): void {
    this.ws.close();
  }
}

async function launchChrome(profile: string): Promise<{ proc: ReturnType<typeof Bun.spawn>; wsUrl: string }> {
  const proc = Bun.spawn(
    [chromeBin, "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=430,932", "about:blank"],
    { stdout: "ignore", stderr: "pipe" },
  );
  const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
    if (m) {
      void (async () => {
        while (!(await reader.read()).done); // keep draining Chrome's log
      })();
      return { proc, wsUrl: m[1]! };
    }
  }
  proc.kill();
  throw new Error(`Chrome did not start (${chromeBin}):\n${buf.slice(-800)}`);
}

// ---------- Page helpers (React Native Web renders accessibilityLabel as aria-label) ----------

interface Box {
  x: number;
  y: number;
  disabled: boolean;
}

const FIND = `(label) => {
  const byLabel = [...document.querySelectorAll('[aria-label]')].filter((e) => e.getAttribute('aria-label') === label);
  const byText = [...document.querySelectorAll('[role=button]')].filter((e) => e.innerText.trim() === label);
  const el = [...byLabel, ...byText].find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: el.getAttribute('aria-disabled') === 'true' || el.disabled === true };
}`;

/** A decodable 1x1 PNG: the fake gateway's placeholder bytes are not an image a browser can draw. */
const REAL_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

function fakeWithRealImage(): FakeGateway {
  const gw = new FakeGateway();
  const emit = gw.emit.bind(gw);
  gw.emit = (sessionId, body) => {
    const ev = emit(sessionId, body);
    if (ev.type === "artifact") gw.sessions.get(sessionId)!.files.set(ev.artifact.name, { bytes: REAL_PNG, mime: ev.artifact.mime });
    return ev;
  };
  return gw;
}

async function main(): Promise<number> {
  let gw: FakeGateway | null = null;
  const target = realGateway ?? (gw = fakeWithRealImage()).base;
  const web = serveWeb({ dist, gateway: target });
  const origin = `http://127.0.0.1:${web.port}`;
  log(`web export ${dist} on ${origin} → gateway ${realGateway ? target : `fake ${target}`}`);

  const api = async <T>(method: string, path: string): Promise<T> => {
    const res = await fetch(`${origin}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  const before = new Set((await api<{ sessions: Session[] }>("GET", "/v1/sessions")).sessions.map((s) => s.id));

  const profile = mkdtempSync(join(tmpdir(), "ia-smoke-chrome-"));
  const problems: string[] = [];
  const chrome = await launchChrome(profile);
  const cdp = await Cdp.connect(chrome.wsUrl);
  try {
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const page = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => cdp.send<T>(method, params, sessionId);
    cdp.on((e) => {
      if (e.sessionId !== sessionId) return;
      if (e.method === "Runtime.exceptionThrown") {
        const d = e.params.exceptionDetails as { text: string; exception?: { description?: string } };
        problems.push(`exception: ${d.exception?.description ?? d.text}`);
      } else if (e.method === "Runtime.consoleAPICalled") {
        const type = e.params.type as string;
        const text = (e.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ");
        if (type === "error" || (type === "warning" && /not supported on web/i.test(text))) problems.push(`console.${type}: ${text}`);
      } else if (e.method === "Network.loadingFailed") {
        const p = e.params as { errorText: string; canceled?: boolean; requestId: string };
        if (!p.canceled && p.errorText !== "net::ERR_ABORTED") problems.push(`network: ${p.errorText}`);
      }
    });
    await page("Runtime.enable");
    await page("Network.enable");
    await page("Page.enable");

    const evaluate = async <T>(expr: string): Promise<T> => {
      const r = await page<{ result: { value?: T }; exceptionDetails?: { text: string } }>("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.text}`);
      return r.result.value as T;
    };
    const find = (label: string) => evaluate<Box | null>(`(${FIND})(${JSON.stringify(label)})`);
    const waitUntil = async <T>(what: string, probe: () => Promise<T | null | false>, ms = timeoutMs): Promise<T> => {
      const end = Date.now() + ms;
      for (;;) {
        const v = await probe();
        if (v) return v;
        if (Date.now() > end) {
          const text = await evaluate<string>("document.body.innerText").catch(() => "");
          throw new Error(`timed out waiting for ${what}. Page text:\n${scrub(text).slice(-1200)}`);
        }
        await Bun.sleep(100);
      }
    };
    /** The control once it is enabled and no longer moving: a sheet that is still sliding in moves its buttons, and a click aimed at where a button was a moment ago misses it. */
    const atRest = (label: string): Promise<Box> => {
      let last: Box | null = null;
      return waitUntil(`"${label}" enabled and at rest`, async () => {
        const b = await find(label);
        const still = b && !b.disabled && last && last.x === b.x && last.y === b.y ? b : null;
        last = b;
        return still;
      });
    };
    const click = async (label: string): Promise<void> => {
      const box = await atRest(label);
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await page("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
      }
    };
    const typeInto = async (label: string, text: string): Promise<void> => {
      await click(label);
      await page("Input.insertText", { text });
    };
    const bodyHas = (text: string) => evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(text)})`);
    const shoot = async (file: string): Promise<void> => {
      const shot = await page<{ data: string }>("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(shot.data, "base64"));
      log(`screenshot ${file}`);
    };
    /** Number of brand icons on the page whose image has loaded (React Native Web keeps an <img> inside each Image). */
    const iconsDrawn = () =>
      evaluate<number>(
        `[...document.querySelectorAll('[aria-label="${APP_NAME} icon"]')].filter((e) => { const r = e.getBoundingClientRect(); const img = e.querySelector("img"); return r.width > 0 && r.height > 0 && img && img.complete && img.naturalWidth > 0; }).length`,
      );
    /** Lines of visible text, so "MARS" is matched as the name by itself and not inside another word. */
    const lines = async (): Promise<string[]> => (await evaluate<string>("document.body.innerText")).split("\n").map((l) => l.trim());
    const checkBrand = async (where: string, extra: string[] = []): Promise<void> => {
      const drawn = await waitUntil(`the ${APP_NAME} icon on ${where}`, async () => (await iconsDrawn()) || null, 5000).catch(() => 0);
      if (!drawn) problems.push(`${where}: the ${APP_NAME} icon is not drawn`);
      const seen = await lines();
      for (const want of [APP_NAME, APP_SUBTITLE, ...extra]) if (!seen.includes(want)) problems.push(`${where}: ${JSON.stringify(want)} is not shown`);
    };

    await page("Page.navigate", { url: `${origin}/` });
    await waitUntil("the token screen", () => find("Token"));
    log("token screen shown");
    await checkBrand("the sign-in screen");
    const title = await evaluate<string>("document.title");
    if (title !== APP_NAME) problems.push(`tab title is ${JSON.stringify(title)}, expected ${JSON.stringify(APP_NAME)}`);
    // The favicon must be a real icon file: serve-web.ts answers unknown paths with index.html.
    const iconHref = await evaluate<string | null>(`(document.querySelector('link[rel~="icon"]') || {}).href || null`);
    const iconBytes = iconHref ? new Uint8Array(await (await fetch(iconHref)).arrayBuffer()) : new Uint8Array();
    const isIco = iconBytes[0] === 0 && iconBytes[1] === 0 && iconBytes[2] === 1 && iconBytes[3] === 0;
    const isPng = iconBytes[0] === 0x89 && iconBytes[1] === 0x50 && iconBytes[2] === 0x4e && iconBytes[3] === 0x47;
    if (!iconHref) problems.push("the page has no favicon link");
    else if (!isIco && !isPng) problems.push(`the favicon at ${new URL(iconHref).pathname} is not an icon file`);
    log(`branding on the sign-in screen: title ${JSON.stringify(title)}, favicon ${iconHref ? new URL(iconHref).pathname : "none"} (${iconBytes.length} bytes)`);
    if (screenshotSignIn) await shoot(screenshotSignIn);
    await typeInto("Token", token);
    await click("Sign in");
    await waitUntil("the chat list", () => find("New chat"));
    log("signed in: chat list shown");
    await click("Settings");
    await waitUntil("Settings → About", () => bodyHas(`Version ${APP_VERSION}`), 5000).catch(() => null);
    await checkBrand("Settings → About", [`Version ${APP_VERSION}`]);
    await atRest("Done");
    if (screenshotAbout) await shoot(screenshotAbout);
    await click("Done");
    // The sheet slides out before it is removed; clicks meant for the chat list must not land on it.
    await waitUntil("Settings to close", async () => !(await bodyHas("Server addresses")), 5000);
    log(`Settings → About shows ${APP_NAME}, ${APP_SUBTITLE} and the version`);
    const stored = await evaluate<{ session: boolean; local: boolean }>(
      `(() => { const t = sessionStorage.getItem("ia.token"); return { session: t !== null && t.length > 0, local: Object.keys(localStorage).some((k) => (localStorage.getItem(k) || "").includes(t || "\\u0000")) }; })()`,
    );
    if (!stored.session) problems.push("token not in sessionStorage");
    if (stored.local) problems.push("token found in localStorage");
    await click("New chat");
    await waitUntil("the composer", () => find("Message"));
    await typeInto("Message", message);
    await click("Send");
    log(`sent: ${JSON.stringify(message)}`);
    await waitUntil("the reply to complete", () => bodyHas("Completed"));
    log("run completed");

    if (!realGateway) {
      // The fake reply is "Hello", a tool call, the chart, then ", world!".
      for (const piece of ["Hello", "Drew chart", ", world!"]) if (!(await bodyHas(piece))) problems.push(`reply piece ${JSON.stringify(piece)} not on the page`);
      const blob = await waitUntil(
        "the chart artifact fetched with the token into a blob: URL",
        () => evaluate<boolean>(`[...document.querySelectorAll('img, [style]')].some((e) => (e.getAttribute('src') || '').startsWith('blob:') || (e.style && String(e.style.backgroundImage).includes('blob:')))`),
        5000,
      ).catch(() => false);
      if (!blob) {
        const seen = await evaluate<string>(`JSON.stringify({ imgs: [...document.images].map((i) => i.src.slice(0, 40)), bg: [...document.querySelectorAll("*")].map((e) => getComputedStyle(e).backgroundImage).filter((b) => b && b !== "none").map((b) => b.slice(0, 40)), text: document.body.innerText.slice(-300) })`);
        problems.push(`artifact image was not loaded into a blob: URL; page has ${seen}`);
      }
      const runs = [...gw!.runs.values()];
      if (runs.length !== 1) problems.push(`expected 1 run on the gateway, found ${runs.length}`);
      log(`reply "Hello" + tool + ", world!" shown; chart.png drawn from a blob: URL: ${blob}`);
    } else {
      // The gateway's own record of the reply must be what the page shows.
      const created = (await api<{ sessions: Session[] }>("GET", "/v1/sessions")).sessions.filter((x) => !before.has(x.id));
      if (created.length !== 1) problems.push(`expected 1 new chat on the gateway, found ${created.length}`);
      const msgs = created[0] ? (await api<{ messages: ChatMessage[] }>("GET", `/v1/sessions/${created[0].id}/messages`)).messages : [];
      const reply = msgs
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.parts)
        .flatMap((part) => (part.type === "text" ? [part.text.trim()] : []))
        .filter(Boolean);
      log(`gateway transcript: ${msgs.length} messages; reply text ${JSON.stringify(reply.join(" ").slice(0, 120))}`);
      if (!reply.length) problems.push("the gateway has no reply text for the new chat");
      for (const piece of reply) {
        // Compare rendered text: markdown markers (backticks, emphasis, heading hashes, link syntax) are not on the page.
        const raw = piece.split("\n").find((l) => l.trim())!.trim();
        const line = raw.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_~]|^#+\s*|^>\s*/g, "").trim().slice(0, 60);
        if (!(await bodyHas(line))) problems.push(`reply text ${JSON.stringify(line)} is on the gateway but not on the page`);
      }
      if (!(await bodyHas(message))) problems.push("the sent message is not on the page");
    }

    if (screenshot) await shoot(screenshot);
    if (!realGateway) {
      await click("Back to chats");
      const { session } = [...gw!.sessions.values()][0]!;
      const button = await atRest("Delete chat " + (session.title || "Untitled"));
      const x = button.x - 145, y = button.y;
      await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      await evaluate("window.swipePrompts = []; window.confirm = msg => { window.swipePrompts.push(msg); return false; }");
      for (const direction of [-1, 1]) {
        await page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (const distance of [18, 42, 76, 105]) {
          await page("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + direction * distance, y }] });
        }
        await page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await Bun.sleep(200);
      }
      const prompts = await evaluate<string[]>("window.swipePrompts");
      if (prompts.length !== 2 || !prompts[0]?.startsWith("Permanently delete") || !prompts[1]?.startsWith("Archive"))
        throw Error("Swipes did not request Delete then Archive: " + JSON.stringify(prompts));
      if (!gw!.sessions.has(session.id) || session.archived) throw Error("Cancelled swipe changed the chat");
      log("Left and right touch swipes requested Delete and Archive; cancelling kept the chat.");
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  } finally {
    await cdp.send("Browser.close").catch(() => {});
    cdp.close();
    chrome.proc.kill();
    await chrome.proc.exited;
    rmSync(profile, { recursive: true, force: true });
    if (realGateway && !keep) {
      const after = (await api<{ sessions: Session[] }>("GET", "/v1/sessions").catch(() => ({ sessions: [] as Session[] }))).sessions;
      for (const s of after.filter((x) => !before.has(x.id))) {
        await api("DELETE", `/v1/sessions/${s.id}`).catch(() => {});
        log(`archived ${s.id}`);
      }
    }
    web.stop(true);
    gw?.stop();
  }
  if (problems.length) {
    console.error(`FAIL (${problems.length}):\n  ${problems.map(scrub).join("\n  ")}`);
    return 1;
  }
  log("PASS: the web export signed in, chatted and streamed the reply in headless Chrome");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(scrub(err instanceof Error ? (err.stack ?? err.message) : String(err)));
    process.exit(1);
  },
);
