// Generates the native iOS project WITHOUT npm.
//
// `expo prebuild` needs the SDK's bare template. Expo ships it inside the installed
// package as node_modules/expo/template.tgz, and @expo/cli 58 uses that file before
// it would ever fall back to `npm pack` (resolveLocalTemplate.js). This script passes
// it explicitly with `--template`, after checking its sha512 against the pinned
// expo-template-bare-minimum release, so a changed SDK is noticed instead of used
// silently. No network access is needed.
//
// After prebuild the generated project is checked: the Info.plist's App Transport
// Security dictionary against the exact one the app needs (scripts/plist.ts), and the
// app's identity against app.json: the home-screen label (CFBundleDisplayName "MARS"),
// the bundle identifier in the Xcode project, an opaque 1024×1024 app icon and the
// splash image. The project is named after `expo.name`: ios/MARS/, ios/MARS.xcodeproj.
// On macOS the script then runs `pod install`, which creates ios/MARS.xcworkspace.
//
// Usage (from apps/mobile):
//   bun run prebuild:ios                 prebuild in place (MacBook): creates ./ios and installs pods
//   bun run prebuild:ios -- --clean      regenerate ./ios from scratch
//   bun run prebuild:ios -- --out <dir>  prebuild a copy of the app in <dir> (Linux check)
//
// The Expo CLI runs under Node (its shebang); Node 22.13+ must be on PATH. npm is not used:
// EXPO_IMAGE_UTILS_NO_SHARP=1 (see PREBUILD_ENV) stops Expo's icon generator from running
// `npm config -g get prefix` to look for a global sharp-cli.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkInfoPlist } from "./plist";
import { pngInfo } from "./png";

export { checkInfoPlist } from "./plist";

export const TEMPLATE_NAME = "expo-template-bare-minimum";
/** The template Expo SDK 58 ships (same bytes as the registry's 58.0.40, dist-tag sdk-58 on 2026-12-19). */
export const TEMPLATE_VERSION = "58.0.40";
export const TEMPLATE_INTEGRITY = "sha512-ZYt9BA/r562p+sQUiI+WNzKaej51M+RAPDcNzljTBFewJsHr7QEsXqOlrVWOhSD15kv5ffAsXrDnNQz7u4WteA==";

const appRoot = resolve(import.meta.dir, "..");

export function integrityOf(bytes: Uint8Array): string {
  return `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
}

/** node_modules/expo/template.tgz, verified against the pinned integrity. */
export function localTemplate(root: string = appRoot): string {
  const file = join(root, "node_modules", "expo", "template.tgz");
  if (!existsSync(file)) throw new Error(`${file} is missing: run \`bun install\` in apps/mobile first.`);
  const got = integrityOf(readFileSync(file));
  if (got !== TEMPLATE_INTEGRITY) {
    throw new Error(
      `${file} is not ${TEMPLATE_NAME}@${TEMPLATE_VERSION}:\n  expected ${TEMPLATE_INTEGRITY}\n  got      ${got}\n` +
        "The Expo SDK changed. Check the new template, then update TEMPLATE_VERSION and TEMPLATE_INTEGRITY.",
    );
  }
  return file;
}

function checkSdk(root: string = appRoot): void {
  const expoPkg = join(root, "node_modules", "expo", "package.json");
  if (!existsSync(expoPkg)) throw new Error("node_modules missing: run `bun install` in apps/mobile first.");
  const version = (JSON.parse(readFileSync(expoPkg, "utf8")) as { version: string }).version;
  if (version.split(".")[0] !== TEMPLATE_VERSION.split(".")[0]) {
    throw new Error(`Installed expo ${version} does not match template ${TEMPLATE_VERSION}; update TEMPLATE_VERSION/INTEGRITY.`);
  }
}

/** The prebuild command. Dependencies are already installed by bun, so Expo's install step is skipped. */
export function prebuildCommand(template: string, clean: boolean): string[] {
  return ["bunx", "expo", "prebuild", "--platform", "ios", "--no-install", "--template", template, ...(clean ? ["--clean"] : [])];
}

