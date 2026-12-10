// Socket-path handling for `browxai serve`: where the socket lives, what may be
// removed before listening, and the permissions it is created with.
//
// On Windows named pipes (RFC 0028 section 5.2), libuv's default
// `net.Server.listen` creates a pipe with default DACL and without
// `PIPE_REJECT_REMOTE_CLIENTS`. `listenPrivate` and `assertWindowsPipeListenerActive`
// fail closed with `WINDOWS_UNHARDENED_PIPE_REFUSAL` (exit code 2) unless an
// active hardened private-DACL Windows pipe listener is wired.

import { lstatSync, unlinkSync, type Stats } from "node:fs";
import type { Server } from "node:net";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { isPipePath } from "../transport/socket-guard.js";

export { isPipePath };

/** Exact value-free refusal printed to stderr (exit code 2) when starting on a
 *  Windows named pipe without an active hardened private-DACL listener
 *  (RFC 0028 section 5.2). */
export const WINDOWS_UNHARDENED_PIPE_REFUSAL =
  "browxai: refusing to listen on Windows named pipe without hardened private DACL listener.";

/** Thrown when the requested socket path cannot be used. The message is meant to
 *  be printed as is. */
export class SocketPathError extends Error {}

/** Hardened Windows named-pipe listener contract (`O:<sid>D:P(A;;GA;;;<sid>)`,
 *  `PIPE_REJECT_REMOTE_CLIENTS`, `FILE_FLAG_FIRST_PIPE_INSTANCE`, and
 *  `GetNamedPipeClientProcessId` SID verification). */
export interface HardenedWindowsPipeListener {
  /** Start listening on `pipePath`, invoking `onClient` for each SID-verified connection. */
  start(pipePath: string, onClient: (stream: Duplex) => void): Promise<void>;
  /** True only while the hardened private-DACL listener is live and accepting clients. */
  isActive(): boolean;
  /** Stop the listener and clean up any discovery file. */
  close(): Promise<void>;
}

export interface ListenPrivateOptions {
  readonly platform?: NodeJS.Platform;
  /** Active hardened Windows pipe listener; required on Windows / pipe paths. */
  readonly hardenedWindowsListener?: HardenedWindowsPipeListener;
}

/** Fail closed on Windows or pipe paths when no hardened private-DACL listener is wired. */
export function assertWindowsPipeListenerWired(
  path: string,
  opts: ListenPrivateOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (!isPipePath(path) && platform !== "win32") return;
  if (!opts.hardenedWindowsListener) {
    throw new SocketPathError(WINDOWS_UNHARDENED_PIPE_REFUSAL);
  }
}

/** The path the socket is created at: absolute, so the chmod and the cleanup
 *  address the same file the listener made whatever the working directory. */
export function resolveSocketPath(path: string): string {
  return isPipePath(path) ? path : resolve(path);
}

/** Remove a leftover socket from an earlier run, so `listen` does not fail with
 *  EADDRINUSE. Only a socket is removed: a regular file, a directory or a symlink
 *  at the path is left alone and the call throws `SocketPathError`. A path with
 *  nothing at it is fine. Returns whether something was removed. */
export function removeStaleSocket(path: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (!stat.isSocket()) {
    throw new SocketPathError(
      `browxai serve: ${path} already exists and is not a socket, so it was left alone. ` +
        "Pass a different --socket path, or remove it yourself.",
    );
  }
  unlinkSync(path);
  return true;
}

/** Listen on `path`, creating an owner-only Unix socket on POSIX.
 *  On Windows or any named-pipe path, refuses fail-closed with
 *  `WINDOWS_UNHARDENED_PIPE_REFUSAL` unless an active hardened Windows pipe
 *  listener is active (zero fallback to unhardened libuv `net.Server.listen`). */
export function listenPrivate(
  server: Server,
  path: string,
  opts: ListenPrivateOptions = {},
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  if (isPipePath(path) || platform === "win32") {
    if (!opts.hardenedWindowsListener || !opts.hardenedWindowsListener.isActive()) {
      return Promise.reject(new SocketPathError(WINDOWS_UNHARDENED_PIPE_REFUSAL));
    }
    return Promise.resolve();
  }
  const previousMask = process.umask(0o177);
  let restored = false;
  const restoreMask = (): void => {
    if (restored) return;
    restored = true;
    process.umask(previousMask);
  };
  return new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", (err) => {
      restoreMask();
      rejectListen(err);
    });
    server.listen(path, () => {
      restoreMask();
      resolveListen();
    });
  });
}
