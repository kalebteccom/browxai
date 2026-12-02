// Per-session Android multi-touch pinch helper orchestration (RFC 0018 D4-D11).
//
// Owns module-level `WeakMap` session state (no mutable fields on
// `NativeSessionHandle`), single-flight enforcement, close-during-start races,
// confined staging under `/data/local/tmp/browx-pinch-<16hex>/pinch.dex`,
// single-invocation positional `sh -c` verify+exec, host deadline, optional
// physical-device G3 mid-gesture foreground polling, PID-verified
// `SIGTERM` (250 ms) -> `SIGKILL` remote teardown, and guarded `rm -rf` cleanup.

import { randomBytes } from "node:crypto";
import { firstAdbErrorLine } from "./adb-commands.js";
import {
  chmodPinchDexArgs,
  mkdirPinchDirArgs,
  parsePinchOutput,
  parsePinchPidLine,
  pinchPathsForToken,
  pushPinchDexArgs,
  removePinchDirArgs,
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
  stopRemotePinchPid,
  type AndroidPinchProcess,
  type PinchForegroundVerdict,
} from "./pinch-process.js";

const MIN_PINCH_SDK = 29;
const HOST_TIMEOUT_OVERHEAD_MS = 3_000;
const HOST_TIMEOUT_MAX_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_MIN_POLL_DURATION_MS = 150;
const DEFAULT_REMOTE_TERM_GRACE_MS = 250;
const PUSH_TIMEOUT_MS = 30_000;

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

interface AbortReason {
  readonly code: string;
  readonly message: string;
}

interface AndroidPinchSessionState {
  readonly token: string;
  readonly remoteDir: string;
  readonly remoteDex: string;
  staged: boolean;
  stagedSha256: string | null;
  stagedBytes: number;
  inFlight: boolean;
  closed: boolean;
  cachedSdk: number | null;
  activeProcess: AndroidPinchProcess | null;
  activeRemotePid: number | null;
  abortReason: AbortReason | null;
  abortPromise: Promise<void> | null;
  inFlightDone: Promise<void> | null;
  lastIo: AndroidDeviceIO | null;
}

const sessionStates = new WeakMap<object, AndroidPinchSessionState>();

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });

function stateFor(device: object): AndroidPinchSessionState {
  let state = sessionStates.get(device);
  if (!state) {
    const token = randomBytes(8).toString("hex");
    const { remoteDir, remoteDex } = pinchPathsForToken(token);
    state = {
      token,
      remoteDir,
      remoteDex,
      staged: false,
      stagedSha256: null,
      stagedBytes: 0,
      inFlight: false,
      closed: false,
      cachedSdk: null,
      activeProcess: null,
      activeRemotePid: null,
      abortReason: null,
      abortPromise: null,
      inFlightDone: null,
      lastIo: null,
    };
    sessionStates.set(device, state);
  }
  return state;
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

async function removeStagedDirBestEffort(
  state: AndroidPinchSessionState,
  io: AndroidDeviceIO,
  serial: string,
): Promise<void> {
  if (!state.staged) return;
  state.staged = false;
  state.stagedSha256 = null;
  state.stagedBytes = 0;
  await io.text(removePinchDirArgs(state.remoteDir, serial)).catch(() => undefined);
}

function triggerAbort(
  state: AndroidPinchSessionState,
  io: AndroidDeviceIO,
  serial: string,
  reason: AbortReason,
  opts: { graceMs: number; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  if (!state.abortReason) state.abortReason = reason;
  if (state.abortPromise) return state.abortPromise;
  const proc = state.activeProcess;
  state.abortPromise = (async () => {
    const pidAtStart = state.activeRemotePid;
    if (pidAtStart !== null) {
      // Send PID-verified remote SIGTERM -> SIGKILL in parallel with stopping the
      // local adb client so a slow local client exit never delays stopping app_process.
      await Promise.all([
        proc?.stop().catch(() => undefined),
        stopRemotePinchPid((args) => io.text(args), serial, pidAtStart, opts.graceMs, opts.sleep),
      ]);
      return;
    }
    await proc?.stop().catch(() => undefined);
    const latePid = state.activeRemotePid;
    if (latePid !== null) {
      await stopRemotePinchPid((args) => io.text(args), serial, latePid, opts.graceMs, opts.sleep);
    }
  })();
  return state.abortPromise;
}

function assertNotClosed(state: AndroidPinchSessionState): void {
  if (state.closed) {
    throw new NativeDeviceError(
      "android-pinch-session-closed",
      "session closed while preparing or running android-app gesture_pinch.",
    );
  }
}

async function ensureDexStaged(
  state: AndroidPinchSessionState,
  io: AndroidDeviceIO,
  serial: string,
  dex: VerifiedPinchDex,
): Promise<void> {
  if (state.staged && state.stagedSha256 === dex.sha256 && state.stagedBytes === dex.bytes) {
    return;
  }
  if (state.staged) {
    await removeStagedDirBestEffort(state, io, serial);
  }
  assertNotClosed(state);
  await io.text(mkdirPinchDirArgs(state.remoteDir, serial));
  // Register staged ONLY after plain mkdir succeeds (RFC 0018 D10).
  state.staged = true;
  try {
    assertNotClosed(state);
    await io.text(pushPinchDexArgs(dex.path, state.remoteDex, serial), PUSH_TIMEOUT_MS);
    assertNotClosed(state);
    await io.text(chmodPinchDexArgs(state.remoteDex, serial));
    assertNotClosed(state);
    state.stagedSha256 = dex.sha256;
    state.stagedBytes = dex.bytes;
  } catch (err) {
    await removeStagedDirBestEffort(state, io, serial);
    throw err;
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
  if (state.inFlight) {
    throw new NativeDeviceError(
      "android-pinch-in-progress",
      "another gesture_pinch is already running on this android-app session; wait for it to finish.",
    );
  }

  let markDone!: () => void;
  state.inFlight = true;
  state.inFlightDone = new Promise<void>((resolve) => {
    markDone = resolve;
  });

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
    state.inFlight = false;
    state.inFlightDone = null;
    markDone();
  }
}

/**
 * Close-time cleanup for one `AndroidDevice` session (RFC 0018 D10).
 * Stops any in-flight helper (child + PID-verified remote `SIGTERM` -> `SIGKILL`),
 * waits for close-during-start staging to settle, and removes `/data/local/tmp/browx-pinch-<16hex>`.
 * Never throws.
 */
export async function disposeAndroidPinchSession(
  device: Pick<AndroidPinchDeviceSurface, "serial">,
  ioOverride?: AndroidDeviceIO,
  opts: {
    readonly remoteTermGraceMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const state = sessionStates.get(device);
  if (!state) return;
  state.closed = true;
  const io = ioOverride ?? state.lastIo;
  const graceMs = opts.remoteTermGraceMs ?? DEFAULT_REMOTE_TERM_GRACE_MS;
  const sleep = opts.sleep ?? defaultSleep;

  if (state.activeProcess && io) {
    await triggerAbort(
      state,
      io,
      device.serial,
      { code: "android-pinch-session-closed", message: "session closed during pinch." },
      { graceMs, sleep },
    ).catch(() => undefined);
  }

  if (state.inFlightDone) {
    await state.inFlightDone.catch(() => undefined);
  }

  if (state.staged && io) {
    await removeStagedDirBestEffort(state, io, device.serial).catch(() => undefined);
  }
}
