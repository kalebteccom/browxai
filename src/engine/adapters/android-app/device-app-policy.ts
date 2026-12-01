// App allowlist and system-app policy for physical Android devices (RFC 0017
// G2, G3, G4, D5, D6, D7).
//
// Verdict matrix (case-sensitive package match):
//   listed, not system           allow
//   listed, system, terminate    allow
//   listed, system, launch/inst  confirm via `native_device_app` (person every time)
//   unlisted, system             refuse (`android-device-system-app`)
//   unlisted, non-sys, terminate refuse (`android-device-app-not-allowed`)
//   unlisted, non-sys, launch/in confirm via `native_device_app` (person every time)

import { NativeDeviceError } from "./device.js";
import { ANDROID_DEVICE_APPS_ENV, onAndroidAppList } from "./device-config.js";
import { isSystemAppPrefix } from "./device-settings.js";

export type AndroidAppVerb = "launch" | "install" | "terminate";

export type AndroidAppVerdict =
  | { kind: "allow"; appId: string }
  | { kind: "confirm"; appId: string; why: string }
  | { kind: "refuse"; appId: string; error: NativeDeviceError };

/** True when `packageName` is reported by `pm list packages -s` OR matches one
 *  of the built-in Android system prefixes (RFC 0017 D7). */
export function isAndroidSystemApp(
  packageName: string,
  systemPackages: ReadonlySet<string>,
): boolean {
  return systemPackages.has(packageName) || isSystemAppPrefix(packageName);
}

export function androidAppVerdict(
  verb: AndroidAppVerb,
  packageName: string,
  apps: readonly string[],
  systemPackages: ReadonlySet<string>,
): AndroidAppVerdict {
  const listed = onAndroidAppList(apps, packageName);
  const system = isAndroidSystemApp(packageName, systemPackages);

  if (listed && !system) return { kind: "allow", appId: packageName };
  if (listed && verb === "terminate") return { kind: "allow", appId: packageName };
  if (listed) {
    return {
      kind: "confirm",
      appId: packageName,
      why: `a system app on ${ANDROID_DEVICE_APPS_ENV}`,
    };
  }
  if (system) {
    return {
      kind: "refuse",
      appId: packageName,
      error: new NativeDeviceError(
        "android-device-system-app",
        `"${packageName}" is an Android system app and is not on ${ANDROID_DEVICE_APPS_ENV}, so ` +
          `it is refused for ${verb} on a physical device. The operator can list it verbatim in ` +
          `${ANDROID_DEVICE_APPS_ENV}, and a launch still asks a person every time.`,
      ),
    };
  }
  if (verb === "terminate") {
    return {
      kind: "refuse",
      appId: packageName,
      error: new NativeDeviceError(
        "android-device-app-not-allowed",
        `"${packageName}" is not on ${ANDROID_DEVICE_APPS_ENV}, and a physical-device session ` +
          "only stops packages on that list.",
      ),
    };
  }
  return { kind: "confirm", appId: packageName, why: `not on ${ANDROID_DEVICE_APPS_ENV}` };
}

/** Refusal raised when a `confirm` verdict reaches the device without a person's
 *  single-use approval from `holdNativeApp`. */
export function unapprovedAndroidAppError(
  verb: AndroidAppVerb,
  packageName: string,
  why: string,
): NativeDeviceError {
  return new NativeDeviceError(
    "android-device-app-not-allowed",
    `"${packageName}" is ${why}, so ${verb} on a physical device needs a person's approval ` +
      "through the `native_device_app` confirm hook, and none was given. Ask the operator to " +
      `list it verbatim in ${ANDROID_DEVICE_APPS_ENV}, or to approve the prompt.`,
  );
}
