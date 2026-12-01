// Startup warning when `BROWX_ANDROID_DEVICE_ALLOWLIST` is non-empty and the
// `native-device` capability is enabled (RFC 0017 G13).
//
// Prints model, Android release, and count of allowlisted apps. Never prints a
// serial, `host:port`, or device name, and never fails server startup.

import { log } from "../../../util/logging.js";
import { devicesArgs, parseDevices } from "../adb.js";
import { AndroidDevice, defaultDeviceIO, type AndroidDeviceIO } from "./device.js";
import {
  ANDROID_DEVICE_ALLOWLIST_ENV,
  androidDeviceAllowlistFrom,
  androidDeviceAppsFrom,
  deviceClassOf,
  namedAndroidDeviceSerial,
} from "./device-config.js";

async function probeNamedDevice(
  env: NodeJS.ProcessEnv,
  io: AndroidDeviceIO,
): Promise<{ model: string; release: string } | undefined> {
  const serial = namedAndroidDeviceSerial(env);
  if (!serial || deviceClassOf(serial) !== "device") return undefined;
  try {
    const rows = parseDevices(await io.text(devicesArgs()));
    const match = rows.find((r) => r.serial === serial && r.state === "device");
    if (!match) return undefined;
    const device = new AndroidDevice(serial, io);
    const [model, release] = await Promise.all([
      device.prop("ro.product.model").catch(() => ""),
      device.prop("ro.build.version.release").catch(() => ""),
    ]);
    return { model: model || "Android device", release: release || "unknown" };
  } catch {
    return undefined;
  }
}

/** Format the physical-device warning line, or undefined when the allowlist is empty. */
export async function androidDeviceTargetWarning(
  env: NodeJS.ProcessEnv,
  io: AndroidDeviceIO = defaultDeviceIO(),
): Promise<string | undefined> {
  if (androidDeviceAllowlistFrom(env).length === 0) return undefined;
  const apps = androidDeviceAppsFrom(env).length;
  const info = await probeNamedDevice(env, io);
  const what = info
    ? `${info.model}, Android ${info.release}`
    : "no allowlisted physical device ready right now";
  return (
    `native-device allows a physical Android device (${ANDROID_DEVICE_ALLOWLIST_ENV}): ${what}, ` +
    `${apps} allowlisted ${apps === 1 ? "app" : "apps"}. android-app sessions install, launch ` +
    `and tap apps on that device. Unset ${ANDROID_DEVICE_ALLOWLIST_ENV} for emulators only.`
  );
}

/** Emit the warning line when present. Fire-and-forget so startup never blocks on `adb`. */
export function warnAndroidDeviceTarget(env: NodeJS.ProcessEnv = process.env): void {
  void androidDeviceTargetWarning(env)
    .then((line) => {
      if (line) log.warn(line);
    })
    .catch(() => undefined);
}
