// Cohesive policy, install, deep-link, logcat, video-path, and transport
// helpers for `AndroidPhoneDevice`. Kept in a sibling leaf module so
// `phone-device.ts` stays focused on the `AndroidDevice` override chokepoint.

import type { NativeAppDecision, NativeAppVerb } from "../../native-types.js";
import { log } from "../../../util/logging.js";
import {
  deepLinkArgs,
  firstAdbErrorLine,
  installArgs,
  installFailure,
  isManagedRemoteVideoPath,
  listSystemPackagesArgs,
  parsePackages,
  schemeOf,
  typeTextArgs,
  type ForegroundApp,
} from "./adb-commands.js";
import { readApkPackageName, type Aapt2Runner } from "./apk-package.js";
import { NativeDeviceError, type AndroidDeviceIO } from "./device.js";
import {
  androidAppVerdict,
  unapprovedAndroidAppError,
  type AndroidAppVerb,
} from "./device-app-policy.js";
import {
  ANDROID_DEVICE_APPS_ENV,
  ANDROID_DEVICE_URL_SCHEMES_ENV,
  onAndroidAppList,
} from "./device-config.js";
import type { AndroidDeviceRateLimiter } from "./device-limits.js";
import { isSystemAppPrefix } from "./device-settings.js";
import { foregroundRefusal } from "./phone-io.js";

const READ_RETRY_MS = 1_000;
const INSTALL_TIMEOUT_MS = 180_000;

export type Sleep = (ms: number) => Promise<void>;

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransportError(err: unknown): boolean {
  return err instanceof NativeDeviceError && err.code === "adb-failed";
}

/** Case-sensitive single-use approval key (`verb:packageName`). */
export function approvalKey(verb: AndroidAppVerb, packageName: string): string {
  return `${verb}:${packageName}`;
}

export async function readWithTransportRetry<T>(sleep: Sleep, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isTransportError(err)) throw err;
    await sleep(READ_RETRY_MS);
    return fn();
  }
}

export async function runGuardedPhoneInput(params: {
  serial: string;
  limits: AndroidDeviceRateLimiter;
  assertForeground: () => Promise<void>;
  fn: () => Promise<void>;
}): Promise<void> {
  // Fast-fail if already over cap without mutating counters or touching adb.
  params.limits.check("input");
  // A foreground refusal or transport error during the fence happens before
  // any input is dispatched, so it neither burns input quota nor reports unconfirmed.
  await params.assertForeground();
  params.limits.take("input");
  try {
    await params.fn();
  } catch (err) {
    if (!isTransportError(err)) throw err;
    throw new NativeDeviceError(
      "android-device-input-unconfirmed",
      "the adb transport failed during an input action on the physical device, which may have " +
        "landed. browxai does not retry input. Read the screen before acting again. " +
        firstAdbErrorLine(err, params.serial),
    );
  }
}

/** Type `value`. Several lines span several adb calls: `assertForeground` runs
 *  before each one after the first, which the caller has already checked. */
export async function typePhoneTextLines(
  io: AndroidDeviceIO,
  serial: string,
  value: string,
  assertForeground: () => Promise<void>,
): Promise<void> {
  for (const [i, args] of typeTextArgs(value, serial).entries()) {
    if (i > 0) await assertForeground();
    await io.text(args);
  }
}

export function admitAndroidPhoneApp(params: {
  verb: AndroidAppVerb;
  packageName: string;
  apps: readonly string[];
  systemPackages: ReadonlySet<string>;
  approved: Set<string>;
}): void {
  const verdict = androidAppVerdict(
    params.verb,
    params.packageName,
    params.apps,
    params.systemPackages,
  );
  if (verdict.kind === "allow") return;
  if (verdict.kind === "refuse") throw verdict.error;
  if (params.approved.delete(approvalKey(params.verb, params.packageName))) return;
  throw unapprovedAndroidAppError(params.verb, params.packageName, verdict.why);
}

export async function checkAndroidPhoneApp(params: {
  verb: NativeAppVerb;
  subject: string;
  apps: readonly string[];
  aapt2: Aapt2Runner;
  readSystemPackages: () => Promise<Set<string>>;
}): Promise<NativeAppDecision> {
  let appId: string;
  try {
    appId =
      params.verb === "install"
        ? await readApkPackageName(params.subject, params.aapt2)
        : params.subject;
  } catch (err) {
    return { kind: "refuse", error: err instanceof Error ? err.message : String(err) };
  }
  const systemPackages = await params.readSystemPackages();
  const verdict = androidAppVerdict(params.verb, appId, params.apps, systemPackages);
  if (verdict.kind === "refuse") return { kind: "refuse", error: verdict.error.message };
  if (verdict.kind === "confirm") return { kind: "confirm", appId, why: verdict.why };
  return { kind: "allow" };
}

export async function installPhoneApk(params: {
  apkPath: string;
  reinstall: boolean;
  serial: string;
  io: AndroidDeviceIO;
  aapt2: Aapt2Runner;
  limits: AndroidDeviceRateLimiter;
  readSystemPackages: () => Promise<Set<string>>;
  admit: (verb: AndroidAppVerb, packageName: string, systemPackages: ReadonlySet<string>) => void;
}): Promise<void> {
  const packageName = await readApkPackageName(params.apkPath, params.aapt2);
  const systemPackages = await params.readSystemPackages();
  params.admit("install", packageName, systemPackages);
  params.limits.take("install");
  let out: string;
  try {
    out = await params.io.text(
      installArgs(params.apkPath, params.reinstall, params.serial),
      INSTALL_TIMEOUT_MS,
    );
  } catch (err) {
    if (err instanceof NativeDeviceError && err.code === "adb-missing") throw err;
    throw new NativeDeviceError(
      "android-device-install-failed",
      `${packageName}: ${firstAdbErrorLine(err, params.serial)}`,
    );
  }
  const failure = installFailure(out);
  if (failure) {
    throw new NativeDeviceError("android-device-install-failed", `${packageName}: ${failure}`);
  }
  log.info("android-device: installed", { packageName });
}

