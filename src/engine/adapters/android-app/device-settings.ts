// Checked settings for opening an `android-app` session on a physical Android
// device (RFC 0017 G1, G2, G4, G7, G10 and section 3 step 1).
//
// Runs before any shell command reaches `adb`, so a missing allowlist, missing
// app id, unlisted app, system app under test, or mistyped rate limit refuses
// cleanly without touching the device. Emulator sessions require none of these
// variables.

import { NativeDeviceError } from "./device.js";
import {
  ANDROID_APP_ID_ENV,
  ANDROID_DEVICE_ALLOWLIST_ENV,
  ANDROID_DEVICE_APPS_ENV,
  ANDROID_SERIAL_ENV,
  androidDeviceAllowlistFrom,
  androidDeviceAppsFrom,
  androidDeviceUrlSchemesFrom,
  deviceClassOf,
  namedAndroidDeviceSerial,
  onAndroidAppList,
} from "./device-config.js";
import { androidDeviceLimitsFrom, type AndroidDeviceLimits } from "./device-limits.js";

/** Package prefixes always classified as Android system apps (RFC 0017 G4, D7). */
export const SYSTEM_APP_PREFIXES = ["android.", "com.android.", "com.google.android."] as const;

/** Case-sensitive check for the built-in Android system package prefixes. */
export function isSystemAppPrefix(packageName: string): boolean {
  return (
    packageName === "android" ||
    SYSTEM_APP_PREFIXES.some((prefix) => packageName.startsWith(prefix))
  );
}

export interface AndroidDeviceSettings {
  /** The exact allowlisted `adb devices` serial. */
  serial: string;
  /** `BROWX_ANDROID_DEVICE_APPS` (exact, case-sensitive). */
  apps: readonly string[];
  /** `BROWX_ANDROID_APP_ID` (required, on `apps`, not a system prefix). */
  appId: string;
  /** `BROWX_ANDROID_DEVICE_URL_SCHEMES` (empty refuses every deep link). */
  schemes: readonly string[];
  /** Per-session rate limits (`BROWX_ANDROID_DEVICE_MAX_*`). */
  limits: AndroidDeviceLimits;
}

/** Resolve the physical serial to drive, or throw `android-device-not-allowlisted`
 *  without echoing any physical serial or `host:port` endpoint. */
function resolveAllowedPhysicalSerial(env: NodeJS.ProcessEnv): string {
  const allowlist = androidDeviceAllowlistFrom(env);
  const requested = env[ANDROID_SERIAL_ENV]?.trim();

  if (allowlist.length === 0) {
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      `${ANDROID_DEVICE_ALLOWLIST_ENV} is empty. List the phone's exact \`adb devices\` serial ` +
        "there (never a model name), together with " +
        `${ANDROID_DEVICE_APPS_ENV} and ${ANDROID_APP_ID_ENV}, to drive a physical Android device.`,
    );
  }

  if (allowlist.some((entry) => deviceClassOf(entry) === "emulator")) {
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      `${ANDROID_DEVICE_ALLOWLIST_ENV} is for physical devices only and must not contain ` +
        "`emulator-<port>` serials. Remove emulator entries from it and use " +
        `${ANDROID_SERIAL_ENV} if several emulators are attached.`,
    );
  }

  const serial = namedAndroidDeviceSerial(env);
  if (!serial) {
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      requested
        ? `${ANDROID_SERIAL_ENV} is not on ${ANDROID_DEVICE_ALLOWLIST_ENV}. Name an exact serial from the allowlist.`
        : `${ANDROID_DEVICE_ALLOWLIST_ENV} lists more than one device. Name one with ${ANDROID_SERIAL_ENV}.`,
    );
  }

  return serial;
}

/** Validate `BROWX_ANDROID_APP_ID` against `BROWX_ANDROID_DEVICE_APPS` and system prefixes. */
function resolveAppUnderTest(env: NodeJS.ProcessEnv, apps: readonly string[]): string {
  const appId = env[ANDROID_APP_ID_ENV]?.trim();
  if (!appId) {
    throw new NativeDeviceError(
      "android-app-no-package",
      `driving a physical Android device requires ${ANDROID_APP_ID_ENV} to name the app under ` +
        `test, listed verbatim in ${ANDROID_DEVICE_APPS_ENV}.`,
    );
  }

  if (isSystemAppPrefix(appId)) {
    throw new NativeDeviceError(
      "android-device-system-app",
      `"${appId}" is an Android system app, and a physical-device session never opens directly ` +
        "on a system app. Open the session on your own app; to reach a system app, list it " +
        `verbatim in ${ANDROID_DEVICE_APPS_ENV} and launch it with \`app_launch\`, which asks a person every time.`,
    );
  }

  if (!onAndroidAppList(apps, appId)) {
    throw new NativeDeviceError(
      "android-device-app-not-allowed",
      `${ANDROID_APP_ID_ENV} "${appId}" is not on ${ANDROID_DEVICE_APPS_ENV}. List the exact ` +
        "case-sensitive package name there (no wildcard and no prefix match).",
    );
  }

  return appId;
}

/** Validate all physical-device settings from `env`, throwing on the first refusal
 *  before any `adb` command runs. */
export function androidDeviceSettingsFrom(env: NodeJS.ProcessEnv): AndroidDeviceSettings {
  const serial = resolveAllowedPhysicalSerial(env);
  const apps = androidDeviceAppsFrom(env);
  const appId = resolveAppUnderTest(env, apps);
  const schemes = androidDeviceUrlSchemesFrom(env);
  const limits = androidDeviceLimitsFrom(env);
  return { serial, apps, appId, schemes, limits };
}

export type AndroidSessionTarget =
  { kind: "emulator"; serial?: string } | { kind: "device"; settings: AndroidDeviceSettings };

/** Decide whether `open_session({ engine: "android-app" })` targets an emulator
 *  or an allowlisted physical device (RFC 0017 D2: no target switch variable;
 *  the serial and allowlist decide). Emulator launches never read physical-device
 *  settings. */
export function resolveAndroidSessionTarget(env: NodeJS.ProcessEnv): AndroidSessionTarget {
  const requested = env[ANDROID_SERIAL_ENV]?.trim();
  if (requested) {
    if (deviceClassOf(requested) === "emulator") {
      return { kind: "emulator", serial: requested };
    }
    return { kind: "device", settings: androidDeviceSettingsFrom(env) };
  }
  if (androidDeviceAllowlistFrom(env).length > 0) {
    return { kind: "device", settings: androidDeviceSettingsFrom(env) };
  }
  return { kind: "emulator" };
}
