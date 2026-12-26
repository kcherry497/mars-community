// Product name and subtitle (named by Kevin, 2026-12-19).
//
// Name, subtitle and version are read from app.json, so the label under the home-screen
// icon (CFBundleDisplayName, written by `expo prebuild` from `expo.name`) and the name
// the app shows on its own screens are one value and cannot drift apart.
import app from "../../app.json";

/** "MARS": the app name everywhere (home screen, sign-in screen, Settings → About, browser tab). */
export const APP_NAME: string = app.expo.name;

/** "My AI Relay System": shown under the name on the sign-in screen and in Settings → About. */
export const APP_SUBTITLE: string = app.expo.description;

export const APP_VERSION: string = app.expo.version;
