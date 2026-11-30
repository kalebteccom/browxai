// Windows desktop helper connector (RFC 0016 section 6.4).
//
// Connects to the helper's user-only DACL named pipe (`\\.\pipe\browxai-desktop-<user>`,
// or override in `BROWX_DESKTOP_HELPER_PIPE`) using `net.createConnection`.
// Refuses cleanly with `windows-app-helper-missing` when no helper is listening.

import { createConnection, type Socket } from "node:net";
import { userInfo } from "node:os";
import type { DesktopDriver } from "../../desktop-types.js";
import { DesktopHelperClient, type DesktopClientOptions } from "./desktop-client.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import type { DesktopTransport } from "./desktop-protocol.js";

/** Prefix required on every Windows local named pipe path. */
export const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";

/** Env var overriding the Windows helper pipe path (tests and manual verification). */
export const WINDOWS_HELPER_PIPE_ENV = "BROWX_DESKTOP_HELPER_PIPE";

const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;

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

/** Validate that `pipePath` is a local Windows named pipe with no traversal segments. */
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

export type WindowsPipeFactory = (pipePath: string) => Promise<DesktopTransport>;

export interface ConnectWindowsDeps {
  pipePath?: string;
  env?: NodeJS.ProcessEnv;
  username?: string;
  connectPipe?: WindowsPipeFactory;
  timeoutMs?: number;
  client?: DesktopClientOptions;
}

const MISSING_HINT =
  "the windows-app engine reaches Windows through the browxai desktop helper over its " +
  "user-only named pipe, and nothing answered. Start browxai-desktop-helper in the logged-on " +
  "interactive user session, or set BROWX_DESKTOP_HELPER_PIPE.";

function connectNetPipe(pipePath: string, timeoutMs: number): Promise<DesktopTransport> {
  return new Promise<DesktopTransport>((resolve, reject) => {
    const sock: Socket = createConnection(pipePath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperTimeout,
          `timed out connecting to Windows desktop helper pipe ${pipePath} after ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);

    sock.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    });

    sock.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.setEncoding("utf8");
      const dataListeners: Array<(chunk: string) => void> = [];
      const closeListeners: Array<(reason?: Error) => void> = [];
      let closed = false;
      let lastError: Error | undefined;
      const notifyClose = (reason?: Error): void => {
        if (closed) return;
        closed = true;
        for (const listener of closeListeners) listener(reason);
      };
      sock.on("data", (chunk: string) => {
        for (const listener of dataListeners) listener(chunk);
      });
      sock.on("error", (err: Error) => {
        lastError = err;
      });
      sock.on("close", () => notifyClose(lastError));
      resolve({
        send(line: string): void {
          if (!closed && !sock.destroyed) sock.write(line, "utf8");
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
          sock.destroy();
        },
      });
    });
  });
}

/** Connect to the Windows desktop helper named pipe and return a `DesktopDriver`. */
export async function connectWindowsHelper(deps: ConnectWindowsDeps = {}): Promise<DesktopDriver> {
  const pipePath = deps.pipePath ?? windowsHelperPipePath(deps.env, deps.username);
  validateWindowsPipePath(pipePath);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  try {
    const transport = deps.connectPipe
      ? await deps.connectPipe(pipePath)
      : await connectNetPipe(pipePath, timeoutMs);
    return new DesktopHelperClient(transport, deps.client);
  } catch (err) {
    if (err instanceof DesktopError) throw err;
    throw new DesktopError(
      "windows-app-helper-missing",
      `${MISSING_HINT} (${pipePath}: ${err instanceof Error ? err.message : String(err)})`,
    );
  }
}
