// Sanitized `AndroidDeviceIO` wrapper for physical Android devices (RFC 0017
// section 2 Transport): keeps only the first line of adb failures and masks
// device serials and `host:port` endpoints across text, binary, logcat stream,
// and screenrecord video processes.

import type { NativeLogStream, NativeVideoExit, NativeVideoProcess } from "../../native-types.js";
import { spawnNativeLogProcess } from "../../native-log-process.js";
import { spawnNativeVideoProcess } from "../../native-video-process.js";
import { firstAdbErrorLine, maskTransportText, type ForegroundApp } from "./adb-commands.js";
import type { AndroidDeviceIO } from "./device.js";
import { NativeDeviceError } from "./device-error.js";
import { ANDROID_DEVICE_APPS_ENV } from "./device-config.js";
import {
  spawnAndroidPinchProcess,
  type AndroidPinchExit,
  type AndroidPinchProcess,
} from "./pinch-process.js";

/** Keycodes allowed on a physical Android device (RFC 0017 G8, D8).
 *  `power`, `menu`, `search`, `appswitch`, and all raw `KEYCODE_*` inputs refuse. */
export const ALLOWED_PHONE_KEYCODES: ReadonlySet<string> = new Set([
  "KEYCODE_BACK",
  "KEYCODE_HOME",
  "KEYCODE_ENTER",
  "KEYCODE_TAB",
  "KEYCODE_ESCAPE",
  "KEYCODE_DEL",
  "KEYCODE_FORWARD_DEL",
  "KEYCODE_SPACE",
  "KEYCODE_DPAD_UP",
  "KEYCODE_DPAD_DOWN",
  "KEYCODE_DPAD_LEFT",
  "KEYCODE_DPAD_RIGHT",
  "KEYCODE_VOLUME_UP",
  "KEYCODE_VOLUME_DOWN",
]);

/** G8 key policy on a physical device: raw `KEYCODE_*` names and keys off
 *  `ALLOWED_PHONE_KEYCODES` refuse before any tap, rate-limit charge, or adb call. */
export function assertPhoneKeyAllowed(keycode: string, opts?: { raw?: boolean }): void {
  if (opts?.raw === true) {
    throw new NativeDeviceError(
      "android-device-key-refused",
      `raw KEYCODE_* names ("${keycode}") are refused on a physical Android device. Use the ` +
        "allowed named keys (back, home, enter, tab, escape, backspace, delete, space, arrows, " +
        "volumeup, volumedown) or a single character.",
    );
  }
  if (!ALLOWED_PHONE_KEYCODES.has(keycode)) {
    throw new NativeDeviceError(
      "android-device-key-refused",
      `key "${keycode}" is refused on a physical Android device (power, menu, search, appswitch ` +
        "and arbitrary keycodes are disallowed; browxai never locks or wakes a phone). Allowed: " +
        "back, home, enter, tab, escape, backspace, delete, space, arrows, volumeup, volumedown.",
    );
  }
}

export function foregroundRefusal(fg: ForegroundApp | null): NativeDeviceError {
  const shown = fg?.packageName || "unknown";
  const next = !fg
    ? "The screen may be locked, transitioning, or covered by a system dialog or permission prompt. " +
      "A person unlocks the phone or taps the alert, then bring the app under test back with `app_launch`."
    : "Bring an allowed app to the front with `app_launch`.";
  return new NativeDeviceError(
    "android-device-foreground-not-allowed",
    `the frontmost app is "${shown}", which is not on ${ANDROID_DEVICE_APPS_ENV}, so browxai ` +
      `neither reads the screen nor sends input on this physical device. ${next}`,
  );
}

export function sanitizePhoneIO(
  inner: AndroidDeviceIO,
  serial: string,
  fallbackSpawn: (args: readonly string[], scopeKey: string) => NativeLogStream = (
    args,
    scopeKey,
  ) => spawnNativeLogProcess("adb", args, scopeKey),
): AndroidDeviceIO {
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof NativeDeviceError && err.code !== "adb-failed") throw err;
      throw new NativeDeviceError("adb-failed", firstAdbErrorLine(err, serial));
    }
  };
  return {
    text: (args, timeoutMs) => wrap(() => inner.text(args, timeoutMs)),
    binary: (args, timeoutMs) => wrap(() => inner.binary(args, timeoutMs)),
    spawnStream: (args: readonly string[], scopeKey: string): NativeLogStream => {
      const raw = inner.spawnStream
        ? inner.spawnStream(args, scopeKey)
        : fallbackSpawn(args, scopeKey);
      return {
        scopeKey: raw.scopeKey,
        onLine: (l) => raw.onLine(l),
        onClose: (l) => raw.onClose(l),
        stop: () => raw.stop(),
        onError: (l) =>
          raw.onError((err) =>
            l(new NativeDeviceError("adb-failed", firstAdbErrorLine(err, serial))),
          ),
      };
    },
    spawnVideo: (args: readonly string[]): NativeVideoProcess => {
      const raw = inner.spawnVideo ? inner.spawnVideo(args) : spawnNativeVideoProcess("adb", args);
      const maskExit = (exit: NativeVideoExit): NativeVideoExit => ({
        ...exit,
        stderr: exit.stderr ? maskTransportText(exit.stderr, serial) : "",
      });
      return {
        get done() {
          return raw.done;
        },
        exited: raw.exited.then(maskExit),
        stop: () => raw.stop().then(maskExit),
      };
    },
    spawnPinch: (args: readonly string[], opts?: { stdin?: Buffer }): AndroidPinchProcess => {
      const raw = inner.spawnPinch
        ? inner.spawnPinch(args, opts)
        : spawnAndroidPinchProcess("adb", args, opts);
      const maskPinchExit = (exit: AndroidPinchExit): AndroidPinchExit => ({
        ...exit,
        stderr: exit.stderr ? maskTransportText(exit.stderr, serial) : "",
      });
      return {
        get done() {
          return raw.done;
        },
        exited: raw.exited.then(maskPinchExit),
        onStdoutLine: (listener) => raw.onStdoutLine(listener),
        stop: () => raw.stop().then(maskPinchExit),
      };
    },
  };
}
