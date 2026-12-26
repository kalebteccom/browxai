// Bounded child-process runner for native video recorders (`adb shell screenrecord`
// on Android and `xcrun simctl io ... recordVideo` on iOS Simulator).
//
// Never invokes a shell (fixed argv handed to `spawn`). `stop()` is idempotent,
// sends SIGINT first so MP4 containers flush their moov atom cleanly, then
// escalates to SIGTERM and SIGKILL on unref'd timers so no orphaned recorder
// outlives `stop_video` or `close_session`.

import { spawn, type ChildProcess } from "node:child_process";
import { hostToolCommand } from "../util/host-tool.js";
import type { NativeVideoExit, NativeVideoProcess } from "./native-types.js";

/** Maximum stderr bytes retained for failure diagnostics. */
const MAX_STDERR_CHARS = 1024;
/** Grace period after SIGINT for MP4 container finalization before SIGTERM. */
const DEFAULT_SIGINT_GRACE_MS = 3_000;
/** Grace period after SIGTERM before SIGKILL. */
const DEFAULT_SIGTERM_GRACE_MS = 500;

export interface NativeVideoProcessOptions {
  sigintGraceMs?: number;
  sigtermGraceMs?: number;
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
}

/** Maximum stdout prefix buffered while waiting for the on-device PID line. */
const MAX_REMOTE_PID_BUFFER = 64;

interface ParsedAndroidScreenrecord {
  readonly prefix: readonly string[];
  readonly remoteCmd: readonly string[];
}

function parseAndroidScreenrecord(
  command: string,
  args: readonly string[],
): ParsedAndroidScreenrecord | undefined {
  const base = command.replace(/^.*[/\\]/, "").toLowerCase();
  if (base !== "adb" && base !== "adb.exe") return undefined;
  const shellIdx = args.indexOf("shell");
  if (shellIdx < 0) return undefined;
  const remoteCmd = args.slice(shellIdx + 1);
  if (remoteCmd[0] !== "screenrecord") return undefined;
  return { prefix: args.slice(0, shellIdx), remoteCmd };
}

/**
 * Wrap `adb [-s serial] shell screenrecord ...` so the on-device shell echoes
 * the specific `screenrecord` PID (`screenrecord ... & echo $!; wait $!`).
 * Used on Windows where `child.kill("SIGINT")` cannot deliver SIGINT to the
 * on-device recorder, avoiding broad `pkill -INT screenrecord`.
 */
export function wrapAndroidScreenrecordLaunchArgs(
  command: string,
  args: readonly string[],
): string[] | undefined {
  const parsed = parseAndroidScreenrecord(command, args);
  if (!parsed) return undefined;
  const remoteLine = parsed.remoteCmd.join(" ");
  return [...parsed.prefix, "shell", `${remoteLine} & echo $!; wait $!`];
}

/** Build `adb [-s serial] shell kill -INT <pid>` argv for a captured on-device
 *  `screenrecord` PID, or undefined when not an Android `screenrecord` command
 *  or `remotePid` is invalid. */
export function androidScreenrecordStopArgs(
  command: string,
  args: readonly string[],
  remotePid: number,
): string[] | undefined {
  if (!Number.isInteger(remotePid) || remotePid <= 0) return undefined;
  const parsed = parseAndroidScreenrecord(command, args);
  if (!parsed) return undefined;
  return [...parsed.prefix, "shell", "kill", "-INT", String(remotePid)];
}

