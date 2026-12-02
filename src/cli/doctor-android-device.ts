// `browxai doctor` android-device rows (RFC 0017 section 5).
//
// Appears when BROWX_ANDROID_DEVICE_ALLOWLIST is non-empty, or when the
// selected engine is `android-app` (then one informational row explains that
// emulators only are driven until a physical device is allowlisted).
//
// Every row is passing, warning, or informational; none fails doctor. Rows
// never print a serial, a `host:port` address, or a device name.

import type { Check } from "./doctor.js";
import { runCommand, type CommandRunner } from "./macos-app.js";
import {
  ANDROID_APP_ID_ENV,
  ANDROID_DEVICE_ALLOWLIST_ENV,
  ANDROID_DEVICE_APPS_ENV,
  ANDROID_PINCH_DEX_PATH_ENV,
  ANDROID_PINCH_HELPER_PIN,
  ANDROID_SERIAL_ENV,
  AndroidDevice,
  aapt2Candidates,
  aapt2VersionArgs,
  adbVersionArgs,
  androidDeviceAllowlistFrom,
  androidDeviceAppsFrom,
  androidDeviceLimitsFrom,
  defaultDeviceIO,
  deviceClassOf,
  devicesArgs,
  foregroundArgs,
  isSystemAppPrefix,
  loadVerifiedPinchDex,
  maskTransportText,
  namedAndroidDeviceSerial,
  onAndroidAppList,
  parseDevices,
  parseStrictCurrentFocus,
  partitionAndroidDevices,
  type AdbDevice,
  type AndroidDeviceIO,
} from "../engine/index.js";

const GROUP = "android-device";
const MIN_SDK_FOR_TOUCH = 30;

export interface AndroidDeviceDoctorDeps {
  env?: NodeJS.ProcessEnv;
  /** True when `BROWX_ENGINE` selects `android-app`. */
  androidAppEngineSelected?: boolean;
  run?: CommandRunner;
  io?: AndroidDeviceIO;
}

const okRow = (detail: string): Check => ({ name: GROUP, ok: true, detail });
const warnRow = (detail: string, fix: string): Check => ({
  name: GROUP,
  ok: true,
  warn: true,
  detail,
  fix,
});
const infoRow = (detail: string, enable?: string): Check => ({
  name: GROUP,
  ok: true,
  info: true,
  detail,
  ...(enable ? { enable } : {}),
});

function shortError(err: unknown, serials: readonly string[] = []): string {
  let raw = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
  for (const s of serials) {
    if (s) raw = raw.replaceAll(s, "<device>");
  }
  return maskTransportText(raw).slice(0, 160);
}

/** Return the `android-device` doctor rows, or empty when neither the allowlist
 *  nor the selected engine asks for them. */
export async function androidDeviceChecks(deps: AndroidDeviceDoctorDeps = {}): Promise<Check[]> {
  const env = deps.env ?? process.env;
  const allowlist = androidDeviceAllowlistFrom(env);
  if (allowlist.length === 0) {
    if (!deps.androidAppEngineSelected) return [];
    return [
      infoRow(
        "emulators only (BROWX_ANDROID_DEVICE_ALLOWLIST unset). Physical Android checks run when a device serial is allowlisted",
        `${ANDROID_DEVICE_ALLOWLIST_ENV}=<serial> ${ANDROID_DEVICE_APPS_ENV}=<package> ${ANDROID_APP_ID_ENV}=<package>`,
      ),
    ];
  }

  const run = deps.run ?? runCommand;
  const io = deps.io ?? defaultDeviceIO();
  const rows: Check[] = [];

  const adb = checkAdb(run);
  rows.push(adb);
  rows.push(checkAllowlists(env));
  rows.push(checkClass(allowlist));

  const target = adb.warn ? undefined : await checkListedAndState(env, allowlist, io, rows);

  if (target && target.state === "device") {
    rows.push(await checkReleaseAndApi(target.serial, io));
  }

  rows.push(checkAapt2(env, run));

  if (target && target.state === "device") {
    rows.push(await checkScreen(env, target.serial, io));
  }

  return rows;
}

function checkAdb(run: CommandRunner): Check {
  const r = run("adb", [...adbVersionArgs()]);
  if (r.status === 0) {
    const first = r.stdout.trim().split(/\r?\n/)[0]?.trim();
    return okRow(`adb present${first ? ` (${first})` : ""}`);
  }
  return warnRow("adb not found", "install Android platform-tools and put `adb` on PATH");
}

