// Bounded child-process stdout line streamer shared by native device log tails
// (`adb logcat` on Android, `xcrun simctl spawn ... log stream` on iOS Simulator).
//
// Never invokes a shell (fixed argv array handed to `spawn`). Early lines,
// errors, and close events are buffered until listeners attach, so async
// hand-offs between `spawn()` and `onLine(...)` cannot drop initial bursts.
// `stop()` is idempotent, sends SIGTERM, and escalates to SIGKILL after a short
// unref'd grace period so no orphaned child outlives session close.

import { spawn, type ChildProcess } from "node:child_process";
import { hostToolCommand } from "../util/host-tool.js";
import type { NativeLogStream } from "./native-types.js";

/** Maximum characters buffered for a single unterminated line before flushing. */
export const MAX_PARTIAL_LINE_CHARS = 64 * 1024;
/** Maximum buffered early lines before `onLine` attaches (bounded ring). */
const MAX_EARLY_LINES = 500;
/** Maximum stderr characters retained for startup failure diagnostics. */
const MAX_STDERR_CHARS = 1024;
/** Grace period before escalating SIGTERM to SIGKILL on stop(). */
const SIGKILL_GRACE_MS = 500;

export function spawnNativeLogProcess(
  command: string,
  args: readonly string[],
  scopeKey: string,
): NativeLogStream {
  const child: ChildProcess = spawn(hostToolCommand(command), [...args], {
    stdio: ["ignore", "pipe", "pipe"],
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
  });

  let lineListener: ((line: string) => void) | null = null;
  let errorListener: ((err: Error) => void) | null = null;
  let closeListener: (() => void) | null = null;

  const earlyLines: string[] = [];
  let earlyError: Error | null = null;
  let closed = false;
  let stopped = false;
  let partial = "";
  let droppingUntilNewline = false;
  let stderrText = "";
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const emitLine = (line: string): void => {
    if (stopped) return;
    if (lineListener) {
      lineListener(line);
      return;
    }
    earlyLines.push(line);
    if (earlyLines.length > MAX_EARLY_LINES) earlyLines.shift();
  };

  const emitError = (err: Error): void => {
    if (stopped) return;
    if (errorListener) {
      errorListener(err);
      return;
    }
    earlyError ??= err;
  };

  const emitClose = (): void => {
    if (closed) return;
    closed = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (!stopped && closeListener) closeListener();
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stopped) return;
    let remaining = chunk;
    if (droppingUntilNewline) {
      const nl = remaining.indexOf("\n");
      if (nl === -1) return;
      droppingUntilNewline = false;
      remaining = remaining.slice(nl + 1);
    }
    let combined = partial + remaining;
    let trailingCr = "";
    if (combined.endsWith("\r")) {
      trailingCr = "\r";
      combined = combined.slice(0, -1);
    }
    const parts = combined.split(/\r?\n/);
    partial = (parts.pop() ?? "") + trailingCr;
    for (const part of parts) {
      emitLine(part);
    }
    const effectiveLen = partial.endsWith("\r") ? partial.length - 1 : partial.length;
    if (effectiveLen > MAX_PARTIAL_LINE_CHARS) {
      emitLine(partial.slice(0, MAX_PARTIAL_LINE_CHARS));
      partial = "";
      droppingUntilNewline = true;
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderrText.length < MAX_STDERR_CHARS) {
      stderrText += chunk.slice(0, MAX_STDERR_CHARS - stderrText.length);
    }
  });

  child.on("error", (err: Error) => {
    emitError(err);
    emitClose();
  });

  child.on("close", (code: number | null) => {
    if (!stopped && partial.length > 0) {
      const flushed = partial.endsWith("\r") ? partial.slice(0, -1) : partial;
      partial = "";
      if (flushed.length > 0) emitLine(flushed);
    }
    if (!stopped && code !== null && code !== 0 && stderrText.trim()) {
      emitError(new Error(`${command} exited with code ${code}: ${stderrText.trim()}`));
    }
    emitClose();
  });

  return {
    scopeKey,
    onLine(listener: (rawLine: string) => void): void {
      lineListener = listener;
      if (stopped) return;
      while (earlyLines.length > 0) {
        // cap: earlyLines is bounded to MAX_EARLY_LINES (500) entries.
        listener(earlyLines.shift()!);
      }
    },
    onError(listener: (err: Error) => void): void {
      errorListener = listener;
      if (!stopped && earlyError) {
        const err = earlyError;
        earlyError = null;
        listener(err);
      }
    },
    onClose(listener: () => void): void {
      closeListener = listener;
      if (!stopped && closed) listener();
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      lineListener = null;
      errorListener = null;
      closeListener = null;
      earlyLines.length = 0;
      partial = "";
      if (closed) return;
      try {
        child.kill("SIGTERM");
      } catch {
        /* process already exited */
      }
      killTimer = setTimeout(() => {
        killTimer = null;
        if (closed) return;
        try {
          child.kill("SIGKILL");
        } catch {
          /* process already exited */
        }
      }, SIGKILL_GRACE_MS);
      killTimer.unref();
    },
  };
}
