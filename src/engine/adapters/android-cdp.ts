// AndroidCdpAdapter: real Chrome-on-Android and Android WebView attached over
// adb + CDP. Because both speak full CDP, this adapter:
//   - declares `deep: true` (ANDROID_CAPABILITIES);
//   - hands the session layer a raw connected Browser, just like the Chromium
//     adapter;
//   - reuses the existing CdpSnapshotSubstrate / CdpNetworkSubstrate verbatim.
//
// Security and lifecycle contract:
//   - Emulator-first (`emulator-<port>`). Physical phones require their exact
//     `adb devices` serial on RFC 0017 `BROWX_ANDROID_DEVICE_ALLOWLIST` (no
//     second allowlist) and pass the strict G5 foreground fence before any
//     `adb forward` is created.
//   - WebView mode (`BROWX_ANDROID_WEBVIEW_APP`) resolves the allowlisted
//     package's PIDs via `pidof` and matches `@webview_devtools_remote_<pid>`
//     in `/proc/net/unix`.
//   - Every `adb forward` binds a unique loopback port and is removed
//     idempotently on teardown, mid-start failure, or close-during-start abort.
//   - Physical serials and `host:port` endpoints are never echoed in errors.

import { randomUUID } from "node:crypto";
import type { Browser } from "playwright-core";
import { ATTACH_TARGET_CALL_TIMEOUT_MS } from "../../session/attach-pool.js";
import { teardownCall, withDeadline } from "../../util/deadline.js";
import { resolveBrowserType } from "../select.js";
import { capabilitiesFor } from "../capabilities.js";
import type { EngineCapabilities, EngineKind } from "../types.js";
import {
  AdbNotInstalledError,
  CHROME_ANDROID_SOCKET,
  ChromeSocketUnreachableError,
  defaultAdbRunner,
  defaultFetcher,
  pickFreePort,
  devicesArgs,
  forwardArgs,
  forwardRemoveArgs,
  parseDevices,
  versionUrl,
  extractWsUrl,
  type AdbRunner,
  type Fetcher,
} from "./adb.js";
import { firstAdbErrorLine, maskTransportText } from "./android-app/adb-commands.js";
import type { AndroidDeviceClass } from "./android-app/device-config.js";
import { NativeDeviceError } from "./android-app/device-error.js";
import type { AndroidDeviceLeaseTable } from "./android-app/device-leases.js";
import {
  assertPhysicalAndroidCdpGuards,
  discoverWebViewSocket,
  runSanitizedAdb,
  selectAndroidCdpDevice,
  validateAndroidCdpPolicyBeforeAdb,
  type AndroidCdpTargetMode,
} from "./android-cdp-policy.js";

/** The handles an Android attach surfaces: the connected `Browser`, plus the
 *  bookkeeping the session layer needs to tear the adb forward and shared
 *  device lease down on close. */
export interface AndroidAttachHandles {
  browser: Browser;
  /** The loopback port the device socket was forwarded to. */
  localPort: number;
  /** The device serial the forward was scoped to (internal; never log physical serials). */
  serial: string;
  /** Whether the attached target is an emulator or an allowlisted physical phone. */
  deviceClass: AndroidDeviceClass;
  /** Safe attach-pool key (hashes physical serials so they never appear in pool errors). */
  endpointKey: string;
  /** Chrome or WebView target mode. */
  mode: AndroidCdpTargetMode;
  /** Forwarded remote abstract socket name. */
  socket: string;
  /** Tears down the adb forward (`adb forward --remove tcp:<port>`). Idempotent
   *  and best-effort; resolves even if the device was unplugged. */
  removeForward(): Promise<void>;
  /** Releases the shared Android device lease (when acquired). Idempotent. */
  releaseLease(): Promise<void>;
}

/** Injectable dependencies for unit-testing orchestration without a device. */
export interface AndroidAdapterDeps {
  runAdb?: AdbRunner;
  fetchJson?: Fetcher;
  pickPort?: () => Promise<number>;
  connectOverCdp?: (wsUrl: string) => Promise<Browser>;
  env?: NodeJS.ProcessEnv;
}

export interface AndroidAttachOptions {
  serial?: string;
  sessionId?: string;
  leaseTable?: AndroidDeviceLeaseTable;
  signal?: AbortSignal;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("android-attach-aborted: session was closed while attaching over adb.");
  }
}

