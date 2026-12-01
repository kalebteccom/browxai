// Sanitized `AndroidDeviceIO` wrapper for physical Android devices (RFC 0017
// section 2 Transport): keeps only the first line of adb failures and masks
// device serials and `host:port` endpoints across text, binary, logcat stream,
// and screenrecord video processes.

import type { NativeLogStream, NativeVideoExit, NativeVideoProcess } from "../../native-types.js";
import { spawnNativeLogProcess } from "../../native-log-process.js";
import { spawnNativeVideoProcess } from "../../native-video-process.js";
import { firstAdbErrorLine, maskTransportText } from "./adb-commands.js";
import { NativeDeviceError, type AndroidDeviceIO } from "./device.js";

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
  };
}
