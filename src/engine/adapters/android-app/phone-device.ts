// `AndroidPhoneDevice`: the single chokepoint subclass of `AndroidDevice` that
// enforces every physical-device guard rail (RFC 0017 G2 to G14, Install, and
// Transport) without changing emulator behaviour.
//
// `test/architecture/android-phone-device-guard.test.ts` inspects
// `AndroidDevice.prototype` and fails CI if any non-metadata method is added to
// `AndroidDevice` without an override here.

import type {
  NativeAppDecision,
  NativeAppGuard,
  NativeAppVerb,
  NativeLogStream,
  NativeSecretTypeReport,
  NativeSecretTypeRequest,
  NativeVideoProcess,
} from "../../native-types.js";
import { log } from "../../../util/logging.js";
import {
  deepLinkArgs,
  firstAdbErrorLine,
  forceStopArgs,
  foregroundArgs,
  inputTextArgs,
  installArgs,
  installFailure,
  isManagedRemoteVideoPath,
  keyEventArgs,
  listSystemPackagesArgs,
  parsePackages,
  parseStrictCurrentFocus,
  schemeOf,
  type ForegroundApp,
} from "./adb-commands.js";
import { defaultAapt2Runner, readApkPackageName, type Aapt2Runner } from "./apk-package.js";
import {
  AndroidDevice,
  NativeDeviceError,
  type AndroidDeviceIO,
  type AndroidRunAsOp,
  type AndroidScratchOp,
} from "./device.js";
import { assertPhoneKeyAllowed, foregroundRefusal, sanitizePhoneIO } from "./phone-io.js";
export { ALLOWED_PHONE_KEYCODES, sanitizePhoneIO } from "./phone-io.js";
import {
  androidAppVerdict,
  isAndroidSystemApp,
  unapprovedAndroidAppError,
  type AndroidAppVerb,
} from "./device-app-policy.js";
import {
  ANDROID_DEVICE_APPS_ENV,
  ANDROID_DEVICE_URL_SCHEMES_ENV,
  onAndroidAppList,
} from "./device-config.js";
import { isSystemAppPrefix } from "./device-settings.js";
import type { AndroidDeviceRateLimiter } from "./device-limits.js";
import { runPhonePinch } from "./pinch-phone.js";
import type { AndroidPinchReport, AndroidPinchRequest } from "./pinch-runner.js";
import { readShowPassword, runSecretTyping, showPasswordVerdict } from "./secret-text-runner.js";

const READ_RETRY_MS = 1_000;
const INSTALL_TIMEOUT_MS = 180_000;

export type Sleep = (ms: number) => Promise<void>;

const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface AndroidPhoneDeviceDeps {
  /** Exact allowlisted `adb devices` serial. */
  serial: string;
  /** Raw `adb` IO; wrapped with first-line error sanitization and serial/host masking. */
  io: AndroidDeviceIO;
  /** `BROWX_ANDROID_DEVICE_APPS` (exact, case-sensitive). */
  apps: readonly string[];
  /** Initial app under test (`BROWX_ANDROID_APP_ID`), used to pin `-p` deep links. */
  appId: string;
  /** `BROWX_ANDROID_DEVICE_URL_SCHEMES`. Empty refuses every deep link. */
  schemes: readonly string[];
  /** Per-session rate limiter (G10). */
  limits: AndroidDeviceRateLimiter;
  /** APK package reader (`aapt2 dump packagename`). */
  aapt2?: Aapt2Runner;
  /** Injected sleep for read-retry and pinch teardown tests. */
  sleep?: Sleep;
  /** Optional override for mid-gesture G3 foreground poll interval (default 100 ms). */
  pinchPollIntervalMs?: number;
  /** Optional override for remote PID SIGTERM-to-SIGKILL grace window (default 250 ms). */
  pinchTermGraceMs?: number;
}

function isTransportError(err: unknown): boolean {
  return err instanceof NativeDeviceError && err.code === "adb-failed";
}

/** Case-sensitive single-use approval key (`verb:packageName`). */
function approvalKey(verb: AndroidAppVerb, packageName: string): string {
  return `${verb}:${packageName}`;
}

export class AndroidPhoneDevice extends AndroidDevice implements NativeAppGuard {
  /** Tells `NativeActionSubstrate` to refuse filling password fields on physical devices. */
  readonly refuseSecureField = true;

