// Bounded streaming child-process runner for one-shot Android pinch helper
// invocations (`adb shell sh -c '... exec env CLASSPATH=... app_process ...'`).
//
// Never invokes a host shell (fixed argv handed to `spawn`). Streams stdout
// lines immediately so the caller captures `PID:<n>` while `app_process` is
// still running, and exposes an idempotent `stop()` sending `SIGTERM` first
// with a 500 ms unref'd escalation to `SIGKILL` (RFC 0018 D10).

import { spawn, type ChildProcess } from "node:child_process";
import { hostToolCommand } from "../../../util/host-tool.js";
import { killRemotePinchArgs } from "./adb-pinch-commands.js";

const MAX_STDOUT_CHARS = 16_384;
const MAX_STDERR_CHARS = 2_048;
const DEFAULT_SIGTERM_GRACE_MS = 500;

export interface AndroidPinchExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface AndroidPinchProcess {
  readonly done: boolean;
  readonly exited: Promise<AndroidPinchExit>;
  onStdoutLine(listener: (line: string) => void): void;
  stop(): Promise<AndroidPinchExit>;
}

export interface AndroidPinchProcessOptions {
  readonly sigtermGraceMs?: number;
  /** Bytes written to the child's stdin, which is then closed (RFC 0019 D5).
   *  Absent means stdin is ignored, as for the pinch helper. The buffer is
   *  zeroed once the write completes or fails. */
  readonly stdin?: Buffer;
}

export function spawnAndroidPinchProcess(
  command: string,
  args: readonly string[],
  opts: AndroidPinchProcessOptions = {},
): AndroidPinchProcess {
  const sigtermGraceMs = opts.sigtermGraceMs ?? DEFAULT_SIGTERM_GRACE_MS;
  const stdinPayload = opts.stdin;
  const child: ChildProcess = spawn(hostToolCommand(command), [...args], {
    stdio: [stdinPayload ? "pipe" : "ignore", "pipe", "pipe"],
  });
  if (stdinPayload) {
    // An early child exit closes the pipe; that error is reported through the
    // exit status, never with the payload attached.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdinPayload, () => stdinPayload.fill(0));
  }

  let stdoutText = "";
  let stderrText = "";
  let pendingLine = "";
  const seenLines: string[] = [];
  const lineListeners: Array<(line: string) => void> = [];
  let exited = false;
  let stopPromise: Promise<AndroidPinchExit> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const emitLine = (raw: string): void => {
    const line = raw.replace(/\r$/, "");
    seenLines.push(line);
    for (const listener of lineListeners) {
      listener(line);
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdoutText.length < MAX_STDOUT_CHARS) {
      stdoutText += chunk.slice(0, MAX_STDOUT_CHARS - stdoutText.length);
    }
    const combined = pendingLine + chunk;
    const parts = combined.split("\n");
    pendingLine = parts.pop() ?? "";
    for (const part of parts) {
      emitLine(part);
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderrText.length < MAX_STDERR_CHARS) {
      stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
    }
  });

  const clearTimer = (): void => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  const exitedPromise = new Promise<AndroidPinchExit>((resolve) => {
    const finish = (code: number | null, signal: string | null, errMsg?: string): void => {
      if (exited) return;
      exited = true;
      clearTimer();
      stdinPayload?.fill(0);
      if (pendingLine.length > 0) {
        emitLine(pendingLine);
        pendingLine = "";
      }
      const stderr = errMsg
        ? stderrText
          ? `${stderrText.trim()}; ${errMsg}`
          : errMsg
        : stderrText.trim();
      resolve({
        code,
        signal,
        stdout: stdoutText,
        stderr,
      });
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
      /* child already exited */
    }
  };

  return {
    get done(): boolean {
      return exited;
    },
    exited: exitedPromise,
    onStdoutLine(listener: (line: string) => void): void {
      lineListeners.push(listener);
      for (const line of seenLines) {
        listener(line);
      }
    },
    stop(): Promise<AndroidPinchExit> {
      if (stopPromise) return stopPromise;
      if (exited) {
        stopPromise = exitedPromise;
        return stopPromise;
      }
      tryKill("SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;
        tryKill("SIGKILL");
      }, sigtermGraceMs);
      killTimer.unref();
      stopPromise = exitedPromise;
      return stopPromise;
    },
  };
}

/** Send `/proc/$pid/cmdline`-verified `SIGTERM`, wait `graceMs`, then `SIGKILL`. */
export async function stopRemotePinchPid(
  runText: (args: readonly string[]) => Promise<string>,
  serial: string,
  pid: number,
  graceMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  await runText(killRemotePinchArgs(pid, "TERM", serial)).catch(() => undefined);
  if (graceMs > 0) await sleep(graceMs);
  await runText(killRemotePinchArgs(pid, "KILL", serial)).catch(() => undefined);
}

export type PinchForegroundVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: string; readonly reason: string };

/** Sequential mid-gesture G3 foreground poller (default 100 ms). */
export function startPinchForegroundPoller(opts: {
  readonly intervalMs: number;
  readonly isAborted: () => boolean;
  readonly check: () => Promise<PinchForegroundVerdict>;
  readonly onBreach: (code: string, message: string) => void;
}): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (): void => {
    if (stopped || opts.isAborted()) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped || opts.isAborted()) return;
      void opts
        .check()
        .then((verdict) => {
          if (stopped) return;
          if (!verdict.allowed) {
            opts.onBreach(verdict.code, verdict.reason);
            return;
          }
          schedule();
        })
        .catch(() => {
          if (stopped) return;
          opts.onBreach(
            "android-device-foreground-not-allowed",
            "could not verify foreground app during pinch; aborted fail-closed.",
          );
        });
    }, opts.intervalMs);
    timer.unref();
  };

  schedule();
  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
