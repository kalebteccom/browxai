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
  forceStopArgs,
  foregroundArgs,
  parseStrictCurrentFocus,
  type ForegroundApp,
} from "./adb-commands.js";
import { defaultAapt2Runner, type Aapt2Runner } from "./apk-package.js";
import {
  AndroidDevice,
  KEYEVENT_BATCH,
  type AndroidDeviceIO,
  type AndroidRunAsOp,
  type AndroidScratchOp,
} from "./device.js";
import { assertPhoneKeyAllowed, foregroundRefusal, sanitizePhoneIO } from "./phone-io.js";
export { ALLOWED_PHONE_KEYCODES, sanitizePhoneIO } from "./phone-io.js";
import { isAndroidSystemApp, type AndroidAppVerb } from "./device-app-policy.js";
import { onAndroidAppList } from "./device-config.js";
import type { AndroidDeviceRateLimiter } from "./device-limits.js";
import { runPhonePinch } from "./pinch-phone.js";
import type { AndroidPinchReport, AndroidPinchRequest } from "./pinch-runner.js";
import { readShowPassword, runSecretTyping, showPasswordVerdict } from "./secret-text-runner.js";
import {
  admitAndroidPhoneApp,
  approvalKey,
  assertManagedPhoneVideoPath,
  assertPhoneLogcatPackageAllowed,
  assertPhoneLogcatPidValid,
  checkAndroidPhoneApp,
  checkPhoneForegroundAllowed,
  installPhoneApk,
  openPhoneDeepLink,
  phoneRefusalError,
  readPhoneSystemPackages,
  readWithTransportRetry,
  realSleep,
  runGuardedPhoneInput,
  typePhoneTextLines,
  type Sleep,
} from "./phone-device-helpers.js";