/**
 * Environment for the Expo CLI. With an icon and a splash image in app.json, prebuild resizes
 * images through @expo/image-utils, which first looks for a globally installed sharp-cli by
 * running `npm config -g get prefix` (measured 2026-12-19 with a trap `npm` first on PATH).
 * EXPO_IMAGE_UTILS_NO_SHARP=1 skips that lookup; the built-in pure-JS resizer is used instead.
 */
export const PREBUILD_ENV: Readonly<Record<string, string>> = { EXPO_NO_TELEMETRY: "1", CI: "1", EXPO_IMAGE_UTILS_NO_SHARP: "1" };

/** What the generated project must say about the app; read from app.json so the two cannot disagree. */
export interface AppIdentity {
  /** `expo.name`: the Xcode project name and the label under the home-screen icon. */
  name: string;
  /** `expo.ios.bundleIdentifier`. */
  bundleIdentifier: string;
}

export function appIdentity(root: string = appRoot): AppIdentity {
  const cfg = JSON.parse(readFileSync(join(root, "app.json"), "utf8")) as { expo?: { name?: string; ios?: { bundleIdentifier?: string } } };
  const name = cfg.expo?.name;
  const bundleIdentifier = cfg.expo?.ios?.bundleIdentifier;
  if (!name || !bundleIdentifier) throw new Error("app.json needs expo.name and expo.ios.bundleIdentifier");
  return { name, bundleIdentifier };
}

/** The app folders under ios/ (each holds an Info.plist). Exactly one is expected. */
export function appProjects(iosDir: string): string[] {
  return readdirSync(iosDir)
    .filter((d) => existsSync(join(iosDir, d, "Info.plist")))
    .sort();
}

/** Every PRODUCT_BUNDLE_IDENTIFIER value in a project.pbxproj (one per build configuration). */
export function bundleIdentifiers(pbxproj: string): string[] {
  return [...pbxproj.matchAll(/\bPRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\n]+)"?\s*;/g)].map((m) => m[1]!.trim());
}

/**
 * The folder name Expo derives from an app name, closely enough to compare: letters and digits
 * only ("MARS" stays "MARS", "My App" becomes "MyApp", "Café" becomes "Cafe").
 */
export function projectFolderName(appName: string): string {
  return appName.normalize("NFKD").replace(/[^A-Za-z0-9]/g, "");
}

/**
 * Problems with the generated project that Info.plist does not show: its folder name, the bundle
 * identifier Xcode signs with, the app icon and the splash image. Empty when everything matches `identity`.
 */