function sanitizeAttachError(err: unknown, serial: string, deviceClass: AndroidDeviceClass): Error {
  if (deviceClass === "emulator") {
    return err instanceof Error ? err : new Error(String(err));
  }
  const raw = err instanceof Error ? err.message : String(err);
  const masked = maskTransportText(raw, serial);
  if (err instanceof Error && masked === err.message) return err;
  if (err instanceof NativeDeviceError) {
    const prefix = `${err.code}: `;
    const detail = masked.startsWith(prefix) ? masked.slice(prefix.length) : masked;
    return new NativeDeviceError(err.code, detail);
  }
  if (err instanceof ChromeSocketUnreachableError) {
    const wrapped = new Error(masked);
    Object.setPrototypeOf(wrapped, ChromeSocketUnreachableError.prototype);
    wrapped.name = err.name;
    return wrapped;
  }
  const wrapped = new Error(masked);
  if (err instanceof Error) wrapped.name = err.name;
  return wrapped;
}

function isAmbiguousForwardFailure(err: unknown): boolean {
  const code = err instanceof Error ? (err as { code?: string }).code : undefined;
  if (code === "ETIMEDOUT") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /timed ?out|timeout|aborted|ETIMEDOUT|ECONNRESET|closed|ambiguous/i.test(msg);
}

async function connectOverCdpWithBounds(
  connectOverCdp: (wsUrl: string) => Promise<Browser>,
  wsUrl: string,
  signal?: AbortSignal,
): Promise<Browser> {
  throwIfAborted(signal);
  const connecting = connectOverCdp(wsUrl);
  let settled = false;
  const onLate = (late: Browser): void => {
    if (!settled) void teardownCall(Promise.resolve().then(() => late.close()));
  };

  let abortListener: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        abortListener = () => {
          reject(new Error("android-attach-aborted: session was closed while attaching over adb."));
        };
        if (signal.aborted) {
          abortListener();
        } else {
          signal.addEventListener("abort", abortListener, { once: true });
        }
      })
    : undefined;

  try {
    const raceTarget = abortPromise ? Promise.race([connecting, abortPromise]) : connecting;
    const browser = await withDeadline(
      raceTarget,
      ATTACH_TARGET_CALL_TIMEOUT_MS,
      "android-cdp-connect",
    );
    settled = true;
    return browser;
  } catch (err) {
    void connecting.then(onLate, () => undefined);
    throw err;
  } finally {
    if (signal && abortListener) {
      signal.removeEventListener("abort", abortListener);
    }
  }
}

async function runMaskedDevicesAdb(runAdb: AdbRunner): Promise<string> {
  try {
    return await runAdb(devicesArgs());
  } catch (err) {
    if (err instanceof AdbNotInstalledError) throw err;
    const raw = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(maskTransportText(raw));
    if (err instanceof Error) wrapped.name = err.name;
    throw wrapped;
  }
}

export class AndroidCdpAdapter {
  readonly engine: EngineKind = "android";
  readonly capabilities: EngineCapabilities;
  private readonly runAdb: AdbRunner;
  private readonly fetchJson: Fetcher;
  private readonly pickPort: () => Promise<number>;
  private readonly connectOverCdp: (wsUrl: string) => Promise<Browser>;
  private readonly env: NodeJS.ProcessEnv;

  constructor(deps: AndroidAdapterDeps = {}) {
    // android always has a declaration (see capabilities.ts).
    this.capabilities = capabilitiesFor("android")!;
    this.runAdb = deps.runAdb ?? defaultAdbRunner;
    this.fetchJson = deps.fetchJson ?? defaultFetcher;
    this.pickPort = deps.pickPort ?? pickFreePort;
    this.connectOverCdp =
      deps.connectOverCdp ??
      ((wsUrl: string) => resolveBrowserType(this.engine).connectOverCDP(wsUrl));
    this.env = deps.env ?? process.env;
  }

  /** Discover a ready, policy-permitted device. Enforces emulator-first vs
   *  RFC 0017 `BROWX_ANDROID_DEVICE_ALLOWLIST` before returning a serial. */
  async discoverDevice(serial?: string): Promise<string> {
    validateAndroidCdpPolicyBeforeAdb(this.env, serial);
    const stdout = await runMaskedDevicesAdb(this.runAdb);
    const resolved = selectAndroidCdpDevice(parseDevices(stdout), this.env, serial);
    return resolved.serial;
  }