function checkAllowlists(env: NodeJS.ProcessEnv): Check {
  const allowlist = androidDeviceAllowlistFrom(env);
  const apps = androidDeviceAppsFrom(env);
  const requested = env[ANDROID_SERIAL_ENV]?.trim();
  const appId = env[ANDROID_APP_ID_ENV]?.trim();
  const problems: string[] = [];

  if (requested && deviceClassOf(requested) !== "emulator" && !allowlist.includes(requested)) {
    problems.push(`${ANDROID_SERIAL_ENV} is not on ${ANDROID_DEVICE_ALLOWLIST_ENV}.`);
  }
  if (!requested && allowlist.length > 1) {
    problems.push(`more than one device is allowlisted; name one with ${ANDROID_SERIAL_ENV}.`);
  }
  if (apps.length === 0) {
    problems.push(`list the app under test's package name in ${ANDROID_DEVICE_APPS_ENV}.`);
  }
  if (!appId) {
    problems.push(`set ${ANDROID_APP_ID_ENV} to the app under test.`);
  } else if (isSystemAppPrefix(appId)) {
    problems.push(
      `${ANDROID_APP_ID_ENV} is an Android system app prefix; open sessions on your own app.`,
    );
  } else if (apps.length > 0 && !onAndroidAppList(apps, appId)) {
    problems.push(`${ANDROID_APP_ID_ENV} is not on ${ANDROID_DEVICE_APPS_ENV}.`);
  }

  try {
    androidDeviceLimitsFrom(env);
  } catch (err) {
    problems.push(shortError(err));
  }

  const detail =
    `allowlists: ${allowlist.length} ${allowlist.length === 1 ? "device" : "devices"}, ` +
    `${apps.length} ${apps.length === 1 ? "app" : "apps"}`;
  return problems.length ? warnRow(detail, problems.join(" ")) : okRow(detail);
}

function checkClass(allowlist: readonly string[]): Check {
  const emulators = allowlist.filter((s) => deviceClassOf(s) === "emulator");
  if (emulators.length > 0) {
    return warnRow(
      "class: allowlist contains an emulator-<port> serial",
      `${ANDROID_DEVICE_ALLOWLIST_ENV} is for physical devices only; remove emulator serials from it`,
    );
  }
  return okRow("class: physical device serial");
}

async function checkListedAndState(
  env: NodeJS.ProcessEnv,
  allowlist: readonly string[],
  io: AndroidDeviceIO,
  rows: Check[],
): Promise<AdbDevice | undefined> {
  let rawRows: AdbDevice[];
  try {
    rawRows = parseDevices(await io.text(devicesArgs()));
  } catch (err) {
    rows.push(
      warnRow(
        `adb devices failed: ${shortError(err, allowlist)}`,
        "check adb and run doctor again",
      ),
    );
    return undefined;
  }

  const { allowedPhysical, notAllowedCount } = partitionAndroidDevices(rawRows, allowlist);
  const named = namedAndroidDeviceSerial(env);
  const match = named ? allowedPhysical.find((d) => d.serial === named) : allowedPhysical[0];

  if (!match) {
    rows.push(
      warnRow(
        `device listed: no allowlisted physical device listed (${allowedPhysical.length} allowlisted, ${notAllowedCount} other)`,
        "connect the allowlisted phone over USB with USB debugging enabled and check the allowlists row above",
      ),
    );
    return undefined;
  }

  rows.push(
    okRow(
      `device listed: ${allowedPhysical.length} allowlisted${notAllowedCount > 0 ? `, ${notAllowedCount} other hidden` : ""}`,
    ),
  );

  if (match.state === "device") {
    rows.push(okRow("device state: device"));
  } else if (match.state === "unauthorized") {
    rows.push(
      warnRow(
        "device state: unauthorized",
        "unlock the phone and accept the USB debugging RSA prompt",
      ),
    );
  } else {
    rows.push(
      warnRow(
        `device state: ${match.state}`,
        "reconnect the phone over USB or re-establish wireless debugging",
      ),
    );
  }

  return match;
}

async function checkReleaseAndApi(serial: string, io: AndroidDeviceIO): Promise<Check> {
  const device = new AndroidDevice(serial, io);
  const [model, release, sdk] = await Promise.all([
    device.prop("ro.product.model").catch(() => ""),
    device.prop("ro.build.version.release").catch(() => ""),
    device.sdkLevel().catch(() => 0),
  ]);
  const label = `${model || "Android device"}, Android ${release || "unknown"}, API ${sdk || "unknown"}`;
  if (sdk > 0 && sdk < MIN_SDK_FOR_TOUCH) {
    return warnRow(
      `release and API: ${label}`,
      `API ${sdk} is below ${MIN_SDK_FOR_TOUCH}, so \`touch_*\` tools refuse (use \`gesture_swipe\` or a newer device)`,
    );
  }
  return okRow(`release and API: ${label}`);
}