  private readonly phoneIo: AndroidDeviceIO;
  private readonly aapt2: Aapt2Runner;
  private readonly sleep: Sleep;
  private readonly approved = new Set<string>();
  private currentAppId: string;

  constructor(private readonly deps: AndroidPhoneDeviceDeps) {
    const safeIo = sanitizePhoneIO(deps.io, deps.serial);
    super(deps.serial, safeIo);
    this.phoneIo = safeIo;
    this.aapt2 = deps.aapt2 ?? defaultAapt2Runner();
    this.sleep = deps.sleep ?? realSleep;
    this.currentAppId = deps.appId;
  }

  // ─── Screen reads (G5 foreground fence + single read retry) ─────────────────

  override async dumpHierarchy(): Promise<string> {
    return this.readWithRetry(async () => {
      await this.assertForeground();
      return super.dumpHierarchy();
    });
  }

  override async screenshot(): Promise<Buffer> {
    return this.readWithRetry(async () => {
      await this.assertForeground();
      return super.screenshot();
    });
  }

  override async foreground(): Promise<ForegroundApp | null> {
    return this.readWithRetry(() => this.strictForeground());
  }

  // ─── Input primitives (G5 fence + G8 keys + G10 rate limits + no input retry) ──

  override async tap(x: number, y: number): Promise<void> {
    await this.runInput(() => super.tap(x, y));
  }

  override async swipe(
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs: number,
  ): Promise<void> {
    await this.runInput(() => super.swipe(from, to, durationMs));
  }

  override async motionEvent(phase: "DOWN" | "MOVE" | "UP", x: number, y: number): Promise<void> {
    await this.runInput(() => super.motionEvent(phase, x, y));
  }

  override async typeText(value: string): Promise<void> {
    await this.runInput(async () => {
      const lines = value.split("\n");
      for (const [i, line] of lines.entries()) {
        if (i > 0) await this.phoneIo.text(keyEventArgs("KEYCODE_ENTER", this.serial));
        if (line.length > 0) await this.phoneIo.text(inputTextArgs(line, this.serial));
      }
    });
  }

  /** Validate G8 key policy before any target tap, rate-limit charge, or adb call. */
  assertKeyAllowed(keycode: string, opts?: { raw?: boolean }): void {
    assertPhoneKeyAllowed(keycode, opts);
  }

  override async keyEvent(keycode: string, opts?: { raw?: boolean }): Promise<void> {
    this.assertKeyAllowed(keycode, opts);
    await this.runInput(() => super.keyEvent(keycode));
  }

  /** Guarded two-finger pinch on a physical Android device (RFC 0018 G1-G10). */
  override async pinch(req: AndroidPinchRequest): Promise<AndroidPinchReport> {
    return runPhonePinch(
      {
        device: this,
        io: this.phoneIo,
        apps: this.deps.apps,
        limits: this.deps.limits,
        sleep: this.sleep,
        strictForeground: () => this.strictForeground(),
        assertForeground: () => this.assertForeground(),
        foregroundRefusal,
        dumpRawHierarchy: () => super.dumpHierarchy(),
        checkForegroundAllowed: () => this.checkForegroundAllowed(),
        ...(this.deps.pinchPollIntervalMs !== undefined
          ? { pollIntervalMs: this.deps.pinchPollIntervalMs }
          : {}),
        ...(this.deps.pinchTermGraceMs !== undefined
          ? { termGraceMs: this.deps.pinchTermGraceMs }
          : {}),
      },
      req,
    );
  }

  /** Blind secret preflight on a phone (RFC 0019 D6): the helper resolves, and
   *  `show_password` is read. Echo on warns, or refuses under
   *  BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT=1. */
  override async prepareSecretTyping(
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): Promise<NativeSecretTypeReport> {
    await super.prepareSecretTyping(env);
    const raw = await readShowPassword(this.phoneIo, this.serial);
    return { warnings: showPasswordVerdict(raw, env) };
  }

  /** Blind secret typing on a phone: before every chunk, the G5 foreground
   *  fence and one input-rate charge; a transport drop is never retried. The
   *  sanitized phone IO already masks the serial in helper stderr. */
  override async typeSecret(req: NativeSecretTypeRequest): Promise<NativeSecretTypeReport> {
    return runSecretTyping(this, this.phoneIo, req, {
      beforeChunk: async () => {
        this.deps.limits.check("input");
        await this.assertForeground();
        this.deps.limits.take("input");
      },
      sleep: this.sleep,
      unconfirmedOnTransportFailure: true,
    });
  }

