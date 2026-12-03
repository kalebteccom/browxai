// Runs one Android multi-touch pinch through the helper DEX (RFC 0018 D4-D11):
// geometry and bounds checks, staging, single-invocation positional `sh -c`
// verify+exec, host deadline, optional physical-device G3 mid-gesture
// foreground polling, and the pinch-specific error mapping. The session state
// it runs on (single-flight lock, confined staging under
// `/data/local/tmp/browx-pinch-<16hex>/pinch.dex`, close-during-start races,
// PID-verified `SIGTERM` (250 ms) -> `SIGKILL` teardown, guarded `rm -rf`
// cleanup) lives in `helper-session.ts`, shared with the secret text helper.

import { firstAdbErrorLine } from "./adb-commands.js";
import {
  parsePinchOutput,
  parsePinchPidLine,
  verifyAndExecPinchArgs,
} from "./adb-pinch-commands.js";
import type { AndroidDeviceIO } from "./device.js";
import { NativeDeviceError } from "./device-error.js";
import {
  computePinchGeometry,
  extractAppWindowBoundsFromHierarchy,
  type PinchBoundsRect,
  type PinchGeometryPlan,
} from "./pinch-geometry.js";
export { extractAppWindowBoundsFromHierarchy };
import {
  NATIVE_PINCH_NEEDS_DRIVER_CODE,
  resolvePinchHelper,
  type VerifiedPinchDex,
} from "./pinch-helper-pins.js";
import {
  spawnAndroidPinchProcess,
  startPinchForegroundPoller,
  type PinchForegroundVerdict,
} from "./pinch-process.js";
import {
  DEFAULT_REMOTE_TERM_GRACE_MS,
  acquireHelperLock,
  assertNotClosed,
  defaultSleep,
  ensureDexStaged,
  removeStagedDirBestEffort,
  stateFor,
  triggerAbort,
  type AbortReason,
  type AndroidPinchSessionState,
} from "./helper-session.js";
export { disposeAndroidPinchSession } from "./helper-session.js";

const MIN_PINCH_SDK = 29;
const HOST_TIMEOUT_OVERHEAD_MS = 3_000;
const HOST_TIMEOUT_MAX_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_MIN_POLL_DURATION_MS = 150;

export interface AndroidPinchRequest {
  readonly coords: { readonly x: number; readonly y: number };
  readonly scale: number;
  readonly steps?: number;
  readonly startOffset?: number;
  /** Optional frontmost allowlisted app root window bounds (physical devices G6). */
  readonly appBounds?: PinchBoundsRect;
  /** Optional env override (defaults to `process.env`; injectable in tests). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface AndroidPinchReport {
  readonly ok: boolean;
  readonly coords: { readonly x: number; readonly y: number };
  readonly scale: number;
  readonly steps: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface AndroidPinchDeviceSurface {
  readonly serial: string;
  sdkLevel(): Promise<number>;
  screenSize(): Promise<{ width: number; height: number }>;
}

export interface AndroidPinchRunHooks {
  /** Called before staging on physical devices (G2 pre-stage foreground fence). */
  beforeStage?(): Promise<void>;
  /** Called immediately before `app_process` spawn (G2 fence + G5 rate-limit charge). */
  beforeDispatch?(plan: PinchGeometryPlan): Promise<void>;
  /** Optional mid-gesture foreground check (physical devices G3). */
  checkForeground?(): Promise<PinchForegroundVerdict>;
  readonly pollIntervalMs?: number;
  readonly minPollDurationMs?: number;
  readonly remoteTermGraceMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maskText?: (text: string) => string;
  readonly unconfirmedOnTransportFailure?: boolean;
}