function checkAapt2(env: NodeJS.ProcessEnv, run: CommandRunner): Check {
  for (const bin of aapt2Candidates(env)) {
    const first = run(bin, [...aapt2VersionArgs()]);
    if (first.status === 0) {
      const line = (first.stdout || first.stderr).trim().split(/\r?\n/)[0]?.trim();
      return okRow(`package reader: aapt2 present${line ? ` (${line})` : ""}`);
    }
    // Some environments mock or wrap `--version` instead of `version`.
    const fallback = run(bin, ["--version"]);
    if (fallback.status === 0) {
      const line = (fallback.stdout || fallback.stderr).trim().split(/\r?\n/)[0]?.trim();
      return okRow(`package reader: aapt2 present${line ? ` (${line})` : ""}`);
    }
  }
  return warnRow(
    "package reader: aapt2 not found",
    "install Android SDK build-tools and put `aapt2` on PATH or set ANDROID_HOME (`app_install` on a physical device refuses without it)",
  );
}

async function checkScreen(
  env: NodeJS.ProcessEnv,
  serial: string,
  io: AndroidDeviceIO,
): Promise<Check> {
  const apps = androidDeviceAppsFrom(env);
  const appId = env[ANDROID_APP_ID_ENV]?.trim();
  try {
    const fg = parseStrictCurrentFocus(await io.text(foregroundArgs(serial)));
    if (!fg) {
      return warnRow(
        "screen: no focus window reported",
        "unlock the phone by hand and bring the allowlisted app to the front (the foreground fence refuses reads and input otherwise)",
      );
    }
    const allowed = appId ? fg.packageName === appId : onAndroidAppList(apps, fg.packageName);
    if (!allowed) {
      return warnRow(
        `screen: frontmost app is "${fg.packageName}", not the allowlisted app`,
        "unlock the phone, dismiss any system dialog, and bring the allowlisted app to the front",
      );
    }
    return okRow(`screen: allowlisted app "${fg.packageName}" is frontmost`);
  } catch (err) {
    return warnRow(
      `screen: foreground check failed (${shortError(err, [serial])})`,
      "verify adb connectivity and run doctor again",
    );
  }
}

const PINCH_GROUP = "android-pinch";

/** Return the `android-pinch` helper doctor row (RFC 0018), or empty when
 *  neither `android-app`, `BROWX_ANDROID_DEVICE_ALLOWLIST`, nor
 *  `BROWX_ANDROID_PINCH_DEX_PATH` is active. Never fails doctor. */
export function androidPinchChecks(
  deps: Pick<AndroidDeviceDoctorDeps, "env" | "androidAppEngineSelected"> = {},
): Check[] {
  const env = deps.env ?? process.env;
  const overridePath = env[ANDROID_PINCH_DEX_PATH_ENV]?.trim();
  const hasAllowlist = androidDeviceAllowlistFrom(env).length > 0;
  if (!overridePath && !deps.androidAppEngineSelected && !hasAllowlist) {
    return [];
  }

  if (overridePath) {
    try {
      const dex = loadVerifiedPinchDex(overridePath);
      return [
        {
          name: PINCH_GROUP,
          ok: true,
          detail: `pinch helper override valid (${dex.bytes} bytes, sha256 ${dex.sha256.slice(0, 12)}...)`,
        },
      ];
    } catch (err) {
      return [
        {
          name: PINCH_GROUP,
          ok: true,
          warn: true,
          detail: `pinch helper override rejected (${shortError(err)})`,
          fix: `point ${ANDROID_PINCH_DEX_PATH_ENV} at a read-only (chmod 0444) regular .dex file <= 64 KiB owned by the current user inside a non-symlink private directory`,
        },
      ];
    }
  }

  if (ANDROID_PINCH_HELPER_PIN !== null) {
    return [
      {
        name: PINCH_GROUP,
        ok: true,
        detail: `pinch helper pin configured (v${ANDROID_PINCH_HELPER_PIN.version}, ${ANDROID_PINCH_HELPER_PIN.bytes} bytes)`,
      },
    ];
  }

  return [
    {
      name: PINCH_GROUP,
      ok: true,
      info: true,
      detail:
        "pinch helper: unconfigured (no published DEX pin yet; gesture_pinch refuses with native-pinch-needs-multitouch-driver). Build locally with helpers/android/pinch/fetch-d8.sh + build.sh and set BROWX_ANDROID_PINCH_DEX_PATH",
      enable: `D8_JAR="$(bash helpers/android/pinch/fetch-d8.sh)" bash helpers/android/pinch/build.sh && ${ANDROID_PINCH_DEX_PATH_ENV}="$PWD/helpers/android/pinch/build/browxai-pinch.dex"`,
    },
  ];
}