  // ─── App lifecycle (G2, G3, G4, G7, G10, G12, G13, G14, Install) ────────────

  /** Installed packages cut strictly to `BROWX_ANDROID_DEVICE_APPS`. Nothing
   *  else on the phone is reported, not even a count (G2). */
  override async packages(_thirdPartyOnly = true): Promise<string[]> {
    const installed = await this.readWithRetry(() => super.packages(false));
    return installed.filter((pkg) => onAndroidAppList(this.deps.apps, pkg));
  }

  /** Inspect APK via `aapt2 dump packagename`, enforce G2/G3/G4/G10, then
   *  install without `-g`, `-d`, or `-t`. */
  override async install(apkPath: string, reinstall: boolean): Promise<void> {
    const packageName = await readApkPackageName(apkPath, this.aapt2);
    const systemPackages = await this.readSystemPackages();
    this.admit("install", packageName, systemPackages);
    this.deps.limits.take("install");
    let out: string;
    try {
      out = await this.phoneIo.text(
        installArgs(apkPath, reinstall, this.serial),
        INSTALL_TIMEOUT_MS,
      );
    } catch (err) {
      if (err instanceof NativeDeviceError && err.code === "adb-missing") throw err;
      throw new NativeDeviceError(
        "android-device-install-failed",
        `${packageName}: ${firstAdbErrorLine(err, this.serial)}`,
      );
    }
    const failure = installFailure(out);
    if (failure) {
      throw new NativeDeviceError("android-device-install-failed", `${packageName}: ${failure}`);
    }
    log.info("android-device: installed", { packageName });
  }

  /** G12: never uninstall on a physical device, allowlisted or not. */
  override uninstall(_packageName: string): Promise<void> {
    return Promise.reject(
      new NativeDeviceError(
        "android-device-uninstall-refused",
        "`app_uninstall` is refused on a physical Android device to protect app data. Uninstall " +
          "apps on the phone by hand.",
      ),
    );
  }

  override async launchApp(packageName: string): Promise<string> {
    const systemPackages = await this.readSystemPackages();
    this.admit("launch", packageName, systemPackages);
    this.deps.limits.take("launch");
    const component = await super.launchApp(packageName);
    // Only pin subsequent deep links (`am start -p`) to allowlisted non-system
    // apps: a one-shot human confirmation for an unlisted or system app must
    // never let later `navigate` calls target it without confirmation.
    if (
      onAndroidAppList(this.deps.apps, packageName) &&
      !isAndroidSystemApp(packageName, systemPackages)
    ) {
      this.currentAppId = packageName;
    }
    log.info("android-device: launched", { packageName });
    return component;
  }

  override async terminateApp(packageName: string): Promise<void> {
    const systemPackages = await this.readSystemPackages();
    this.admit("terminate", packageName, systemPackages);
    this.deps.limits.take("launch");
    await super.terminateApp(packageName);
    log.info("android-device: terminated", { packageName });
  }

  /** G12: never clear app data on a physical device, allowlisted or not. */
  override clearApp(_packageName: string): Promise<void> {
    return Promise.reject(
      new NativeDeviceError(
        "android-device-reset-refused",
        "`app_reset` is refused on a physical Android device because `pm clear` deletes signed-in " +
          "app data. Reset the app on the phone by hand, or use an emulator for clean-slate runs.",
      ),
    );
  }

  /** G7 + D9: check `BROWX_ANDROID_DEVICE_URL_SCHEMES` (empty refuses all),
   *  enforce `deepLink` rate limit, and pin `am start -p <currentAppId>`. */
  override async openDeepLink(url: string): Promise<void> {
    const scheme = schemeOf(url);
    if (!scheme || !this.deps.schemes.includes(scheme)) {
      throw new NativeDeviceError(
        "android-device-scheme-not-allowed",
        `the "${scheme || "(none)"}" scheme is not on ${ANDROID_DEVICE_URL_SCHEMES_ENV}, so ` +
          "`navigate` does not open it on a physical Android device. " +
          (this.deps.schemes.length === 0
            ? "The list is empty, so every deep link refuses. "
            : `Allowed: ${this.deps.schemes.join(", ")}. `) +
          "On a phone `tel:`, `sms:`, `market:` and `content:` intents leave the app under test.",
      );
    }
    if (
      !onAndroidAppList(this.deps.apps, this.currentAppId) ||
      isSystemAppPrefix(this.currentAppId)
    ) {
      throw new NativeDeviceError(
        "android-device-app-not-allowed",
        `deep links on a physical Android device may only pin to an allowlisted non-system app on ${ANDROID_DEVICE_APPS_ENV}.`,
      );
    }
    this.deps.limits.take("deepLink");
    const out = await this.phoneIo.text(deepLinkArgs(url, this.serial, this.currentAppId));
    if (/Error:/i.test(out)) {
      throw new NativeDeviceError(
        "native-deep-link-failed",
        firstAdbErrorLine(new Error(out), this.serial),
      );
    }
    log.info("android-device: opened deep link", { scheme });
  }