export function spawnNativeVideoProcess(
  command: string,
  args: readonly string[],
  opts: NativeVideoProcessOptions = {},
): NativeVideoProcess {
  const sigintGraceMs = opts.sigintGraceMs ?? DEFAULT_SIGINT_GRACE_MS;
  const sigtermGraceMs = opts.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
  const platform = opts.platform ?? process.platform;
  const spawnFn = opts.spawn ?? spawn;
  const executable = hostToolCommand(command, { platform });

  const wrappedArgs =
    platform === "win32" ? wrapAndroidScreenrecordLaunchArgs(command, args) : undefined;
  const captureRemotePid = wrappedArgs !== undefined;
  const spawnArgs = wrappedArgs ?? [...args];

  const child: ChildProcess = spawnFn(executable, spawnArgs, {
    stdio: ["ignore", captureRemotePid ? "pipe" : "ignore", "pipe"],
    ...(platform === "win32" ? { windowsHide: true } : {}),
  });

  let stderrText = "";
  let exited = false;
  let stopPromise: Promise<NativeVideoExit> | null = null;
  let termTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let remotePid: number | undefined;
  let remotePidBuf = "";
  let remotePidDone = false;
  let stopRequested = false;
  let remoteStopSent = false;

  const clearTimers = (): void => {
    if (termTimer) {
      clearTimeout(termTimer);
      termTimer = null;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const sendRemoteStop = (pid: number): void => {
    if (remoteStopSent || exited) return;
    const remoteStop = androidScreenrecordStopArgs(command, args, pid);
    if (!remoteStop) return;
    remoteStopSent = true;
    // On Windows, `child.kill("SIGINT")` terminates local `adb.exe` via
    // TerminateProcess without delivering SIGINT to on-device screenrecord.
    // Signal ONLY this recording's captured PID so other sessions stay untouched.
    try {
      const killer = spawnFn(executable, remoteStop, {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => undefined);
      killer.unref();
    } catch {
      /* best effort */
    }
  };

  if (captureRemotePid) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (remotePidDone) return;
      remotePidBuf += chunk.slice(0, MAX_REMOTE_PID_BUFFER - remotePidBuf.length);
      const nl = remotePidBuf.indexOf("\n");
      if (nl < 0 && remotePidBuf.length < MAX_REMOTE_PID_BUFFER) return;
      remotePidDone = true;
      const firstLine = (nl >= 0 ? remotePidBuf.slice(0, nl) : remotePidBuf).trim();
      if (/^[1-9]\d{0,9}$/.test(firstLine)) {
        const parsedPid = Number(firstLine);
        if (Number.isSafeInteger(parsedPid) && parsedPid > 0) {
          remotePid = parsedPid;
          if (stopRequested) sendRemoteStop(parsedPid);
        }
      }
    });
  }

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderrText.length < MAX_STDERR_CHARS) {
      stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
    }
  });

  const exitedPromise = new Promise<NativeVideoExit>((resolve) => {
    const finish = (code: number | null, signal: string | null, errMsg?: string): void => {
      if (exited) return;
      exited = true;
      clearTimers();
      const stderr = errMsg
        ? stderrText
          ? `${stderrText.trim()}; ${errMsg}`
          : errMsg
        : stderrText.trim();
      resolve({ code, signal, stderr });
    };

    child.on("error", (err: Error) => {
      finish(-1, null, err.message);
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish(code, signal);
    });
  });

  const tryKill = (signal: NodeJS.Signals): void => {
    if (exited) return;
    try {
      child.kill(signal);
    } catch {
      /* process already exited */
    }
  };

  return {
    get done(): boolean {
      return exited;
    },
    exited: exitedPromise,
    stop(): Promise<NativeVideoExit> {
      if (stopPromise) return stopPromise;
      if (exited) {
        stopPromise = exitedPromise;
        return stopPromise;
      }
      stopRequested = true;
      if (captureRemotePid) {
        if (remotePid !== undefined) sendRemoteStop(remotePid);
      } else {
        tryKill("SIGINT");
      }
      termTimer = setTimeout(() => {
        termTimer = null;
        if (exited) return;
        tryKill("SIGTERM");
        killTimer = setTimeout(() => {
          killTimer = null;
          if (exited) return;
          tryKill("SIGKILL");
        }, sigtermGraceMs);
        killTimer.unref();
      }, sigintGraceMs);
      termTimer.unref();
      stopPromise = exitedPromise;
      return stopPromise;
    },
  };
}
