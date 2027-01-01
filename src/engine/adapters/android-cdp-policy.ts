// Policy, device selection, G5 foreground fence, and WebView socket discovery
// for the `android` engine (Chrome-on-Android and embedded WebViews over adb + CDP).
//
// Security posture:
//   - Emulator-first (`emulator-<port>`). Physical phones are refused unless
//     their exact `adb devices` serial is listed on the shared RFC 0017
//     `BROWX_ANDROID_DEVICE_ALLOWLIST` (never a second allowlist).
//   - Physical serials and `host:port` endpoints are NEVER echoed in errors,
//     logs, or attach-pool endpoint keys.
//   - Physical phones enforce the strict RFC 0017 G5 foreground fence
//     (`mCurrentFocus` only, never `mFocusedApp`) before `adb forward` runs,
//     refusing locked phones and non-target foreground apps.
//   - WebView discovery (`BROWX_ANDROID_WEBVIEW_APP`) resolves the target app's
//     PIDs via `pidof` and matches `@webview_devtools_remote_<pid>` in
//     `/proc/net/unix`. On a physical phone the package must also be verbatim
//     on `BROWX_ANDROID_DEVICE_APPS` and not a system app.

import { createHash } from "node:crypto";
import {
  AdbNotInstalledError,
  NoAndroidDeviceError,
  pickWebViewSocket,
  parseAllPids,
  unixSocketsArgs,
  type AdbDevice,
  type AdbRunner,
} from "./adb.js";
import {
  firstAdbErrorLine,
  foregroundArgs,
  listSystemPackagesArgs,
  parsePackages,
  parseStrictCurrentFocus,
  pidOfArgs,
} from "./android-app/adb-commands.js";
import {
  ANDROID_DEVICE_ALLOWLIST_ENV,
  ANDROID_DEVICE_APPS_ENV,
  ANDROID_SERIAL_ENV,
  androidDeviceAllowlistFrom,
  androidDeviceAppsFrom,
  deviceClassOf,
  onAndroidAppList,
  type AndroidDeviceClass,
} from "./android-app/device-config.js";
import { NativeDeviceError } from "./android-app/device.js";
import { isSystemAppPrefix } from "./android-app/device-settings.js";

/** Env override naming the Android serial for the `android` CDP engine. */
export const ANDROID_CDP_SERIAL_ENV = "BROWX_ANDROID_SERIAL";
/** Env-only package name when attaching to an app's embedded WebView instead of Chrome. */
export const ANDROID_WEBVIEW_APP_ENV = "BROWX_ANDROID_WEBVIEW_APP";
/** Env-only exact URL selector for attaching to one explicitly named non-incognito tab. */
export const ANDROID_TARGET_URL_ENV = "BROWX_ANDROID_TARGET_URL";
/** Env-only exact CDP targetId selector for attaching to one explicitly named non-incognito tab. */
export const ANDROID_TARGET_ID_ENV = "BROWX_ANDROID_TARGET_ID";

/** Standard Android Chrome / Chromium browser packages allowed as frontmost
 *  under the physical-device G5 foreground fence in Chrome mode. */
export const ANDROID_CHROME_PACKAGES: ReadonlySet<string> = new Set([
  "com.android.chrome",
  "com.chrome.beta",
  "com.chrome.dev",
  "com.chrome.canary",
  "org.chromium.chrome",
]);

const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;

export type AndroidCdpTargetMode =
  { readonly kind: "chrome" } | { readonly kind: "webview"; readonly appId: string };

export interface AndroidCdpTargetSelector {
  readonly targetId?: string;
  readonly targetUrl?: string;
}

export interface ResolvedAndroidCdpDevice {
  readonly serial: string;
  readonly deviceClass: AndroidDeviceClass;
  /** Safe attach-pool key: echoes `emulator-<port>`, hashes physical serials. */
  readonly endpointKey: string;
}

/** Parse Chrome vs WebView mode from env-only `BROWX_ANDROID_WEBVIEW_APP`. */
export function parseAndroidCdpMode(env: NodeJS.ProcessEnv): AndroidCdpTargetMode {
  const raw = env[ANDROID_WEBVIEW_APP_ENV]?.trim();
  if (!raw) return { kind: "chrome" };
  if (!ANDROID_PACKAGE_RE.test(raw)) {
    throw new NativeDeviceError(
      "android-webview-invalid-package",
      `${ANDROID_WEBVIEW_APP_ENV} must be an exact Android package name (e.g. com.example.app).`,
    );
  }
  return { kind: "webview", appId: raw };
}

