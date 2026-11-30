// Serial classification and emulator-only selection for `android-app`.
//
// `adb devices` lists emulators as `emulator-<port>` and physical devices as
// hardware serials, `host:port`, or wireless-debugging names. Anything that is
// not provably an emulator is classified as `"device"` and refused before any
// shell command touches it.

import type { AdbDevice } from "../adb.js";
import { isEmulatorSerial } from "./adb-commands.js";
import { NativeDeviceError } from "./device.js";

/** The env override for which Android emulator a session leases. */
export const ANDROID_SERIAL_ENV = "BROWX_ANDROID_APP_SERIAL";

export type AndroidDeviceClass = "emulator" | "device";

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