export type { Sleep };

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
    await this.runInput(() =>
      typePhoneTextLines(this.phoneIo, this.serial, value, () => this.assertForeground()),
    );
  }

  /** Refuse an action needing `count` inputs before the first one is spent. */
  readonly assertInputCapacity = (count: number): void => this.deps.limits.check("input", count);

  /** Validate G8 key policy before any target tap, rate-limit charge, or adb call. */
  assertKeyAllowed(keycode: string, opts?: { raw?: boolean }): void {
    assertPhoneKeyAllowed(keycode, opts);
  }

  override async keyEvent(
    keycode: string | readonly string[],
    opts?: { raw?: boolean },
  ): Promise<void> {
    for (const key of new Set([keycode].flat())) this.assertKeyAllowed(key, opts);
    const keys = [keycode].flat();
    await this.runInput(async () => {
      for (let at = 0; at < keys.length; at += KEYEVENT_BATCH) {
        // A long list spans several adb calls. `runInput` checked before the first.
        if (at > 0) await this.assertForeground();
        await super.keyEvent(keys.slice(at, at + KEYEVENT_BATCH));
      }
    });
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
    await installPhoneApk({
      apkPath,
      reinstall,
      serial: this.serial,
      io: this.phoneIo,
      aapt2: this.aapt2,
      limits: this.deps.limits,
      readSystemPackages: () => this.readSystemPackages(),
      admit: (verb, packageName, systemPackages) => this.admit(verb, packageName, systemPackages),
    });
  }

  /** G12: never uninstall on a physical device, allowlisted or not. */
  override uninstall(_packageName: string): Promise<void> {
    return Promise.reject(phoneRefusalError("uninstall"));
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
    return Promise.reject(phoneRefusalError("reset"));
  }

  /** G7 + D9: check `BROWX_ANDROID_DEVICE_URL_SCHEMES` (empty refuses all),
   *  enforce `deepLink` rate limit, and pin `am start -p <currentAppId>`. */
  override async openDeepLink(url: string): Promise<void> {
    await openPhoneDeepLink({
      url,
      serial: this.serial,
      io: this.phoneIo,
      schemes: this.deps.schemes,
      apps: this.deps.apps,
      currentAppId: this.currentAppId,
      limits: this.deps.limits,
    });
  }

  /** G14: force-stop the app under test on close iff it is allowlisted. Never throws. */
  async terminateOnClose(packageName: string): Promise<void> {
    if (!onAndroidAppList(this.deps.apps, packageName)) return;
    await this.phoneIo.text(forceStopArgs(packageName, this.serial)).catch(() => undefined);
  }

  // ─── NativeAppGuard (G3 confirmation bridge) ────────────────────────────────

  async check(verb: NativeAppVerb, subject: string): Promise<NativeAppDecision> {
    return checkAndroidPhoneApp({
      verb,
      subject,
      apps: this.deps.apps,
      aapt2: this.aapt2,
      readSystemPackages: () => this.readSystemPackages(),
    });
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
    admitAndroidPhoneApp({
      verb,
      packageName,
      apps: this.deps.apps,
      systemPackages,
      approved: this.approved,
    });
  }

  /** Resolve PID only for an allowlisted package, behind the G5 foreground fence. */
  override async pidOf(packageName: string): Promise<number | null> {
    assertPhoneLogcatPackageAllowed(this.deps.apps, packageName);
    return this.readWithRetry(async () => {
      await this.assertForeground();
      return super.pidOf(packageName);
    });
  }

  /** Physical Android devices NEVER stream unscoped logcat (other apps' private
   *  data lives in the global ring). Requires a positive PID and G5 foreground fence. */
  override async openLogcat(pid?: number): Promise<NativeLogStream> {
    assertPhoneLogcatPidValid(pid);
    await this.assertForeground();
    return super.openLogcat(pid);
  }

  /** G5 foreground fence check used before starting and while polling native video
   *  recording on a physical phone. Fails closed on lock screens, overlays, off-list
   *  apps, or transport errors, and never echoes the device serial. */
  async checkForegroundAllowed(): Promise<
    { allowed: true } | { allowed: false; code: string; reason: string }
  > {
    return checkPhoneForegroundAllowed({
      serial: this.serial,
      apps: this.deps.apps,
      strictForeground: () => this.strictForeground(),
    });
  }

  /** Enforce G5 foreground fence and strict managed remote path confinement before
   *  starting `screenrecord` on a physical Android device. */
  override async startScreenRecord(
    remotePath: string,
    opts?: { timeLimitSec?: number; size?: { width: number; height: number } },
  ): Promise<NativeVideoProcess> {
    assertManagedPhoneVideoPath(remotePath, "screenrecord path");
    await this.assertForeground();
    return super.startScreenRecord(remotePath, opts);
  }

  /** Pull ONLY a browxai-managed temporary recording file from `/data/local/tmp/`.
   *  Allowed even after a G5 truncation stops recording so the already-captured
   *  prefix can be finalized and cleaned up off the phone. */
  override async pullVideoFile(remotePath: string, localPath: string): Promise<void> {
    assertManagedPhoneVideoPath(remotePath, "video pull");
    await super.pullVideoFile(remotePath, localPath);
  }

  /** Remove ONLY a browxai-managed temporary recording file from `/data/local/tmp/`. */
  override async removeRemoteVideoFile(remotePath: string): Promise<void> {
    assertManagedPhoneVideoPath(remotePath, "remote cleanup");
    await super.removeRemoteVideoFile(remotePath);
  }

  /** Physical Android devices refuse runtime-permission mutation (owner's phone state). */
  override setRuntimePermission(_a: "grant" | "revoke", _p: string, _perm: string): Promise<void> {
    return Promise.reject(phoneRefusalError("permissions"));
  }

  /** Physical Android devices refuse emulator scratch push/pull transfers. */
  override manageScratch(_op: AndroidScratchOp): Promise<string> {
    return Promise.reject(phoneRefusalError("scratch"));
  }

  /** Physical Android devices refuse `run-as` app-data file transfers. */
  override runAsAppData(_op: AndroidRunAsOp): Promise<string> {
    return Promise.reject(phoneRefusalError("run-as"));
  }

  private async readSystemPackages(): Promise<Set<string>> {
    return readPhoneSystemPackages(this.phoneIo, this.serial, (fn) => this.readWithRetry(fn));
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
    return readWithTransportRetry(this.sleep, fn);
  }

  private async runInput(fn: () => Promise<void>): Promise<void> {
    return runGuardedPhoneInput({
      serial: this.serial,
      limits: this.deps.limits,
      assertForeground: () => this.assertForeground(),
      fn,
    });
  }
}
