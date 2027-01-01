// Per-session state for the Android helper DEX (RFC 0018 D4 to D11, RFC 0019 D5).
//
// Owns the module-level `WeakMap` session state (no mutable fields on
// `NativeSessionHandle`) shared by every helper entry point in the one DEX:
// the single-flight lock, confined staging under
// `/data/local/tmp/browx-pinch-<16hex>/pinch.dex`, close-during-start races,
// PID-verified `SIGTERM` (250 ms) -> `SIGKILL` remote teardown, and the guarded
// `rm -rf` cleanup on close. The pinch runner and the secret text runner both
// build on it, so a pinch and a secret fill never run two helpers at once.

import { randomBytes } from "node:crypto";
import {
  chmodPinchDexArgs,
  mkdirPinchDirArgs,
  parsePinchPidLine,
  pinchPathsForToken,
  pushPinchDexArgs,
  removePinchDirArgs,
} from "./adb-pinch-commands.js";
import type { AndroidDeviceIO } from "./device.js";
import { NativeDeviceError } from "./device-error.js";
import type { VerifiedPinchDex } from "./pinch-helper-pins.js";
import { stopRemotePinchPid, type AndroidPinchProcess } from "./pinch-process.js";

export const DEFAULT_REMOTE_TERM_GRACE_MS = 250;
const PUSH_TIMEOUT_MS = 30_000;

export interface AbortReason {
  readonly code: string;
  readonly message: string;
}

export interface AndroidPinchSessionState {
  readonly token: string;
  readonly remoteDir: string;
  readonly remoteDex: string;
  staged: boolean;
  stagedSha256: string | null;
  stagedBytes: number;
  cleanupPending: boolean;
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

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });

