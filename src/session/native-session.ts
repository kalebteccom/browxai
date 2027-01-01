// The `android-app` BrowserSession constructor — the native counterpart of
// `buildSafariSession`.
//
// It OMITS `page`, `cdp` and `targetId`. That omission is the contract
// `port-conformance.test.ts` enforces: an engine declares page-availability as
// `caps.subInterfaces.has("page")` and its session shape must agree, so a session
// that declares no `page` and supplies the handle anyway is a second, disagreeing
// oracle. Safari's `page()` used to throw `safari-no-playwright-page` and the
// whole suite stayed green; the fix was to delete the member, and this session
// never grows one.
//
// What it supplies instead is `native()`, carrying the device lease, the shared
// view-hierarchy source and the app under test.

import {
  ANDROID_SCREENRECORD_MAX_SEC,
  parseLogcatLine,
} from "../engine/adapters/android-app/adb-commands.js";
import { NativeDeviceError, type AndroidDevice } from "../engine/adapters/android-app/device.js";
import type { AndroidNativeHandle } from "../engine/adapters/android-app/handle.js";
import { AndroidLifecycle } from "../engine/adapters/android-app/lifecycle.js";
import type { AndroidPhoneDevice } from "../engine/adapters/android-app/phone-device.js";
import { disposeAndroidPinchSession } from "../engine/adapters/android-app/pinch-runner.js";
import type {
  NativeAppGuard,
  NativeAppTarget,
  NativeFileTransferSource,
  NativeLogSource,
  NativePermissionSource,
  NativeVideoSource,
} from "../engine/native-types.js";
import { stopNativeDeviceLogs } from "../page/native-log-tail.js";
import { stopNativeVideo } from "../page/native-video.js";
import { NativeScreen } from "../page/native-screen.js";
import { buildAndroidFileTransferSource } from "./native-files-wiring.js";
import { buildAndroidPermissionSource } from "./native-permissions-wiring.js";
import type { BrowserSession } from "./types.js";

function androidLogSource(
  handle: Pick<AndroidNativeHandle, "device" | "app" | "appGuard">,
): NativeLogSource {
  const isPhysical = Boolean(handle.appGuard);
  return {
    async resolveScope() {
      if (isPhysical) {
        const appId = handle.app?.appId;
        if (!appId) {
          return {
            kind: "refusal",
            error:
              "android-device-logcat-unscoped: no allowlisted app is active on this physical " +
              "Android session; unscoped logcat is refused.",
            hint: "Launch an allowlisted app with `app_launch` first.",
          };
        }
        let pid: number | null;
        try {
          pid = await handle.device.pidOf(appId);
        } catch (err) {
          if (err instanceof NativeDeviceError) return { kind: "refusal", error: err.message };
          throw err;
        }
        if (pid === null) {
          return {
            kind: "refusal",
            error:
              `android-device-logcat-unscoped: could not resolve a running PID for "${appId}" ` +
              "via pidof; unscoped logcat is refused on a physical Android device.",
            hint: "Ensure the allowlisted app is running in the foreground and retry.",
          };
        }
        return {
          kind: "ok",
          scopeKey: `app:${appId}:pid:${pid}`,
          appKey: appId,
          start: () => handle.device.openLogcat(pid),
        };
      }
      const appId =
        handle.app?.appId ?? (await handle.device.foreground().catch(() => null))?.packageName;
      const pid = appId ? await handle.device.pidOf(appId) : null;
      return {
        kind: "ok",
        scopeKey: pid !== null ? `app:${appId ?? "unknown"}:pid:${pid}` : "unscoped",
        appKey: appId ?? "unscoped",
        start: () => handle.device.openLogcat(pid ?? undefined),
      };
    },
    parseLine: parseLogcatLine,
  };
}

function androidVideoSource(
  handle: Pick<AndroidNativeHandle, "device" | "appGuard">,
): NativeVideoSource {
  const device = handle.device;
  const phoneDevice =
    handle.appGuard &&
    typeof (device as Partial<AndroidPhoneDevice>).checkForegroundAllowed === "function"
      ? (device as AndroidPhoneDevice)
      : undefined;
  return {
    kind: "segmented-pull",
    codec: "mp4/h264",
    segmentTimeLimitSec: ANDROID_SCREENRECORD_MAX_SEC,
    ...(phoneDevice ? { checkForeground: () => phoneDevice.checkForegroundAllowed() } : {}),
    startSegment: ({ remotePath, timeLimitSec, size }) => {
      if (!remotePath) {
        return Promise.reject(
          new Error(
            "android-video-remote-path-missing: segmented Android capture requires a remote path.",
          ),
        );
      }
      return device.startScreenRecord(remotePath, {
        ...(timeLimitSec !== undefined ? { timeLimitSec } : {}),
        ...(size ? { size } : {}),
      });
    },
    pullSegment: (remotePath, localPath) => device.pullVideoFile(remotePath, localPath),
    removeRemoteSegment: (remotePath) => device.removeRemoteVideoFile(remotePath),
  };
}

/** Build the native session handle for one device lease. */
export function buildNativeHandle(
  device: AndroidDevice,
  app: NativeAppTarget | undefined,
  release: () => Promise<void>,
  appGuard?: NativeAppGuard,
): AndroidNativeHandle {
  let closePromise: Promise<void> | undefined;
  const handle: AndroidNativeHandle = {
    engine: "android-app",
    platform: "android",
    deviceId: device.serial,
    device,
    lifecycle: new AndroidLifecycle(device),
    // One screen per session, shared by all five substrates, so one action costs
    // one `uiautomator dump` rather than one per substrate that wants to look.
    screen: new NativeScreen({
      dump: () => device.dumpHierarchy(),
      appPackage: () => handle.app?.appId,
    }),
    app,
    ...(appGuard ? { appGuard } : {}),
    deviceLogs: undefined,
    videoRecorder: undefined,
    permissions: undefined,
    fileTransfer: undefined,
    close: () => {
      closePromise ??= (async () => {
        try {
          stopNativeDeviceLogs(handle);
        } catch {
          /* best-effort log tail teardown */
        }
        await stopNativeVideo(handle).catch(() => undefined);
        await disposeAndroidPinchSession(device).catch(() => undefined);
        await handle.fileTransfer?.cleanupScratch().catch(() => undefined);
        await release();
      })();
      return closePromise;
    },
  };
  (handle as { deviceLogs?: NativeLogSource }).deviceLogs = androidLogSource(handle);
  (handle as { videoRecorder?: NativeVideoSource }).videoRecorder = androidVideoSource(handle);
  (handle as { permissions?: NativePermissionSource }).permissions = buildAndroidPermissionSource(
    handle,
    device,
  );
  (handle as { fileTransfer?: NativeFileTransferSource }).fileTransfer =
    buildAndroidFileTransferSource(handle, device);
  return handle;
}

/** The `android-app` session. `mode` is `"managed"` because browxai owns the
 *  lease on the device for the session's lifetime — the same sense in which a
 *  managed browser session owns its profile. It does NOT mean browxai launched
 *  the emulator: `device_boot` does that, as its own tool, and closing a session
 *  never shuts a device down. */
export function buildNativeSession(handle: AndroidNativeHandle): BrowserSession {
  let closePromise: Promise<void> | undefined;
  return {
    mode: "managed",
    // The device outlives the session. `close()` releases the lease; it does not
    // power anything off, because an agent that opened a session against an
    // emulator the operator was already using must not take it away on exit.
    ownsBrowser: false,
    engine: "android-app",
    native: () => handle,
    close: () => {
      closePromise ??= (async () => {
        await handle.close();
      })();
      return closePromise;
    },
  };
}
