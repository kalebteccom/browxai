// Open an `android-app` session on an allowlisted physical Android device
// following RFC 0017 section 3:
//
//   1. read and validate settings (before any shell command)
//   2. check `adb devices` for state `device` (`unauthorized` / `disconnected` refuse)
//   3. acquire the per-serial lease (`native-device-leased` on contention)
//   4. launch `BROWX_ANDROID_APP_ID` through the app guard and verify foreground
//   5. wire `AndroidPhoneDevice` + `NativeSessionHandle` carrying `appGuard`
//
// Any refusal after step 3 releases the lease before rethrowing.

import { devicesArgs, parseDevices, type AdbDevice } from "../adb.js";
import { log } from "../../../util/logging.js";
import { buildNativeHandle } from "../../../session/native-session.js";
import type { Aapt2Runner } from "./apk-package.js";
import { defaultDeviceIO, NativeDeviceError, type AndroidDeviceIO } from "./device.js";
import { AndroidDeviceRateLimiter } from "./device-limits.js";
import { androidDeviceSettingsFrom, type AndroidDeviceSettings } from "./device-settings.js";
import type { AndroidNativeHandle } from "./handle.js";
import { AndroidPhoneDevice, sanitizePhoneIO, type Sleep } from "./phone-device.js";

export interface AndroidDeviceSessionDeps {
  env: NodeJS.ProcessEnv;
  sessionId: string;
  lease: (serial: string, sessionId: string) => () => Promise<void>;
  io?: AndroidDeviceIO;
  aapt2?: Aapt2Runner;
  sleep?: Sleep;
  /** Pre-validated settings from step 1 when the caller already parsed them. */
  settings?: AndroidDeviceSettings;
}

/** Step 2: verify the allowlisted serial is listed in state `device`. Never
 *  echoes the serial or `host:port` endpoint in refusals. */
export async function findReadyAndroidDevice(
  serial: string,
  io: AndroidDeviceIO,
): Promise<AdbDevice> {
  const safeIo = sanitizePhoneIO(io, serial);
  const rows = parseDevices(await safeIo.text(devicesArgs()));
  const row = rows.find((d) => d.serial === serial);
  if (!row || row.state === "offline") {
    throw new NativeDeviceError(
      "android-device-disconnected",
      row
        ? "the allowlisted Android device is offline in `adb devices`. Reconnect it over USB or " +
            "re-establish wireless debugging, then try again."
        : "the allowlisted Android device is not listed by `adb devices`. Connect it over USB " +
            "with USB debugging enabled, then try again.",
    );
  }
  if (row.state === "unauthorized") {
    throw new NativeDeviceError(
      "android-device-unauthorized",
      "the allowlisted Android device is unauthorized in `adb devices`. Unlock the phone and " +
        "accept the USB debugging RSA dialog, then try again.",
    );
  }
  if (row.state !== "device") {
    throw new NativeDeviceError(
      "android-device-disconnected",
      `the allowlisted Android device is in state "${row.state}" (expected "device"). Check the ` +
        "USB connection and USB debugging state, then try again.",
    );
  }
  return row;
}

/** Open a guarded physical-device handle, releasing the lease on any failure after step 3. */
export async function launchAndroidDeviceSession(
  deps: AndroidDeviceSessionDeps,
): Promise<AndroidNativeHandle> {
  // Step 1: validate settings before touching `adb`.
  const settings = deps.settings ?? androidDeviceSettingsFrom(deps.env);
  const io = deps.io ?? defaultDeviceIO();

  // Step 2: check `adb devices` state.
  await findReadyAndroidDevice(settings.serial, io);

  // Step 3: acquire the per-serial lease.
  const release = deps.lease(settings.serial, deps.sessionId);

  try {
    // Step 4: construct guarded device, launch app under test, and verify foreground.
    const limits = new AndroidDeviceRateLimiter(settings.limits);
    const device = new AndroidPhoneDevice({
      serial: settings.serial,
      io,
      apps: settings.apps,
      appId: settings.appId,
      schemes: settings.schemes,
      limits,
      ...(deps.aapt2 ? { aapt2: deps.aapt2 } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });

    const activity = await device.launchApp(settings.appId);
    const fg = await device.foreground();
    if (!fg || fg.packageName !== settings.appId) {
      throw new NativeDeviceError(
        "android-device-launch-not-frontmost",
        `launched "${settings.appId}", but it is not the frontmost app on the physical device ` +
          `(frontmost: "${fg?.packageName ?? "none"}"). Unlock the phone by hand, dismiss any ` +
          "system dialog, and open the session again. browxai never unlocks a phone.",
      );
    }

    // Step 5: wire handle with `appGuard` and G14 close teardown.
    log.info("session.native: android-app session ready on a physical device", {
      appId: settings.appId,
    });
    let closePromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closePromise ??= (async () => {
        try {
          await device.terminateOnClose(settings.appId);
        } finally {
          await release();
        }
      })();
      return closePromise;
    };
    return buildNativeHandle(device, { appId: settings.appId, activity }, close, device);
  } catch (err) {
    await release();
    throw err;
  }
}
