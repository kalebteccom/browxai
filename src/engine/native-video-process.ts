// Bounded child-process runner for native video recorders (`adb shell screenrecord`
// on Android and `xcrun simctl io ... recordVideo` on iOS Simulator).
//
// Never invokes a shell (fixed argv handed to `spawn`). `stop()` is idempotent,
// sends SIGINT first so MP4 containers flush their moov atom cleanly, then
// escalates to SIGTERM and SIGKILL on unref'd timers so no orphaned recorder
// outlives `stop_video` or `close_session`.

import { spawn, type ChildProcess } from "node:child_process";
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
}

export function spawnNativeVideoProcess(
  command: string,
  args: readonly string[],
  opts: NativeVideoProcessOptions = {},
): NativeVideoProcess {
  const sigintGraceMs = opts.sigintGraceMs ?? DEFAULT_SIGINT_GRACE_MS;
  const sigtermGraceMs = opts.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;

  const child: ChildProcess = spawn(command, [...args], {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderrText = "";
  let exited = false;
  let stopPromise: Promise<NativeVideoExit> | null = null;
  let termTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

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
      tryKill("SIGINT");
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