/** Parse explicit tab/target selectors from env-only variables. */
export function parseAndroidTargetSelector(env: NodeJS.ProcessEnv): AndroidCdpTargetSelector {
  const targetId = env[ANDROID_TARGET_ID_ENV]?.trim() || undefined;
  const targetUrl = env[ANDROID_TARGET_URL_ENV]?.trim() || undefined;
  if (targetUrl) {
    try {
      new URL(targetUrl);
    } catch {
      throw new NativeDeviceError(
        "android-target-invalid-url",
        `${ANDROID_TARGET_URL_ENV} must be a valid absolute URL (e.g. https://example.com/).`,
      );
    }
  }
  return {
    ...(targetId ? { targetId } : {}),
    ...(targetUrl ? { targetUrl } : {}),
  };
}

/** Build a stable attach-pool key that never exposes a physical serial or
 *  `host:port` endpoint in logs or pool-exhausted errors. */
export function androidCdpEndpointKey(serial: string, mode: AndroidCdpTargetMode): string {
  const host =
    deviceClassOf(serial) === "emulator"
      ? serial
      : `device-${createHash("sha256").update(serial).digest("hex").slice(0, 12)}`;
  if (mode.kind === "webview") return `android-webview://${host}/${mode.appId}`;
  return `android://${host}`;
}

/** Sanitized label for logs and diagnostics (never echoes a physical serial). */
export function safeAndroidDeviceLabel(serial: string): string {
  return deviceClassOf(serial) === "emulator" ? serial : "allowlisted physical device";
}

/** Validate env-only policy before running any `adb` command. */
export function validateAndroidCdpPolicyBeforeAdb(
  env: NodeJS.ProcessEnv,
  explicitSerial?: string,
): { readonly mode: AndroidCdpTargetMode; readonly requestedSerial?: string } {
  const mode = parseAndroidCdpMode(env);
  parseAndroidTargetSelector(env);

  const allowlist = androidDeviceAllowlistFrom(env);
  if (allowlist.some((entry) => deviceClassOf(entry) === "emulator")) {
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      `${ANDROID_DEVICE_ALLOWLIST_ENV} is for physical devices only and must not contain ` +
        "`emulator-<port>` serials. Remove emulator entries from it and use " +
        `${ANDROID_CDP_SERIAL_ENV} when selecting an emulator.`,
    );
  }

  const requestedSerial =
    explicitSerial?.trim() || env[ANDROID_CDP_SERIAL_ENV]?.trim() || undefined;

  const targetingPhysical =
    (requestedSerial !== undefined && deviceClassOf(requestedSerial) !== "emulator") ||
    (requestedSerial === undefined && allowlist.length > 0);

  if (requestedSerial && deviceClassOf(requestedSerial) !== "emulator") {
    if (!allowlist.includes(requestedSerial)) {
      throw new NativeDeviceError(
        "android-device-not-allowlisted",
        `the requested physical Android device is not on ${ANDROID_DEVICE_ALLOWLIST_ENV}. ` +
          "Add its exact `adb devices` serial there (never a model name) to allow physical-phone attach.",
      );
    }
  }

  if (targetingPhysical && mode.kind === "webview") {
    assertPhysicalWebViewPackageAllowed(mode.appId, env);
  }

  return {
    mode,
    ...(requestedSerial ? { requestedSerial } : {}),
  };
}

function assertPhysicalWebViewPackageAllowed(appId: string, env: NodeJS.ProcessEnv): void {
  if (isSystemAppPrefix(appId)) {
    throw new NativeDeviceError(
      "android-device-system-app",
      `"${appId}" is an Android system package and cannot be targeted for physical-device WebView attach.`,
    );
  }
  const apps = androidDeviceAppsFrom(env);
  if (!onAndroidAppList(apps, appId)) {
    throw new NativeDeviceError(
      "android-device-app-not-allowed",
      `${ANDROID_WEBVIEW_APP_ENV} "${appId}" is not on ${ANDROID_DEVICE_APPS_ENV}. ` +
        "List the exact case-sensitive package name there to attach to its WebView on a physical device.",
    );
  }
}

function assertPhysicalRowReady(rows: readonly AdbDevice[], serial: string): void {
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
}