  /** G14: force-stop the app under test on close iff it is allowlisted. Never throws. */
  async terminateOnClose(packageName: string): Promise<void> {
    if (!onAndroidAppList(this.deps.apps, packageName)) return;
    await this.phoneIo.text(forceStopArgs(packageName, this.serial)).catch(() => undefined);
  }

  // ─── NativeAppGuard (G3 confirmation bridge) ────────────────────────────────

  async check(verb: NativeAppVerb, subject: string): Promise<NativeAppDecision> {
    let appId: string;
    try {
      appId = verb === "install" ? await readApkPackageName(subject, this.aapt2) : subject;
    } catch (err) {
      return { kind: "refuse", error: err instanceof Error ? err.message : String(err) };
    }
    const systemPackages = await this.readSystemPackages();
    const verdict = androidAppVerdict(verb, appId, this.deps.apps, systemPackages);
    if (verdict.kind === "refuse") return { kind: "refuse", error: verdict.error.message };
    if (verdict.kind === "confirm") return { kind: "confirm", appId, why: verdict.why };
    return { kind: "allow" };
  }

  admitOnce(verb: NativeAppVerb, appId: string): void {
    this.approved.add(approvalKey(verb, appId));
  }

  forget(verb: NativeAppVerb, appId: string): void {
    this.approved.delete(approvalKey(verb, appId));
  }

  // ─── Internal fence, system-package, and transport helpers ──────────────────

  private admit(
    verb: AndroidAppVerb,
    packageName: string,
    systemPackages: ReadonlySet<string>,
  ): void {
    const verdict = androidAppVerdict(verb, packageName, this.deps.apps, systemPackages);
    if (verdict.kind === "allow") return;
    if (verdict.kind === "refuse") throw verdict.error;
    if (this.approved.delete(approvalKey(verb, packageName))) return;
    throw unapprovedAndroidAppError(verb, packageName, verdict.why);
  }

  /** Resolve PID only for an allowlisted package, behind the G5 foreground fence. */
  override async pidOf(packageName: string): Promise<number | null> {
    if (!onAndroidAppList(this.deps.apps, packageName)) {
      throw new NativeDeviceError(
        "android-device-logcat-unscoped",
        `refused to read logs for "${packageName}", which is not on ${ANDROID_DEVICE_APPS_ENV}. ` +
          "Physical Android devices only stream logs scoped to an allowlisted app's PID.",
      );
    }
    return this.readWithRetry(async () => {
      await this.assertForeground();
      return super.pidOf(packageName);
    });
  }