export async function openPhoneDeepLink(params: {
  url: string;
  serial: string;
  io: AndroidDeviceIO;
  schemes: readonly string[];
  apps: readonly string[];
  currentAppId: string;
  limits: AndroidDeviceRateLimiter;
}): Promise<void> {
  const scheme = schemeOf(params.url);
  if (!scheme || !params.schemes.includes(scheme)) {
    throw new NativeDeviceError(
      "android-device-scheme-not-allowed",
      `the "${scheme || "(none)"}" scheme is not on ${ANDROID_DEVICE_URL_SCHEMES_ENV}, so ` +
        "`navigate` does not open it on a physical Android device. " +
        (params.schemes.length === 0
          ? "The list is empty, so every deep link refuses. "
          : `Allowed: ${params.schemes.join(", ")}. `) +
        "On a phone `tel:`, `sms:`, `market:` and `content:` intents leave the app under test.",
    );
  }
  if (
    !onAndroidAppList(params.apps, params.currentAppId) ||
    isSystemAppPrefix(params.currentAppId)
  ) {
    throw new NativeDeviceError(
      "android-device-app-not-allowed",
      `deep links on a physical Android device may only pin to an allowlisted non-system app on ${ANDROID_DEVICE_APPS_ENV}.`,
    );
  }
  params.limits.take("deepLink");
  const out = await params.io.text(deepLinkArgs(params.url, params.serial, params.currentAppId));
  if (/Error:/i.test(out)) {
    throw new NativeDeviceError(
      "native-deep-link-failed",
      firstAdbErrorLine(new Error(out), params.serial),
    );
  }
  log.info("android-device: opened deep link", { scheme });
}

export async function checkPhoneForegroundAllowed(params: {
  serial: string;
  apps: readonly string[];
  strictForeground: () => Promise<ForegroundApp | null>;
}): Promise<{ allowed: true } | { allowed: false; code: string; reason: string }> {
  try {
    const fg = await params.strictForeground();
    if (!fg || !onAndroidAppList(params.apps, fg.packageName)) {
      const err = foregroundRefusal(fg);
      return {
        allowed: false,
        code: err.code,
        reason: err.message.replace(/^[^:]+:\s*/, ""),
      };
    }
    return { allowed: true };
  } catch (err) {
    return {
      allowed: false,
      code: "android-device-foreground-not-allowed",
      reason: `could not verify foreground app on the physical device (${firstAdbErrorLine(err, params.serial)}); recording stopped fail-closed.`,
    };
  }
}

export function assertManagedPhoneVideoPath(
  remotePath: string,
  action: "screenrecord path" | "video pull" | "remote cleanup",
): void {
  if (!isManagedRemoteVideoPath(remotePath)) {
    throw new NativeDeviceError(
      "android-device-video-path-refused",
      `refused ${action} outside browxai's temporary recording directory.`,
    );
  }
}

export function assertPhoneLogcatPackageAllowed(
  apps: readonly string[],
  packageName: string,
): void {
  if (!onAndroidAppList(apps, packageName)) {
    throw new NativeDeviceError(
      "android-device-logcat-unscoped",
      `refused to read logs for "${packageName}", which is not on ${ANDROID_DEVICE_APPS_ENV}. ` +
        "Physical Android devices only stream logs scoped to an allowlisted app's PID.",
    );
  }
}

export function assertPhoneLogcatPidValid(pid: number | undefined): asserts pid is number {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    throw new NativeDeviceError(
      "android-device-logcat-unscoped",
      "unscoped logcat is refused on a physical Android device because the global device log " +
        "contains other apps' data. Launch an allowlisted app so its PID can be resolved.",
    );
  }
}

export function phoneRefusalError(
  kind: "uninstall" | "reset" | "permissions" | "scratch" | "run-as",
): NativeDeviceError {
  switch (kind) {
    case "uninstall":
      return new NativeDeviceError(
        "android-device-uninstall-refused",
        "`app_uninstall` is refused on a physical Android device to protect app data. Uninstall " +
          "apps on the phone by hand.",
      );
    case "reset":
      return new NativeDeviceError(
        "android-device-reset-refused",
        "`app_reset` is refused on a physical Android device because `pm clear` deletes signed-in " +
          "app data. Reset the app on the phone by hand, or use an emulator for clean-slate runs.",
      );
    case "permissions":
      return new NativeDeviceError(
        "android-device-permissions-refused",
        "grant_permissions is refused on physical Android devices; use an Android emulator.",
      );
    case "scratch":
      return new NativeDeviceError(
        "android-device-file-transfer-refused",
        "workspace file push and pull are refused on physical Android devices; use an emulator.",
      );
    case "run-as":
      return new NativeDeviceError(
        "android-device-file-transfer-refused",
        "app-data file push and pull are refused on physical Android devices; use an emulator.",
      );
  }
}

export async function readPhoneSystemPackages(
  io: AndroidDeviceIO,
  serial: string,
  readWithRetry: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<Set<string>> {
  const out = await readWithRetry(() => io.text(listSystemPackagesArgs(serial)));
  return new Set(parsePackages(out));
}
