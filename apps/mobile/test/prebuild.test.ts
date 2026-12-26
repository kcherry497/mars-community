import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkInfoPlist, parsePlist } from "../scripts/plist";
import { appIdentity, appProjects, bundleIdentifiers, checkNativeProject, installsPods, integrityOf, localTemplate, prebuildCommand, PREBUILD_ENV, projectFolderName, TEMPLATE_INTEGRITY } from "../scripts/prebuild-ios";

const appRoot = resolve(import.meta.dir, "..");
/** Info.plist written by `expo prebuild` for this app.json (Expo SDK 58). */
const good = readFileSync(join(import.meta.dir, "fixtures", "Info.plist"), "utf8");

/** Replaces the first `<key>name</key>` + value element with `replacement` (key + value). */
function swap(xml: string, from: string, to: string): string {
  if (!xml.includes(from)) throw new Error(`fixture lacks ${from}`);
  return xml.replace(from, to);
}

describe("Info.plist gate", () => {
  test("the plist prebuild writes for this app passes", () => {
    expect(checkInfoPlist(good)).toEqual([]);
  });

  test("NSAllowsLocalNetworking set to false fails (Metro and LAN dev loads break)", () => {
    const bad = swap(good, "<key>NSAllowsLocalNetworking</key>\n      <true/>", "<key>NSAllowsLocalNetworking</key>\n      <false/>");
    expect(checkInfoPlist(bad)).toEqual(["NSAppTransportSecurity.NSAllowsLocalNetworking: expected true, found false"]);
  });

  test("additional ATS exceptions fail", () => {
    const arbitrary = swap(good, "<key>NSAllowsLocalNetworking</key>", "<key>NSAllowsArbitraryLoads</key>\n      <true/>\n      <key>NSAllowsLocalNetworking</key>");
    expect(checkInfoPlist(arbitrary)).toEqual(["NSAppTransportSecurity.NSAllowsArbitraryLoads: not allowed (found true)"]);
    const extra = swap(good, "<key>NSAllowsLocalNetworking</key>", "<key>NSExceptionDomains</key><dict/><key>NSAllowsLocalNetworking</key>");
    expect(checkInfoPlist(extra)).toEqual(["NSAppTransportSecurity.NSExceptionDomains: not allowed (found {})"]);
  });

  test("missing or empty usage strings and broken XML fail", () => {
    const empty = swap(good, "<string>Connects to your assistant server on your home Wi-Fi.</string>", "<string></string>");
    expect(checkInfoPlist(empty)).toEqual(['NSLocalNetworkUsageDescription: expected a non-empty string, found ""']);
    expect(checkInfoPlist(good.replace("</dict>\n</plist>", "</plist>"))[0]).toContain("not a valid XML plist");
  });

  test("the home-screen label must be the app name from app.json (MARS)", () => {
    expect(checkInfoPlist(good, "MARS")).toEqual([]);
    const old = swap(good, "<key>CFBundleDisplayName</key>\n    <string>MARS</string>", "<key>CFBundleDisplayName</key>\n    <string>Assistant</string>");
    expect(checkInfoPlist(old, "MARS")).toEqual(['CFBundleDisplayName: expected "MARS", found "Assistant"']);
    const none = swap(good, "<key>CFBundleDisplayName</key>\n    <string>MARS</string>\n", "");
    expect(checkInfoPlist(none, "MARS")).toEqual(['CFBundleDisplayName: expected "MARS", found nothing']);
  });

  test("parsePlist reads every value type", () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE plist><plist version="1.0"><dict><key>a</key><array><integer>3</integer><real>1.5</real><string>x &amp; y</string><string/><false/></array><key>b</key><dict/></dict></plist>`;
    expect(parsePlist(xml)).toEqual({ a: [3, 1.5, "x & y", "", false], b: {} });
  });
});

describe("prebuild without npm", () => {
  test("the template is Expo's own node_modules/expo/template.tgz, checked against the pinned sha512", () => {
    const file = localTemplate(appRoot);
    expect(file).toBe(join(appRoot, "node_modules", "expo", "template.tgz"));
    expect(integrityOf(readFileSync(file))).toBe(TEMPLATE_INTEGRITY);
  });

  test("a missing template, or one that does not match the pin, is refused", () => {
    expect(() => localTemplate(join(import.meta.dir, "fixtures"))).toThrow("is missing");
    const root = mkdtempSync(join(tmpdir(), "ia-template-"));
    try {
      mkdirSync(join(root, "node_modules", "expo"), { recursive: true });
      writeFileSync(join(root, "node_modules", "expo", "template.tgz"), "not the template");
      expect(() => localTemplate(root)).toThrow("is not expo-template-bare-minimum@58.0.40");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the command passes the local template and skips Expo's install step", () => {
    const cmd = prebuildCommand("/x/node_modules/expo/template.tgz", false);
    expect(cmd).toEqual(["bunx", "expo", "prebuild", "--platform", "ios", "--no-install", "--template", "/x/node_modules/expo/template.tgz"]);
    expect(cmd.join(" ")).not.toMatch(/\bnpm\b|\bnpx\b|registry/);
    expect(prebuildCommand("t.tgz", true).at(-1)).toBe("--clean");
  });

  test("the Expo CLI is told not to look for a global sharp-cli (that lookup runs `npm config -g get prefix`)", () => {
    expect(PREBUILD_ENV.EXPO_IMAGE_UTILS_NO_SHARP).toBe("1");
    const scripts = (JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    // Web export writes the favicon through the same image code; `expo run:ios` can fall back to prebuild.
    for (const name of ["export:web", "ios", "ios:device", "ios:release"]) expect(scripts[name]).toStartWith("EXPO_IMAGE_UTILS_NO_SHARP=1 expo ");
  });

  test("pods are installed on macOS (that is what creates ios/MARS.xcworkspace), not on Linux", () => {
    expect(installsPods("darwin")).toBe(true);
    expect(installsPods("linux")).toBe(false);
  });
});

describe("generated project identity (name, bundle id, icon, splash)", () => {
  const MARS: { name: string; bundleIdentifier: string } = { name: "MARS", bundleIdentifier: "com.kcherry.mars" };
  /** A 1x1 RGBA PNG: too small for an app icon, and it has an alpha channel. */
  const TINY_RGBA = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const pbxproj = (id: string): string =>
    `\t\t\tbuildSettings = {\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "${id}";\n\t\t\t\tPRODUCT_NAME = "MARS";\n\t\t\t};\n\t\t\tbuildSettings = {\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${id};\n\t\t\t};\n`;

  /** ios/ as `expo prebuild` lays it out for this app, with the real icon from assets/. */
  function fakeIos(project = "MARS", bundleId = "com.kcherry.mars"): string {
    const ios = mkdtempSync(join(tmpdir(), "ia-ios-"));
    const assets = join(ios, project, "Images.xcassets");
    mkdirSync(join(ios, `${project}.xcodeproj`), { recursive: true });
    mkdirSync(join(assets, "AppIcon.appiconset"), { recursive: true });
    mkdirSync(join(assets, "SplashScreenLogo.imageset"), { recursive: true });
    mkdirSync(join(assets, "SplashScreenBackground.colorset"), { recursive: true });
    writeFileSync(join(ios, project, "Info.plist"), good);
    writeFileSync(join(ios, `${project}.xcodeproj`, "project.pbxproj"), pbxproj(bundleId));
    copyFileSync(join(appRoot, "assets", "icon.png"), join(assets, "AppIcon.appiconset", "App-Icon-1024x1024@1x.png"));
    writeFileSync(join(assets, "SplashScreenLogo.imageset", "image.png"), TINY_RGBA);
    writeFileSync(join(assets, "SplashScreenBackground.colorset", "Contents.json"), "{}");
    return ios;
  }

  test("app.json names the app MARS with bundle id com.kcherry.mars", () => {
    expect(appIdentity(appRoot)).toEqual(MARS);
  });

  test("a project generated from app.json passes", () => {
    const ios = fakeIos();
    try {
      expect(appProjects(ios)).toEqual(["MARS"]);
      expect(checkNativeProject(ios, "MARS", MARS)).toEqual([]);
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  });

  test("a project left over from the old name or bundle id fails", () => {
    const ios = fakeIos("Assistant", "com.kcherry.assistant");
    try {
      expect(checkNativeProject(ios, "Assistant", MARS)).toEqual([
        "project folder: expected ios/MARS, found ios/Assistant (left from another app name; regenerate with: bun run prebuild:ios -- --clean)",
        "PRODUCT_BUNDLE_IDENTIFIER: expected com.kcherry.mars, found com.kcherry.assistant",
      ]);
      // A second app folder next to it is what a prebuild without --clean leaves behind after a rename.
      mkdirSync(join(ios, "MARS"));
      writeFileSync(join(ios, "MARS", "Info.plist"), good);
      expect(appProjects(ios)).toEqual(["Assistant", "MARS"]);
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  });

  test("the folder check follows Expo's naming: letters and digits of the app name", () => {
    expect(projectFolderName("MARS")).toBe("MARS");
    expect(projectFolderName("My App")).toBe("MyApp");
    expect(projectFolderName("Café 2")).toBe("Cafe2");
    const ios = fakeIos("MyApp");
    try {
      expect(checkNativeProject(ios, "MyApp", { name: "My App", bundleIdentifier: "com.kcherry.mars" })).toEqual([]);
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  });

  test("bundle identifiers are read from every build configuration, quoted or not", () => {
    expect(bundleIdentifiers(pbxproj("com.kcherry.mars"))).toEqual(["com.kcherry.mars", "com.kcherry.mars"]);
    expect(bundleIdentifiers('PRODUCT_NAME = "MARS";')).toEqual([]);
    const ios = fakeIos();
    try {
      writeFileSync(join(ios, "MARS.xcodeproj", "project.pbxproj"), 'PRODUCT_NAME = "MARS";\n');
      expect(checkNativeProject(ios, "MARS", MARS)).toEqual(["PRODUCT_BUNDLE_IDENTIFIER: not set in the Xcode project"]);
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  });

  test("an icon that is not 1024x1024 or has an alpha channel, or a missing icon or splash, fails", () => {
    const ios = fakeIos();
    try {
      const assets = join(ios, "MARS", "Images.xcassets");
      const icon = join(assets, "AppIcon.appiconset", "App-Icon-1024x1024@1x.png");
      writeFileSync(icon, TINY_RGBA);
      expect(checkNativeProject(ios, "MARS", MARS)).toEqual([
        "AppIcon: expected 1024x1024, found 1x1",
        "AppIcon: has an alpha channel (iOS draws transparent icon pixels black; App Store Connect rejects them)",
      ]);
      writeFileSync(icon, "not a png");
      expect(checkNativeProject(ios, "MARS", MARS)).toEqual(["AppIcon: not a PNG file"]);
      rmSync(icon);
      rmSync(join(assets, "SplashScreenLogo.imageset"), { recursive: true });
      rmSync(join(assets, "SplashScreenBackground.colorset"), { recursive: true });
      expect(checkNativeProject(ios, "MARS", MARS)).toEqual([
        "AppIcon: App-Icon-1024x1024@1x.png is missing (app.json has no usable `icon`)",
        "Splash: SplashScreenLogo.imageset/image.png is missing (the expo-splash-screen plugin did not run)",
        "Splash: SplashScreenBackground.colorset is missing (the launch screen would be white)",
      ]);
    } finally {
      rmSync(ios, { recursive: true, force: true });
    }
  });
});