function resolveNamedAllowlistedPhysical(
  env: NodeJS.ProcessEnv,
  allowlist: readonly string[],
): string {
  const cdpRequested = env[ANDROID_CDP_SERIAL_ENV]?.trim();
  if (cdpRequested) {
    if (allowlist.includes(cdpRequested)) return cdpRequested;
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      `${ANDROID_CDP_SERIAL_ENV} is not on ${ANDROID_DEVICE_ALLOWLIST_ENV}. Name an exact serial from the allowlist.`,
    );
  }
  const appRequested = env[ANDROID_SERIAL_ENV]?.trim();
  if (appRequested && deviceClassOf(appRequested) !== "emulator") {
    if (allowlist.includes(appRequested)) return appRequested;
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      `${ANDROID_SERIAL_ENV} is not on ${ANDROID_DEVICE_ALLOWLIST_ENV}. Name an exact serial from the allowlist.`,
    );
  }
  if (allowlist.length === 1) return allowlist[0]!;
  throw new NativeDeviceError(
    "android-device-not-allowlisted",
    `${ANDROID_DEVICE_ALLOWLIST_ENV} lists more than one device. Name one with ${ANDROID_CDP_SERIAL_ENV}.`,
  );
}

/** Select the Android device to attach to from parsed `adb devices` rows.
 *  Emulator-first when no physical allowlist is configured; physical devices
 *  require exact membership on `BROWX_ANDROID_DEVICE_ALLOWLIST` and are never
 *  echoed in error messages. */
export function selectAndroidCdpDevice(
  rows: readonly AdbDevice[],
  env: NodeJS.ProcessEnv,
  explicitSerial?: string,
): ResolvedAndroidCdpDevice {
  const { mode, requestedSerial } = validateAndroidCdpPolicyBeforeAdb(env, explicitSerial);
  const allowlist = androidDeviceAllowlistFrom(env);
  const emulatorRows = rows.filter((d) => deviceClassOf(d.serial) === "emulator");
  const readyEmulators = emulatorRows.filter((d) => d.state === "device");
  const physicalRows = rows.filter((d) => deviceClassOf(d.serial) !== "emulator");

  // 1. Explicit serial requested (parameter or BROWX_ANDROID_SERIAL).
  if (requestedSerial) {
    if (deviceClassOf(requestedSerial) === "emulator") {
      if (readyEmulators.some((d) => d.serial === requestedSerial)) {
        return {
          serial: requestedSerial,
          deviceClass: "emulator",
          endpointKey: androidCdpEndpointKey(requestedSerial, mode),
        };
      }
      const seen = emulatorRows.length
        ? emulatorRows.map((d) => `${d.serial} (${d.state})`).join(", ")
        : "none";
      const ready = readyEmulators.length ? readyEmulators.map((d) => d.serial).join(", ") : "none";
      const err = new NoAndroidDeviceError(emulatorRows);
      err.message =
        `no-device: requested Android emulator "${requestedSerial}" is not ready. ` +
        `Seen emulators: ${seen}. Ready emulators: ${ready}.`;
      throw err;
    }
    assertPhysicalRowReady(rows, requestedSerial);
    return {
      serial: requestedSerial,
      deviceClass: "device",
      endpointKey: androidCdpEndpointKey(requestedSerial, mode),
    };
  }

  // 2. Physical allowlist configured -> target the named allowlisted handset.
  if (allowlist.length > 0) {
    const serial = resolveNamedAllowlistedPhysical(env, allowlist);
    assertPhysicalRowReady(rows, serial);
    return {
      serial,
      deviceClass: "device",
      endpointKey: androidCdpEndpointKey(serial, mode),
    };
  }

  // 3. Default emulator-first lane (no physical allowlist).
  if (readyEmulators.length === 1) {
    const serial = readyEmulators[0]!.serial;
    return {
      serial,
      deviceClass: "emulator",
      endpointKey: androidCdpEndpointKey(serial, mode),
    };
  }
  if (readyEmulators.length > 1) {
    throw new Error(
      `ambiguous-device: ${readyEmulators.length} ready Android emulators are connected ` +
        `(${readyEmulators.map((d) => d.serial).join(", ")}). Pass a serial via ` +
        `${ANDROID_CDP_SERIAL_ENV} to pick one.`,
    );
  }
  if (physicalRows.length > 0) {
    throw new NativeDeviceError(
      "android-device-not-allowlisted",
      `adb sees ${physicalRows.length} physical Android device${physicalRows.length === 1 ? "" : "s"} ` +
        `and no ready emulator, and ${ANDROID_DEVICE_ALLOWLIST_ENV} is empty. ` +
        "Physical phones require their exact `adb devices` serial on " +
        `${ANDROID_DEVICE_ALLOWLIST_ENV} (never a model name). Start an emulator or allowlist the phone.`,
    );
  }
  throw new NoAndroidDeviceError(emulatorRows);
}