function wrapPinchError(err: unknown, fallbackCode: string): NativeDeviceError {
  if (err instanceof NativeDeviceError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const colon = /^([a-z][a-z0-9-]+):\s*(.*)$/s.exec(raw);
  if (colon) return new NativeDeviceError(colon[1]!, colon[2] || colon[1]!);
  return new NativeDeviceError(fallbackCode, raw);
}

function resolveDexOrThrow(env: Readonly<Record<string, string | undefined>>): VerifiedPinchDex {
  try {
    const resolved = resolvePinchHelper(env);
    if (resolved.kind === "override") return resolved.dex;
    throw new NativeDeviceError(
      NATIVE_PINCH_NEEDS_DRIVER_CODE,
      "pinned release DEX auto-download is not enabled yet; set BROWX_ANDROID_PINCH_DEX_PATH to a verified local DEX.",
    );
  } catch (err) {
    throw wrapPinchError(err, NATIVE_PINCH_NEEDS_DRIVER_CODE);
  }
}

function unconfirmedInputError(detail: unknown, serial: string): NativeDeviceError {
  return new NativeDeviceError(
    "android-device-input-unconfirmed",
    "the adb transport failed during pinch on the physical device, which may have landed. " +
      "browxai does not retry input. Read the screen before acting again. " +
      firstAdbErrorLine(detail, serial),
  );
}

async function resolveValidatedPlan(
  device: AndroidPinchDeviceSurface,
  state: AndroidPinchSessionState,
  req: AndroidPinchRequest,
): Promise<PinchGeometryPlan> {
  if (state.cachedSdk === null) {
    state.cachedSdk = await device.sdkLevel();
  }
  assertNotClosed(state);
  if (state.cachedSdk < MIN_PINCH_SDK) {
    throw new NativeDeviceError(
      "android-pinch-api-unsupported",
      `multi-touch pinch requires Android 10 (API ${MIN_PINCH_SDK}) or later; device reports API ${state.cachedSdk}.`,
    );
  }
  const displaySize = await device.screenSize();
  assertNotClosed(state);
  try {
    return computePinchGeometry({
      coords: req.coords,
      scale: req.scale,
      ...(req.steps !== undefined ? { steps: req.steps } : {}),
      ...(req.startOffset !== undefined ? { startOffset: req.startOffset } : {}),
      displaySize,
      ...(req.appBounds ? { appBounds: req.appBounds } : {}),
    });
  } catch (err) {
    throw wrapPinchError(err, "android-pinch-out-of-bounds");
  }
}

async function executeAndVerifyPinch(
  device: AndroidPinchDeviceSurface,
  io: AndroidDeviceIO,
  state: AndroidPinchSessionState,
  dex: VerifiedPinchDex,
  plan: PinchGeometryPlan,
  hooks: AndroidPinchRunHooks,
  abortOpts: { graceMs: number; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  const mask = hooks.maskText ?? ((text: string) => text);
  const argv = verifyAndExecPinchArgs({
    remoteDir: state.remoteDir,
    remoteDex: state.remoteDex,
    expectedSha256: dex.sha256,
    expectedBytes: dex.bytes,
    gestureArgs: plan.helperArgs,
    serial: device.serial,
  });

  const proc = io.spawnPinch ? io.spawnPinch(argv) : spawnAndroidPinchProcess("adb", argv);
  state.activeProcess = proc;
  state.activeRemotePid = null;
  state.abortReason = null;
  state.abortPromise = null;

  proc.onStdoutLine((line) => {
    if (state.activeRemotePid !== null) return;
    const pid = parsePinchPidLine(line);
    if (pid !== null) state.activeRemotePid = pid;
  });

  if (state.closed) {
    void triggerAbort(
      state,
      io,
      device.serial,
      { code: "android-pinch-session-closed", message: "session closed during pinch launch." },
      abortOpts,
    );
  }

  const hostTimeoutMs = Math.min(plan.durationMs + HOST_TIMEOUT_OVERHEAD_MS, HOST_TIMEOUT_MAX_MS);
  const timeoutHandle = setTimeout(() => {
    void triggerAbort(
      state,
      io,
      device.serial,
      {
        code: "android-pinch-timeout",
        message: `pinch helper exceeded ${hostTimeoutMs} ms host timeout.`,
      },
      abortOpts,
    );
  }, hostTimeoutMs);
  timeoutHandle.unref();

  const minPollMs = hooks.minPollDurationMs ?? DEFAULT_MIN_POLL_DURATION_MS;
  const stopPoller =
    hooks.checkForeground && plan.durationMs >= minPollMs
      ? startPinchForegroundPoller({
          intervalMs: hooks.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
          isAborted: () => Boolean(state.abortReason || state.closed),
          check: () => hooks.checkForeground!(),
          onBreach: (code, message) => {
            void triggerAbort(state, io, device.serial, { code, message }, abortOpts);
          },
        })
      : () => {};

  let exit;
  try {
    exit = await proc.exited;
  } finally {
    clearTimeout(timeoutHandle);
    stopPoller();
    const pendingAbort = state.abortPromise as Promise<void> | null;
    if (pendingAbort) await pendingAbort.catch(() => undefined);
    state.activeProcess = null;
    state.activeRemotePid = null;
  }

  const abortReason = state.abortReason as AbortReason | null;
  if (abortReason) {
    if (state.closed) await removeStagedDirBestEffort(state, io, device.serial);
    throw new NativeDeviceError(abortReason.code, mask(abortReason.message));
  }

  const parsed = parsePinchOutput(exit.stdout, exit.stderr);
  if (parsed.ok) return;

  if (parsed.code === "android-pinch-digest-mismatch") {
    await removeStagedDirBestEffort(state, io, device.serial);
  }
  const transportDropped =
    hooks.unconfirmedOnTransportFailure &&
    exit.code !== 0 &&
    parsed.code === "android-pinch-inject-failed" &&
    !exit.stdout.includes("ERR:");
  if (transportDropped) {
    throw unconfirmedInputError(new Error(exit.stderr || parsed.detail), device.serial);
  }
  throw new NativeDeviceError(parsed.code, mask(parsed.detail || parsed.token));
}

/**
 * Execute one two-finger pinch on `device` through the confined helper DEX
 * (RFC 0018 D2, D4-D11).
 */
export async function runAndroidPinch(
  device: AndroidPinchDeviceSurface,
  io: AndroidDeviceIO,
  req: AndroidPinchRequest,
  hooks: AndroidPinchRunHooks = {},
): Promise<AndroidPinchReport> {
  // Resolve helper BEFORE acquiring single-flight lock or touching adb so
  // unconfigured default sessions fail immediately with `native-pinch-needs-multitouch-driver`.
  const dex = resolveDexOrThrow(req.env ?? process.env);

  const state = stateFor(device);
  state.lastIo = io;
  assertNotClosed(state);
  const release = acquireHelperLock(
    state,
    "android-pinch-in-progress",
    "another gesture_pinch is already running on this android-app session; wait for it to finish.",
  );

  const abortOpts = {
    graceMs: hooks.remoteTermGraceMs ?? DEFAULT_REMOTE_TERM_GRACE_MS,
    sleep: hooks.sleep ?? defaultSleep,
  };
  let dispatched = false;

  try {
    const plan = await resolveValidatedPlan(device, state, req);
    if (hooks.beforeStage) await hooks.beforeStage();
    assertNotClosed(state);
    await ensureDexStaged(state, io, device.serial, dex);
    assertNotClosed(state);
    if (hooks.beforeDispatch) await hooks.beforeDispatch(plan);
    assertNotClosed(state);
    dispatched = true;
    await executeAndVerifyPinch(device, io, state, dex, plan, hooks, abortOpts);
    return {
      ok: true,
      coords: plan.center,
      scale: req.scale,
      steps: plan.steps,
      startOffset: plan.startOffset,
      endOffset: plan.endOffset,
    };
  } catch (err) {
    if (
      dispatched &&
      hooks.unconfirmedOnTransportFailure &&
      err instanceof NativeDeviceError &&
      err.code === "adb-failed"
    ) {
      throw unconfirmedInputError(err, device.serial);
    }
    throw err;
  } finally {
    release();
  }
}
