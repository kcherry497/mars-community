# MARS for iPhone

Clone the full repository so Metro can resolve the server contract in `shared/src`. On a Mac with Xcode, CocoaPods, Bun and Node.js 22.13 or later, run these commands from the repository root.

```sh
cd apps/mobile
bun install --frozen-lockfile
export EXPO_PUBLIC_MARS_SELF_HOSTED=1
bun run prebuild:ios
open ios/MARS.xcworkspace
```

For builds launched from Xcode, also set `EXPO_PUBLIC_MARS_SELF_HOSTED=1` in a local `.env.local` file in this directory so Expo bundles the server setup screen. In Xcode, select the MARS target, choose your signing team and use a bundle identifier you control. Set the identifier in `app.json` before prebuilding if you want it to persist across regenerations. Select your paired iPhone and run the app.

Enter the HTTPS address and port shown by your MARS installer. Follow the [server setup instructions](../../README.md) for certificate trust and QR enrollment. Keep the enrollment QR private.

Run `bun run typecheck` and `bun test` from this directory to check the client.
