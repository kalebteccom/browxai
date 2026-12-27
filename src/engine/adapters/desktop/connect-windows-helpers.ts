// Pipe-naming, environment-allowlist, and verified transport helpers for the
// Windows desktop helper connector (RFC 0016 section 6.4, D19, D20).

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import type { Duplex } from "node:stream";
import {
  formatHardenedWindowsPipeName,
  WINDOWS_PIPE_PREFIX as SHARED_WINDOWS_PIPE_PREFIX,
} from "../../../util/windows-pipe.js";
import {
  connectVerifiedWindowsPipe,
  type WindowsPipeHelperPin,
} from "../../../util/windows-pipe-client.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import type { DesktopTransport } from "./desktop-protocol.js";

/** Prefix required on every Windows local named pipe path. */
export const WINDOWS_PIPE_PREFIX = SHARED_WINDOWS_PIPE_PREFIX;

/** Env var overriding the Windows helper pipe path (tests and manual verification). */
export const WINDOWS_HELPER_PIPE_ENV = "BROWX_DESKTOP_HELPER_PIPE";

/** Strict environment allowlist forwarded to a spawned Windows helper process. */
export const WINDOWS_HELPER_ALLOWED_ENV = [
  "SYSTEMROOT",
  "WINDIR",
  "USERNAME",
  "USERDOMAIN",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "BROWX_DESKTOP_HUMAN_IDLE_MS",
] as const;

/** Build the minimal allowlisted environment for a spawned Windows helper. */
export function buildWindowsHelperEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of WINDOWS_HELPER_ALLOWED_ENV) {
    const val = env[key];
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

/** Derive `\\.\pipe\browxai-desktop-<user>` matching `backend-windows/src/pipe.rs`. */
export function windowsPipeNameForUser(username: string): string {
  const trimmed = username.trim();
  if (!trimmed) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      "Windows username is empty; cannot derive named pipe path.",
    );
  }
  const sanitized = trimmed
    .split("")
    .map((ch) => (/[A-Za-z0-9._-]/.test(ch) ? ch.toLowerCase() : "_"))
    .join("");
  if (!sanitized || /^[._]+$/.test(sanitized)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `Windows username "${trimmed}" has no usable ASCII characters for pipe derivation.`,
    );
  }
  const path = `${WINDOWS_PIPE_PREFIX}browxai-desktop-${sanitized}`;
  validateWindowsPipePath(path);
  return path;
}

/** Derive a hardened SID-hash + 128-bit nonce desktop pipe (`RFC 0028 section 5.1`):
 *  `\\.\pipe\browxai-desktop-<sid-hash>-<nonce>`. */
export function windowsPipeNameForSid(userSid: string, nonce?: string): string {
  try {
    return formatHardenedWindowsPipeName("desktop", userSid, nonce);
  } catch (err) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Derive a per-session nonce pipe `\\.\pipe\browxai-desktop-<nonce>`. */
export function windowsPipeNameWithNonce(nonce: string = randomBytes(12).toString("hex")): string {
  const trimmed = nonce.trim();
  if (trimmed.length < 8 || trimmed.length > 64 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `invalid Windows named pipe nonce "${trimmed}".`,
    );
  }
  const path = `${WINDOWS_PIPE_PREFIX}browxai-desktop-${trimmed}`;
  validateWindowsPipePath(path);
  return path;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validate that `pipePath` is a local Windows named pipe with no traversal or control chars. */
export function validateWindowsPipePath(pipePath: string): void {
  if (!pipePath.startsWith(WINDOWS_PIPE_PREFIX)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `Windows pipe path must start with ${WINDOWS_PIPE_PREFIX}, got "${pipePath}".`,
    );
  }
  const leaf = pipePath.slice(WINDOWS_PIPE_PREFIX.length);
  if (
    !leaf ||
    leaf.length > 240 ||
    hasControlChar(leaf) ||
    leaf.includes("\\") ||
    leaf.includes("/") ||
    leaf.includes("..")
  ) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `invalid Windows named pipe leaf "${leaf}".`,
    );
  }
}

/** Resolve the Windows helper pipe path from `BROWX_DESKTOP_HELPER_PIPE` or the user name. */
export function windowsHelperPipePath(
  env: NodeJS.ProcessEnv = process.env,
  username?: string,
): string {
  const override = env[WINDOWS_HELPER_PIPE_ENV]?.trim();
  if (override) {
    validateWindowsPipePath(override);
    return override;
  }
  const rawUser = username ?? env.USERNAME?.trim() ?? safeCurrentUsername();
  return windowsPipeNameForUser(rawUser);
}

function safeCurrentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

export function defaultSpawn(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
): ChildProcess {
  return nodeSpawn(binary, [...args], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

export function waitForHelperListening(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderrTail = "";
    let done = false;

    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      if (err) reject(err);
      else resolve();
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderrTail.trim();
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperClosed,
          `Windows desktop helper exited before listening (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}.`,
        ),
      );
    };
    const onError = (err: Error): void => {
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperClosed,
          `failed to spawn Windows desktop helper: ${err.message}.`,
        ),
      );
    };

    child.on("exit", onExit);
    child.on("error", onError);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-400);
      if (text.includes("browxai-desktop-helper: listening")) {
        finish();
      }
    });

    const timer = setTimeout(() => {
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperTimeout,
          `Windows desktop helper did not report listening within ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);
  });
}

function wrapVerifiedDuplex(stream: Duplex): DesktopTransport {
  stream.setEncoding("utf8");
  const dataListeners: Array<(chunk: string) => void> = [];
  const closeListeners: Array<(reason?: Error) => void> = [];
  let closed = false;
  let lastError: Error | undefined;
  const notifyClose = (reason?: Error): void => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(reason);
  };
  stream.on("data", (chunk: string) => {
    for (const listener of dataListeners) listener(chunk);
  });
  stream.on("error", (err: Error) => {
    lastError = err;
  });
  stream.on("close", () => notifyClose(lastError));
  return {
    send(line: string): void {
      if (!closed && !stream.destroyed) stream.write(line, "utf8");
    },
    onData(listener: (chunk: string) => void): void {
      dataListeners.push(listener);
    },
    onClose(listener: (reason?: Error) => void): void {
      closeListeners.push(listener);
      if (closed) listener(lastError);
    },
    close(): void {
      if (closed) return;
      notifyClose();
      stream.destroy();
    },
  };
}

export async function connectHardenedPipe(
  pipePath: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  stagedBinary?: string,
  expectedPin?: WindowsPipeHelperPin,
  expectedServerPid?: number,
): Promise<DesktopTransport> {
  const stream = await connectVerifiedWindowsPipe(pipePath, {
    helperBinary: stagedBinary,
    expectedPin,
    alreadyStaged: stagedBinary !== undefined,
    expectedServerPid,
    timeoutMs,
    env,
  });
  return wrapVerifiedDuplex(stream);
}