export function stateFor(device: object): AndroidPinchSessionState {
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
      cleanupPending: false,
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

export async function removeStagedDirBestEffort(
  state: AndroidPinchSessionState,
  io: AndroidDeviceIO,
  serial: string,
): Promise<void> {
  if (!state.staged && !state.cleanupPending) return;
  try {
    await io.text(removePinchDirArgs(state.remoteDir, serial));
    state.staged = false;
    state.stagedSha256 = null;
    state.stagedBytes = 0;
    state.cleanupPending = false;
  } catch {
    state.cleanupPending = true;
  }
}

export function triggerAbort(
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

export function assertNotClosed(
  state: AndroidPinchSessionState,
  operation = "gesture_pinch",
): void {
  if (state.closed) {
    throw new NativeDeviceError(
      "android-pinch-session-closed",
      `session closed while preparing or running android-app ${operation}.`,
    );
  }
}

export async function ensureDexStaged(
  state: AndroidPinchSessionState,
  io: AndroidDeviceIO,
  serial: string,
  dex: VerifiedPinchDex,
  operation = "gesture_pinch",
): Promise<void> {
  if (
    state.staged &&
    !state.cleanupPending &&
    state.stagedSha256 === dex.sha256 &&
    state.stagedBytes === dex.bytes
  ) {
    return;
  }
  if (state.staged || state.cleanupPending) {
    await removeStagedDirBestEffort(state, io, serial);
  }
  assertNotClosed(state, operation);
  await io.text(mkdirPinchDirArgs(state.remoteDir, serial));
  // Register staged ONLY after plain mkdir succeeds (RFC 0018 D10).
  state.staged = true;
  try {
    assertNotClosed(state, operation);
    await io.text(pushPinchDexArgs(dex.path, state.remoteDex, serial), PUSH_TIMEOUT_MS);
    assertNotClosed(state, operation);
    await io.text(chmodPinchDexArgs(state.remoteDex, serial));
    assertNotClosed(state, operation);
    state.stagedSha256 = dex.sha256;
    state.stagedBytes = dex.bytes;
    state.cleanupPending = false;
  } catch (err) {
    await removeStagedDirBestEffort(state, io, serial);
    throw err;
  }
}

/** Take the session's single-flight helper lock, shared by pinch and secret
 *  typing so two helper processes never inject at once. Returns an idempotent
 *  release; throws `busyCode` when the lock is held. */
export function acquireHelperLock(
  state: AndroidPinchSessionState,
  busyCode: string,
  busyMessage: string,
): () => void {
  if (state.inFlight) throw new NativeDeviceError(busyCode, busyMessage);
  let markDone!: () => void;
  state.inFlight = true;
  state.inFlightDone = new Promise<void>((resolve) => {
    markDone = resolve;
  });
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    state.inFlight = false;
    state.inFlightDone = null;
    markDone();
  };
}

/** A held, staged helper for one non-pinch call on the session (RFC 0019 D5).
 *  The pinch and secret text entry points share one staged DEX, one
 *  single-flight lock, and one close-time teardown. */
export interface StagedHelperLease {
  readonly remoteDir: string;
  readonly remoteDex: string;
  /** True once `close_session` ran on this session. */
  isClosed(): boolean;
  /** Register the running child so close-time teardown stops it, PID-verified. */
  track(proc: AndroidPinchProcess): void;
  /** Forget the finished child. */
  untrack(): void;
  /** Remove the staged DEX after a failed on-device verification. */
  discard(): Promise<void>;
  /** Stop the tracked child the way a pinch abort does: local `SIGTERM` then
   *  `SIGKILL`, and a PID-verified remote stop once the PID line arrived. */
  abort(code: string, message: string): Promise<void>;
  /** Release the single-flight lock. Idempotent. */
  release(): void;
}

/**
 * Take the session's helper lock and stage `dex` once, for a caller that runs
 * its own helper children. Throws `busyCode` when a pinch or another helper
 * call holds the lock, and `android-pinch-session-closed` after close.
 */
export async function leaseStagedHelper(
  device: { readonly serial: string },
  io: AndroidDeviceIO,
  dex: VerifiedPinchDex,
  busyCode: string,
  operation = "secret_type",
): Promise<StagedHelperLease> {
  const state = stateFor(device);
  state.lastIo = io;
  assertNotClosed(state, operation);
  const release = acquireHelperLock(
    state,
    busyCode,
    "another helper call is already running on this android-app session; wait for it to finish.",
  );
  try {
    await ensureDexStaged(state, io, device.serial, dex, operation);
    assertNotClosed(state, operation);
  } catch (err) {
    release();
    throw err;
  }
  return {
    remoteDir: state.remoteDir,
    remoteDex: state.remoteDex,
    isClosed: () => state.closed,
    track: (proc) => {
      state.activeProcess = proc;
      state.activeRemotePid = null;
      let latePid: number | null = null;
      const getLatePid = (): number | null => latePid;
      proc.onStdoutLine((line) => {
        const parsed = parsePinchPidLine(line);
        if (parsed === null) return;
        if (latePid === null) latePid = parsed;
        if (state.activeRemotePid === null) state.activeRemotePid = parsed;
      });
      if (state.closed) {
        if (state.abortPromise) {
          const priorAbort = state.abortPromise;
          const stopLate = (async (): Promise<void> => {
            const pidAtStart = getLatePid();
            if (pidAtStart !== null) {
              await Promise.all([
                proc.stop().catch(() => undefined),
                stopRemotePinchPid(
                  (args) => io.text(args),
                  device.serial,
                  pidAtStart,
                  DEFAULT_REMOTE_TERM_GRACE_MS,
                  defaultSleep,
                ).catch(() => undefined),
              ]);
              return;
            }
            await proc.stop().catch(() => undefined);
            const pidAfter = getLatePid();
            if (pidAfter !== null) {
              await stopRemotePinchPid(
                (args) => io.text(args),
                device.serial,
                pidAfter,
                DEFAULT_REMOTE_TERM_GRACE_MS,
                defaultSleep,
              ).catch(() => undefined);
            }
          })();
          state.abortPromise = Promise.all([priorAbort.catch(() => undefined), stopLate]).then(
            () => undefined,
          );
          return;
        }
        void triggerAbort(
          state,
          io,
          device.serial,
          {
            code: "android-pinch-session-closed",
            message: `session closed while starting ${operation}.`,
          },
          { graceMs: DEFAULT_REMOTE_TERM_GRACE_MS, sleep: defaultSleep },
        ).catch(() => undefined);
        return;
      }
      state.abortReason = null;
      state.abortPromise = null;
    },
    untrack: () => {
      state.activeProcess = null;
      state.activeRemotePid = null;
    },
    discard: () => removeStagedDirBestEffort(state, io, device.serial),
    abort: (code, message) => {
      if (!state.activeProcess) return Promise.resolve();
      return triggerAbort(
        state,
        io,
        device.serial,
        { code, message },
        { graceMs: DEFAULT_REMOTE_TERM_GRACE_MS, sleep: defaultSleep },
      );
    },
    release,
  };
}

/**
 * Close-time cleanup for one `AndroidDevice` session (RFC 0018 D10).
 * Stops any in-flight helper (child + PID-verified remote `SIGTERM` -> `SIGKILL`),
 * waits for close-during-start staging to settle, and removes `/data/local/tmp/browx-pinch-<16hex>`.
 * Never throws.
 */
export async function disposeAndroidPinchSession(
  device: { readonly serial: string },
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

  if (state.abortPromise) {
    await state.abortPromise.catch(() => undefined);
  }

  if ((state.staged || state.cleanupPending) && io) {
    await removeStagedDirBestEffort(state, io, device.serial).catch(() => undefined);
  }
}
