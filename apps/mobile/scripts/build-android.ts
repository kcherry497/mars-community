// Generate a release APK signed by the same private key on every build from this host.
import { $ } from "bun";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { DEFAULT_ENDPOINTS } from "../src/lib/endpoints";
import { PREBUILD_ENV, localTemplate } from "./prebuild-ios";

const root = resolve(import.meta.dir, "..");
process.chdir(root);
Object.assign(process.env, PREBUILD_ENV);
const sdk = process.env.ANDROID_HOME ?? join(homedir(), "Android", "Sdk");
process.env.ANDROID_HOME = sdk;
await $`bunx expo prebuild --platform android --no-install --template ${localTemplate()}`;
const main = join(root, "android/app/src/main");
const resource = join(main, "res/xml");
mkdirSync(resource, { recursive: true });
const domains = DEFAULT_ENDPOINTS.map(url => `    <domain includeSubdomains="false">${new URL(url).hostname}</domain>`).join("\n");
writeFileSync(join(resource, "mars_network.xml"), `<network-security-config>
  <base-config cleartextTrafficPermitted="false"/>
  <domain-config cleartextTrafficPermitted="true">
${domains}
  </domain-config>
</network-security-config>\n`);
const manifest = join(main, "AndroidManifest.xml");
let xml = readFileSync(manifest, "utf8");
if (!xml.includes('android:networkSecurityConfig="@xml/mars_network"')) {
  xml = xml.replace("<application ", '<application android:networkSecurityConfig="@xml/mars_network" ');
  writeFileSync(manifest, xml);
}
await $`./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a,x86_64 --max-workers=6 --console=plain`.cwd(join(root, "android"));

const privateDir = join(homedir(), ".config", "mars-android-signing");
mkdirSync(privateDir, { recursive: true, mode: 0o700 });
const key = join(privateDir, "release.p12");
const pass = join(privateDir, "keystore.pass");
if (!existsSync(pass)) {
  if (existsSync(key)) throw Error("Restore the existing MARS signing password before continuing.");
  writeFileSync(pass, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
}
if (!existsSync(key)) {
  await $`keytool -genkeypair -storetype PKCS12 -keystore ${key} -storepass:file ${pass} -keypass:file ${pass} -alias mars -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=MARS Android"`;
}
const dist = join(root, "dist");
mkdirSync(dist, {recursive:true});
const output = join(dist,"MARS-Android.apk");
const apkSigner = join(sdk, "build-tools", "37.0.0", "apksigner");
await $`${apkSigner} sign --ks ${key} --ks-pass ${"file:"+pass} --out ${output} android/app/build/outputs/apk/release/app-release.apk`;
await $`${apkSigner} verify --verbose ${output}`;
console.log(output);