export function checkNativeProject(iosDir: string, project: string, identity: AppIdentity): string[] {
  const problems: string[] = [];
  // A prebuild without --clean keeps the folder of an earlier app name and only rewrites its contents.
  const expected = projectFolderName(identity.name);
  if (expected && projectFolderName(project) !== expected) {
    problems.push(`project folder: expected ios/${expected}, found ios/${project} (left from another app name; regenerate with: bun run prebuild:ios -- --clean)`);
  }

  const pbxproj = join(iosDir, `${project}.xcodeproj`, "project.pbxproj");
  if (!existsSync(pbxproj)) {
    problems.push(`${project}.xcodeproj/project.pbxproj is missing`);
  } else {
    const ids = bundleIdentifiers(readFileSync(pbxproj, "utf8"));
    if (!ids.length) problems.push("PRODUCT_BUNDLE_IDENTIFIER: not set in the Xcode project");
    for (const id of new Set(ids)) {
      if (id !== identity.bundleIdentifier) problems.push(`PRODUCT_BUNDLE_IDENTIFIER: expected ${identity.bundleIdentifier}, found ${id}`);
    }
  }

  const assets = join(iosDir, project, "Images.xcassets");
  const icon = join(assets, "AppIcon.appiconset", "App-Icon-1024x1024@1x.png");
  if (!existsSync(icon)) {
    problems.push("AppIcon: App-Icon-1024x1024@1x.png is missing (app.json has no usable `icon`)");
  } else {
    try {
      const png = pngInfo(readFileSync(icon));
      if (png.width !== 1024 || png.height !== 1024) problems.push(`AppIcon: expected 1024x1024, found ${png.width}x${png.height}`);
      if (png.hasAlpha) problems.push("AppIcon: has an alpha channel (iOS draws transparent icon pixels black; App Store Connect rejects them)");
    } catch (err) {
      problems.push(`AppIcon: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!existsSync(join(assets, "SplashScreenLogo.imageset", "image.png"))) {
    problems.push("Splash: SplashScreenLogo.imageset/image.png is missing (the expo-splash-screen plugin did not run)");
  }
  if (!existsSync(join(assets, "SplashScreenBackground.colorset", "Contents.json"))) {
    problems.push("Splash: SplashScreenBackground.colorset is missing (the launch screen would be white)");
  }
  return problems;
}

/** CocoaPods only exists on macOS; there `pod install` creates the .xcworkspace that Xcode and `expo run:ios` open. */
export function installsPods(platform: NodeJS.Platform): boolean {
  return platform === "darwin";
}

/** Copies the app (without generated/installed folders) to `out` and links node_modules. */
function copyApp(out: string): void {
  const skip = new Set(["node_modules", "ios", "android", ".expo", "dist", ".expo-template"]);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const name of readdirSync(appRoot)) {
    if (skip.has(name)) continue;
    cpSync(join(appRoot, name), join(out, name), { recursive: true });
  }
  symlinkSync(join(appRoot, "node_modules"), join(out, "node_modules"), "dir");
}

async function run(cmd: string[], cwd: string): Promise<number> {
  console.log(`$ ${cmd.join(" ")}   (in ${cwd})`);
  const proc = Bun.spawn(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, ...PREBUILD_ENV } });
  return proc.exited;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? resolve(args[outIdx + 1] ?? "") : null;
  if (outIdx >= 0 && !args[outIdx + 1]) throw new Error("--out needs a directory");
  const clean = args.includes("--clean");

  checkSdk();
  const tgz = localTemplate();
  console.log(`Template ${TEMPLATE_NAME}@${TEMPLATE_VERSION} (${TEMPLATE_INTEGRITY.slice(0, 22)}…) at ${tgz}`);

  const cwd = out ?? appRoot;
  if (out) copyApp(out);
  const code = await run(prebuildCommand(tgz, clean), cwd);
  if (code !== 0) return code;

  const iosDir = join(cwd, "ios");
  const identity = appIdentity(cwd);
  const projects = appProjects(iosDir);
  if (!projects.length) throw new Error(`No Info.plist under ${iosDir}`);
  if (projects.length > 1) {
    // Left over from a prebuild under another app name: Xcode would still offer the old project.
    console.error(`${iosDir} holds more than one app project (${projects.join(", ")}). Regenerate it: bun run prebuild:ios -- --clean`);
    return 1;
  }
  const project = projects[0]!;
  const plistPath = join(iosDir, project, "Info.plist");
  const problems = [...checkInfoPlist(readFileSync(plistPath, "utf8"), identity.name), ...checkNativeProject(iosDir, project, identity)];
  if (problems.length) {
    console.error(`Native project check FAILED (${join(iosDir, project)}):\n  ${problems.join("\n  ")}`);
    return 1;
  }
  console.log(`Native project check passed: ${plistPath} (${identity.name}, ${identity.bundleIdentifier}, ATS, icon, splash)`);

  if (!installsPods(process.platform)) {
    console.log("Not on macOS: skipped `pod install` (the .xcworkspace is created on the Mac by this same command).");
    return 0;
  }
  const pods = await run(["pod", "install"], iosDir);
  if (pods !== 0) {
    console.error("`pod install` failed. If CocoaPods reports a stale spec repo: cd ios && pod install --repo-update");
    return pods;
  }
  const workspace = readdirSync(iosDir).find((d) => d.endsWith(".xcworkspace"));
  if (!workspace) {
    console.error(`pod install finished but no .xcworkspace is in ${iosDir}`);
    return 1;
  }
  console.log(`Pods installed: ${join(iosDir, workspace)}. Next: bun run ios:release (or bun run ios).`);
  return 0;
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
