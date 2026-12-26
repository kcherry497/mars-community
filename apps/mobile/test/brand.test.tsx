// Branding: the app is "MARS" with the subtitle "My AI Relay System" (Kevin, 2026-12-19).
// Checks app.json, the image assets, and what the brand header renders. The rendered
// screens themselves (sign-in, Settings → About) are checked in headless Chrome by
// scripts/smoke-web.ts.
import { describe, expect, mock, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_NAME, APP_SUBTITLE, APP_VERSION } from "../src/lib/brand";
import { meanColor, pngInfo, pngPixels } from "../scripts/png";

// The UI is written against react-native; under Bun the web implementation stands in for it.
mock.module("react-native", () => require("react-native-web"));

const appRoot = resolve(import.meta.dir, "..");

interface SplashOptions {
  image: string;
  imageWidth: number;
  resizeMode: string;
  backgroundColor: string;
}

interface AppJson {
  expo: {
    name: string;
    slug: string;
    description: string;
    icon: string;
    ios: { bundleIdentifier: string };
    web: { favicon: string };
    plugins: Array<string | [string, Record<string, unknown>]>;
  };
}

const app = (JSON.parse(readFileSync(join(appRoot, "app.json"), "utf8")) as AppJson).expo;
const asset = (rel: string): Uint8Array => readFileSync(join(appRoot, rel));

function splashOptions(): SplashOptions {
  const entry = app.plugins.find((p) => Array.isArray(p) && p[0] === "expo-splash-screen");
  if (!Array.isArray(entry)) throw new Error("app.json has no expo-splash-screen plugin entry");
  return entry[1] as unknown as SplashOptions;
}

const hex = ([r, g, b]: [number, number, number]): string => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`.toUpperCase();

describe("app.json", () => {
  test("the app is MARS, subtitle My AI Relay System, slug mars, bundle id com.kcherry.mars", () => {
    expect(app.name).toBe("MARS");
    expect(app.description).toBe("My AI Relay System");
    expect(app.slug).toBe("mars");
    expect(app.ios.bundleIdentifier).toBe("com.kcherry.mars");
  });

  test("the screens read the name and subtitle from app.json, so they match the home-screen label", () => {
    expect(APP_NAME).toBe("MARS");
    expect(APP_SUBTITLE).toBe("My AI Relay System");
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("icon, splash and favicon", () => {
  test("the app icon is a 1024x1024 RGB PNG with no alpha channel", () => {
    expect(app.icon).toBe("./assets/icon.png");
    const info = pngInfo(asset(app.icon));
    expect({ width: info.width, height: info.height, bitDepth: info.bitDepth, colorType: info.colorType }).toEqual({ width: 1024, height: 1024, bitDepth: 8, colorType: 2 });
    expect(info.hasAlpha).toBe(false);
    expect(info.chunks).not.toContain("tRNS");
  });

  test("the splash shows the icon art on the icon's own navy: its background colour is the colour of all four icon corners", () => {
    const splash = splashOptions();
    expect(splash.image).toBe(app.icon);
    expect(splash.resizeMode).toBe("contain");
    expect(splash.imageWidth).toBeGreaterThanOrEqual(200);
    expect(splash.backgroundColor).toMatch(/^#[0-9A-F]{6}$/);
    const px = pngPixels(asset(app.icon));
    const far = px.info.width - 16;
    const corners = [meanColor(px, 0, 0, 16), meanColor(px, far, 0, 16), meanColor(px, 0, far, 16), meanColor(px, far, far, 16)];
    expect(corners.map(hex)).toEqual([splash.backgroundColor, splash.backgroundColor, splash.backgroundColor, splash.backgroundColor]);
  });

  test("the in-app logo and the web favicon are square PNGs cut from the icon", () => {
    expect(app.web.favicon).toBe("./assets/favicon.png");
    const logo = pngInfo(asset("assets/logo.png"));
    // Drawn 96 pt wide on the sign-in screen: 288 px covers a 3x iPhone screen.
    expect({ width: logo.width, height: logo.height }).toEqual({ width: 288, height: 288 });
    const favicon = pngInfo(asset(app.web.favicon));
    expect(favicon.width).toBe(favicon.height);
    expect(favicon.width).toBeGreaterThanOrEqual(48);
    // Same art, not a placeholder: the small images keep the icon's navy corners.
    const navy = splashOptions().backgroundColor;
    for (const rel of ["assets/logo.png", app.web.favicon]) {
      const [r, g, b] = meanColor(pngPixels(asset(rel)), 0, 0, 4);
      const want = [1, 3, 5].map((i) => parseInt(navy.slice(i, i + 2), 16));
      expect(Math.max(Math.abs(r - want[0]!), Math.abs(g - want[1]!), Math.abs(b - want[2]!))).toBeLessThanOrEqual(3);
    }
  });
});

describe("brand header", () => {
  const render = async (variant?: "large" | "compact"): Promise<string> => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { BrandHeader } = await import("../src/ui/Brand");
    return renderToStaticMarkup(<BrandHeader variant={variant} />);
  };
  /** Visible text of the markup, one entry per element. */
  const texts = (html: string): string[] => [...html.matchAll(/>([^<>]+)</g)].map((m) => m[1]!);

  test("the sign-in header shows the icon, MARS as a heading, and the subtitle", async () => {
    const html = await render();
    expect(texts(html)).toEqual(["MARS", "My AI Relay System"]);
    expect(html).toMatch(/<h1[^>]*role="heading"[^>]*>MARS<\/h1>/);
    expect(html).toContain('aria-label="MARS icon"');
    // 96 pt, corners rounded like the home-screen icon.
    expect(html).toMatch(/aria-label="MARS icon"[^>]*style="[^"]*width:96px;height:96px/);
  });

  test("the About row in Settings adds the version", async () => {
    const html = await render("compact");
    expect(texts(html)).toEqual(["MARS", "My AI Relay System", `Version ${APP_VERSION}`]);
    expect(html).toContain('aria-label="MARS icon"');
  });

  test("the sign-in screen and Settings → About render the header; no screen still says “Assistant” as the app name", () => {
    const ui = (name: string): string => readFileSync(join(appRoot, "src", "ui", name), "utf8");
    expect(ui("TokenScreen.tsx")).toContain("<BrandHeader />");
    expect(ui("SettingsSheet.tsx")).toContain('<BrandHeader variant="compact" />');
    for (const name of ["TokenScreen.tsx", "SettingsSheet.tsx", "SessionsScreen.tsx", "ChatScreen.tsx"]) expect(ui(name)).not.toMatch(/>\s*Assistant\s*</);
    expect(existsSync(join(appRoot, "assets", "logo.png"))).toBe(true);
  });
});