  /** Physical Android devices NEVER stream unscoped logcat (other apps' private
   *  data lives in the global ring). Requires a positive PID and G5 foreground fence. */
  override async openLogcat(pid?: number): Promise<NativeLogStream> {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
      throw new NativeDeviceError(
        "android-device-logcat-unscoped",
        "unscoped logcat is refused on a physical Android device because the global device log " +
          "contains other apps' data. Launch an allowlisted app so its PID can be resolved.",
      );
    }
    await this.assertForeground();
    return super.openLogcat(pid);
  }

  /** G5 foreground fence check used before starting and while polling native video
   *  recording on a physical phone. Fails closed on lock screens, overlays, off-list
   *  apps, or transport errors, and never echoes the device serial. */
  async checkForegroundAllowed(): Promise<
    { allowed: true } | { allowed: false; code: string; reason: string }
  > {
    try {
      const fg = await this.strictForeground();
      if (!fg || !onAndroidAppList(this.deps.apps, fg.packageName)) {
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
        reason: `could not verify foreground app on the physical device (${firstAdbErrorLine(err, this.serial)}); recording stopped fail-closed.`,
      };
    }
  }

  /** Enforce G5 foreground fence and strict managed remote path confinement before
   *  starting `screenrecord` on a physical Android device. */
  override async startScreenRecord(
    remotePath: string,
    opts?: { timeLimitSec?: number; size?: { width: number; height: number } },
  ): Promise<NativeVideoProcess> {
    if (!isManagedRemoteVideoPath(remotePath)) {
      throw new NativeDeviceError(
        "android-device-video-path-refused",
        "refused screenrecord path outside browxai's temporary recording directory.",
      );
    }
    await this.assertForeground();
    return super.startScreenRecord(remotePath, opts);
  }

  /** Pull ONLY a browxai-managed temporary recording file from `/data/local/tmp/`.
   *  Allowed even after a G5 truncation stops recording so the already-captured
   *  prefix can be finalized and cleaned up off the phone. */
  override async pullVideoFile(remotePath: string, localPath: string): Promise<void> {
    if (!isManagedRemoteVideoPath(remotePath)) {
      throw new NativeDeviceError(
        "android-device-video-path-refused",
        "refused video pull outside browxai's temporary recording directory.",
      );
    }
    await super.pullVideoFile(remotePath, localPath);
  }

  /** Remove ONLY a browxai-managed temporary recording file from `/data/local/tmp/`. */
  override async removeRemoteVideoFile(remotePath: string): Promise<void> {
    if (!isManagedRemoteVideoPath(remotePath)) {
      throw new NativeDeviceError(
        "android-device-video-path-refused",
        "refused remote cleanup outside browxai's temporary recording directory.",
      );
    }
    await super.removeRemoteVideoFile(remotePath);
  }

  /** Physical Android devices refuse runtime-permission mutation (owner's phone state). */
  override setRuntimePermission(_a: "grant" | "revoke", _p: string, _perm: string): Promise<void> {
    return Promise.reject(
      new NativeDeviceError(
        "android-device-permissions-refused",
        "grant_permissions is refused on physical Android devices; use an Android emulator.",
      ),
    );
  }

  /** Physical Android devices refuse emulator scratch push/pull transfers. */
  override manageScratch(_op: AndroidScratchOp): Promise<string> {
    return Promise.reject(
      new NativeDeviceError(
        "android-device-file-transfer-refused",
        "workspace file push and pull are refused on physical Android devices; use an emulator.",
      ),
    );
  }

  /** Physical Android devices refuse `run-as` app-data file transfers. */
  override runAsAppData(_op: AndroidRunAsOp): Promise<string> {
    return Promise.reject(
      new NativeDeviceError(
        "android-device-file-transfer-refused",
        "app-data file push and pull are refused on physical Android devices; use an emulator.",
      ),
    );
  }

  private async readSystemPackages(): Promise<Set<string>> {
    const out = await this.readWithRetry(() =>
      this.phoneIo.text(listSystemPackagesArgs(this.serial)),
    );
    return new Set(parsePackages(out));
  }

  private async strictForeground(): Promise<ForegroundApp | null> {
    return parseStrictCurrentFocus(await this.phoneIo.text(foregroundArgs(this.serial)));
  }

  private async assertForeground(): Promise<void> {
    const fg = await this.strictForeground();
    if (!fg || !onAndroidAppList(this.deps.apps, fg.packageName)) {
      throw foregroundRefusal(fg);
    }
  }

  private async readWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!isTransportError(err)) throw err;
      await this.sleep(READ_RETRY_MS);
      return fn();
    }
  }

  private async runInput(fn: () => Promise<void>): Promise<void> {
    // Fast-fail if already over cap without mutating counters or touching adb.
    this.deps.limits.check("input");
    // A foreground refusal or transport error during the fence happens before
    // any input is dispatched, so it neither burns input quota nor reports unconfirmed.
    await this.assertForeground();
    this.deps.limits.take("input");
    try {
      await fn();
    } catch (err) {
      if (!isTransportError(err)) throw err;
      throw new NativeDeviceError(
        "android-device-input-unconfirmed",
        "the adb transport failed during an input action on the physical device, which may have " +
          "landed. browxai does not retry input. Read the screen before acting again. " +
          firstAdbErrorLine(err, this.serial),
      );
    }
  }
}