/** Run `adb` while masking physical serials, argv echoes, and `host:port`
 *  endpoints from transport failures. */
export async function runSanitizedAdb(
  runAdb: AdbRunner,
  args: readonly string[],
  serial?: string,
): Promise<string> {
  try {
    return await runAdb(args);
  } catch (err) {
    if (err instanceof AdbNotInstalledError || err instanceof NativeDeviceError) throw err;
    const isPhysical = serial !== undefined && deviceClassOf(serial) !== "emulator";
    if (!isPhysical) throw err;
    throw new Error(`adb-failed: ${firstAdbErrorLine(err, serial)}`);
  }
}

/** Enforce physical-device RFC 0017 G5 foreground fence (strict `mCurrentFocus`,
 *  never `mFocusedApp`) and WebView non-system-app verification before opening
 *  an `adb forward`. */
export async function assertPhysicalAndroidCdpGuards(
  runAdb: AdbRunner,
  serial: string,
  mode: AndroidCdpTargetMode,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (mode.kind === "webview") {
    assertPhysicalWebViewPackageAllowed(mode.appId, env);
    const sysOut = await runSanitizedAdb(runAdb, listSystemPackagesArgs(serial), serial);
    if (parsePackages(sysOut).includes(mode.appId)) {
      throw new NativeDeviceError(
        "android-device-system-app",
        `"${mode.appId}" is installed as a system package on the physical device and cannot be ` +
          "targeted for WebView attach.",
      );
    }
  }

  const winOut = await runSanitizedAdb(runAdb, foregroundArgs(serial), serial);
  const focus = parseStrictCurrentFocus(winOut);
  if (!focus) {
    throw new NativeDeviceError(
      "android-device-foreground-not-allowed",
      "refused to attach because the physical Android device has no focused app window " +
        "(the screen may be locked, on a system dialog, or mid-transition). Unlock the phone " +
        "and bring the target app to the foreground, then try again.",
    );
  }

  if (mode.kind === "webview") {
    if (focus.packageName !== mode.appId) {
      throw new NativeDeviceError(
        "android-device-foreground-not-allowed",
        `refused to attach to WebView "${mode.appId}" because "${focus.packageName}" is frontmost ` +
          "on the physical device. Bring the allowlisted app to the foreground and try again.",
      );
    }
    return;
  }

  if (!ANDROID_CHROME_PACKAGES.has(focus.packageName)) {
    throw new NativeDeviceError(
      "android-device-foreground-not-allowed",
      `refused to attach to Chrome because "${focus.packageName}" is frontmost on the physical ` +
        "device. Bring Chrome to the foreground and try again.",
    );
  }
}

const PIDOF_TRANSPORT_ERROR_RE =
  /offline|unauthorized|not found|no devices\/emulators found|protocol fault|cannot connect to daemon|device still authorizing|timed out|closed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|aborted/i;

/** Discover the `localabstract:webview_devtools_remote_<pid>` socket for an
 *  allowlisted app via `pidof` + `/proc/net/unix`. */
export async function discoverWebViewSocket(
  runAdb: AdbRunner,
  serial: string,
  appId: string,
): Promise<string> {
  let pidOut = "";
  try {
    pidOut = await runSanitizedAdb(runAdb, pidOfArgs(appId, serial), serial);
  } catch (err) {
    if (err instanceof AdbNotInstalledError || err instanceof NativeDeviceError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const detail = msg
      .replace(/^adb-failed:\s*/i, "")
      .replace(/^adb(?:\s+.*?\s+failed)?:\s*/i, "")
      .replace(/^Command failed:[^\r\n]*(?:\r?\n)?/i, "");
    if (PIDOF_TRANSPORT_ERROR_RE.test(detail)) {
      throw err;
    }
    pidOut = "";
  }
  const pids = parseAllPids(pidOut);
  if (pids.length === 0) {
    throw new NativeDeviceError(
      "android-webview-not-running",
      `no running process was found for package "${appId}" (\`pidof\` returned no PID). ` +
        "Launch the app and open a WebView screen before attaching.",
    );
  }

  const unixOut = await runSanitizedAdb(runAdb, unixSocketsArgs(serial), serial);
  const socket = pickWebViewSocket(pids, unixOut);
  if (!socket) {
    throw new NativeDeviceError(
      "android-webview-socket-not-found",
      `package "${appId}" is running, but no \`webview_devtools_remote_<pid>\` socket is open ` +
        "for its process. Ensure `WebView.setWebContentsDebuggingEnabled(true)` is enabled in the " +
        "app and a WebView is currently loaded.",
    );
  }
  return socket;
}