  /** Attach to Android Chrome or an allowlisted app's WebView over adb + CDP.
   *  On any failure or abort after a lease or forward is created, both are
   *  cleaned up before the error propagates (no leaked adb forwards or leases). */
  async attach(opts: AndroidAttachOptions = {}): Promise<AndroidAttachHandles> {
    const { mode } = validateAndroidCdpPolicyBeforeAdb(this.env, opts.serial);
    throwIfAborted(opts.signal);

    const devicesOut = await runMaskedDevicesAdb(this.runAdb);
    const resolved = selectAndroidCdpDevice(parseDevices(devicesOut), this.env, opts.serial);
    const { serial, deviceClass, endpointKey } = resolved;
    throwIfAborted(opts.signal);

    const rawReleaseLease = opts.leaseTable
      ? opts.leaseTable.acquire({
          serial,
          sessionId: opts.sessionId ?? `android-cdp-${randomUUID()}`,
          kind: "cdp",
          ...(mode.kind === "webview" ? { appId: mode.appId, isWebView: true } : {}),
        })
      : undefined;

    let leasePromise: Promise<void> | undefined;
    const releaseLease = (): Promise<void> => {
      leasePromise ??= (rawReleaseLease ? rawReleaseLease() : Promise.resolve()).catch(
        () => undefined,
      );
      return leasePromise;
    };

    let removeForward: (() => Promise<void>) | undefined;
    let browser: Browser | undefined;
    let onDisconnected: (() => void) | undefined;

    try {
      if (deviceClass === "device") {
        await assertPhysicalAndroidCdpGuards(this.runAdb, serial, mode, this.env);
      }
      throwIfAborted(opts.signal);

      const socket =
        mode.kind === "webview"
          ? await discoverWebViewSocket(this.runAdb, serial, mode.appId)
          : CHROME_ANDROID_SOCKET;
      throwIfAborted(opts.signal);

      const localPort = await this.pickPort();
      throwIfAborted(opts.signal);

      try {
        await runSanitizedAdb(this.runAdb, forwardArgs(localPort, serial, socket), serial);
      } catch (err) {
        if (opts.signal?.aborted || isAmbiguousForwardFailure(err)) {
          await this.runAdb(forwardRemoveArgs(localPort, serial)).catch(() => undefined);
        }
        if (deviceClass === "device") {
          throw new Error(`adb-forward-failed: ${firstAdbErrorLine(err, serial)}`);
        }
        throw err;
      }

      let removePromise: Promise<void> | undefined;
      removeForward = (): Promise<void> => {
        if (browser && onDisconnected) {
          browser.off?.("disconnected", onDisconnected);
          onDisconnected = undefined;
        }
        removePromise ??= this.runAdb(forwardRemoveArgs(localPort, serial))
          .then(() => undefined)
          .catch(() => undefined);
        return removePromise;
      };

      throwIfAborted(opts.signal);

      const versionBody = await this.fetchJson(versionUrl(localPort));
      throwIfAborted(opts.signal);

      const wsUrl = extractWsUrl(versionBody, localPort);
      browser = await connectOverCdpWithBounds(this.connectOverCdp, wsUrl, opts.signal);
      throwIfAborted(opts.signal);

      const cleanupOnDisconnect = removeForward;
      onDisconnected = () => {
        void cleanupOnDisconnect().finally(() => releaseLease());
      };
      browser.once?.("disconnected", onDisconnected);

      return {
        browser,
        localPort,
        serial,
        deviceClass,
        endpointKey,
        mode,
        socket,
        removeForward,
        releaseLease,
      };
    } catch (err) {
      if (browser) await teardownCall(browser.close());
      if (removeForward) await removeForward();
      await releaseLease();
      throw sanitizeAttachError(err, serial, deviceClass);
    }
  }

  /** Managed / ephemeral launch is not supported on Android (attach-only). */
  launch(): Promise<never> {
    return Promise.reject(
      new Error(
        "android-launch-not-supported: the android engine only attaches. browxai cannot launch " +
          "Chrome on a phone you control. Open Chrome on the device yourself, then attach over " +
          'adb with open_session({ mode: "attached" }).',
      ),
    );
  }
}
