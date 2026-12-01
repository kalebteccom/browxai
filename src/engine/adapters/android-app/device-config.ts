// Serial classification and emulator-only selection for `android-app`.
//
// `adb devices` lists emulators as `emulator-<port>` and physical devices as
// hardware serials, `host:port`, or wireless-debugging names. Anything that is
// not provably an emulator is classified as `"device"` and refused before any
// shell command touches it.

import type { AdbDevice } from "../adb.js";
import { isEmulatorSerial } from "./adb-commands.js";
import { NativeDeviceError } from "./device.js";

/** The env override for which Android emulator or allowlisted device a session leases. */
export const ANDROID_SERIAL_ENV = "BROWX_ANDROID_APP_SERIAL";
/** Env-only comma-separated exact `adb devices` serials allowed for physical devices. */
export const ANDROID_DEVICE_ALLOWLIST_ENV = "BROWX_ANDROID_DEVICE_ALLOWLIST";
/** Env-only comma-separated exact case-sensitive Android package names allowed on a physical device. */
export const ANDROID_DEVICE_APPS_ENV = "BROWX_ANDROID_DEVICE_APPS";
/** Env-only package name of the app under test, required for physical devices. */
export const ANDROID_APP_ID_ENV = "BROWX_ANDROID_APP_ID";
/** Env-only comma-separated deep-link URL schemes allowed on a physical device. Empty refuses all. */
export const ANDROID_DEVICE_URL_SCHEMES_ENV = "BROWX_ANDROID_DEVICE_URL_SCHEMES";

export type AndroidDeviceClass = "emulator" | "device";

/** Parse a comma-separated list of exact ids, trimming entries and dropping blanks/duplicates. */
export function parseExactList(raw: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** `BROWX_ANDROID_DEVICE_ALLOWLIST`: exact `adb devices` serials. Never matches a model. */
export function androidDeviceAllowlistFrom(env: NodeJS.ProcessEnv): string[] {
  return parseExactList(env[ANDROID_DEVICE_ALLOWLIST_ENV]);
}

/** `BROWX_ANDROID_DEVICE_APPS`: exact case-sensitive Android package names. */
export function androidDeviceAppsFrom(env: NodeJS.ProcessEnv): string[] {
  return parseExactList(env[ANDROID_DEVICE_APPS_ENV]);
}

/** `BROWX_ANDROID_DEVICE_URL_SCHEMES`: lowercased schemes without trailing colon. */
export function androidDeviceUrlSchemesFrom(env: NodeJS.ProcessEnv): string[] {
  return parseExactList(env[ANDROID_DEVICE_URL_SCHEMES_ENV]?.toLowerCase()).map((s) =>
    s.replace(/:+$/, ""),
  );
}

/** Exact serial membership check against `BROWX_ANDROID_DEVICE_ALLOWLIST`. */
export function isAndroidDeviceAllowlisted(serial: string, allowlist: readonly string[]): boolean {
  return allowlist.includes(serial);
}

/** Exact case-sensitive Android package membership check against `BROWX_ANDROID_DEVICE_APPS`. */
export function onAndroidAppList(apps: readonly string[], packageName: string): boolean {
  return apps.includes(packageName);
}

/** The allowlisted physical serial named for this process: `BROWX_ANDROID_APP_SERIAL`
 *  when it is on the allowlist, or the sole entry when the allowlist has one and
 *  `BROWX_ANDROID_APP_SERIAL` is unset. Never picks a device just because it is attached. */
export function namedAndroidDeviceSerial(env: NodeJS.ProcessEnv): string | undefined {
  const allowlist = androidDeviceAllowlistFrom(env);
  const requested = env[ANDROID_SERIAL_ENV]?.trim();
  if (requested) return allowlist.includes(requested) ? requested : undefined;
  return allowlist.length === 1 ? allowlist[0] : undefined;
}

/** Classify an `adb devices` serial. Only `emulator-<digits>` is treated as an
 *  emulator; everything else (USB hardware serials, `host:port`, wireless
 *  debugging names, malformed or empty strings) is classified as a device. */
export function deviceClassOf(serial: string): AndroidDeviceClass {
  return isEmulatorSerial(serial) ? "emulator" : "device";
}

/** Validate an explicitly requested `BROWX_ANDROID_APP_SERIAL` before touching
 *  `adb`. Refuses any non-emulator serial with `android-device-real-refused`
 *  without echoing the physical serial back into logs or errors. */
export function assertRequestedEmulatorSerial(requested: string | undefined): string | undefined {
  const trimmed = requested?.trim();
  if (!trimmed) return undefined;
  if (deviceClassOf(trimmed) !== "emulator") {
    throw new NativeDeviceError(
      "android-device-real-refused",
      `${ANDROID_SERIAL_ENV} names a non-emulator serial. \`android-app\` drives Android emulators ` +
        "(`emulator-<port>`) only and refuses physical devices. Start an emulator with " +
        `\`device_boot({avd})\` and point ${ANDROID_SERIAL_ENV} at an \`emulator-<port>\` serial, ` +
        "or unset it when one emulator is running.",
    );
  }
  return trimmed;
}

/** Pick the emulator serial an `android-app` session leases from raw `adb devices`
 *  rows. Physical devices are never eligible and never named in error messages. */
export function pickEmulatorSerial(rows: readonly AdbDevice[], requested?: string): string {
  const wanted = assertRequestedEmulatorSerial(requested);
  const readyEmulators = rows.filter(
    (d) => d.state === "device" && deviceClassOf(d.serial) === "emulator",
  );
  const physicalCount = rows.filter((d) => deviceClassOf(d.serial) === "device").length;

  if (wanted) {
    if (readyEmulators.some((d) => d.serial === wanted)) return wanted;
    throw new NativeDeviceError(
      "native-device-not-found",
      `${ANDROID_SERIAL_ENV} names "${wanted}", which is not a ready emulator. Ready emulators: ` +
        `${readyEmulators.map((d) => d.serial).join(", ") || "(none)"}. Run \`device_list\` to see ` +
        "every emulator and its state, or `device_boot` to start one.",
    );
  }

  if (readyEmulators.length === 1) return readyEmulators[0]!.serial;
  if (readyEmulators.length === 0) {
    if (physicalCount > 0) {
      throw new NativeDeviceError(
        "android-device-real-refused",
        `adb sees ${physicalCount} non-emulator Android device${physicalCount === 1 ? "" : "s"} ` +
          "and no ready emulator. `android-app` drives Android emulators (`emulator-<port>`) only " +
          "and refuses physical devices. Start an emulator with `device_boot({avd})`.",
      );
    }
    throw new NativeDeviceError(
      "native-device-not-found",
      "no ready Android emulator is attached. Run `device_list` to see what adb sees, " +
        "and `device_boot({avd})` to start an emulator.",
    );
  }

  throw new NativeDeviceError(
    "native-device-ambiguous",
    `${readyEmulators.length} ready emulators are attached (${readyEmulators.map((d) => d.serial).join(", ")}). ` +
      `Set ${ANDROID_SERIAL_ENV} to the one this server should drive. browxai does not pick an ` +
      "emulator for you, because driving the wrong one looks the same as a broken app.",
  );
}
