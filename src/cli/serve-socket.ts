// Socket-path handling for `browxai serve`: where the socket lives, what may be
// removed before listening, and the permissions it is created with.
//
// On Windows named pipes (RFC 0028 section 5.2), libuv's default
// `net.Server.listen` creates a pipe with default DACL and without
// `PIPE_REJECT_REMOTE_CLIENTS`. `listenPrivate` and `assertWindowsPipeListenerActive`
// fail closed with `WINDOWS_UNHARDENED_PIPE_REFUSAL` (exit code 2) unless an
// active hardened private-DACL Windows pipe listener is wired.

import { lstatSync, unlinkSync, type Stats } from "node:fs";
import { createConnection, type Server, type Socket } from "node:net";
import { resolve } from "node:path";
import type { Duplex } from "node:stream";
import { isPipePath } from "../transport/socket-guard.js";
import { log } from "../util/logging.js";
import { socketHolder } from "./serve-socket-holder.js";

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
  if (path.includes("\0")) {
    throw new SocketPathError("browxai serve: socket path must not contain NUL bytes");
  }
  return isPipePath(path) ? path : resolve(path);
}

/** Which file a socket is, so a later unlink can tell it from a newer one. */
export interface SocketIdentity {
  readonly dev: number;
  readonly ino: number;
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** The identity of the socket at `path`, or undefined when no socket is there. */
export function socketIdentity(path: string): SocketIdentity | undefined {
  const stat = lstatOrUndefined(path);
  return stat?.isSocket() ? { dev: stat.dev, ino: stat.ino } : undefined;
}

/** Unlink the socket at `path` only when it is still `identity`. Returns whether it
 *  was removed. */
export function removeOwnSocket(path: string, identity: SocketIdentity | undefined): boolean {
  const now = socketIdentity(path);
  if (!identity || !now || now.dev !== identity.dev || now.ino !== identity.ino) return false;
  unlinkSync(path);
  return true;
}

/** Default timeout for probing whether an existing socket accepts connections. */
export const DEFAULT_PROBE_TIMEOUT_MS = 2_000;

export interface ProbeSocketOptions {
  /** Maximum time to wait for connect/error/close before failing closed with `SocketPathError`. */
  readonly timeoutMs?: number;
  /** Socket factory override for deterministic tests. */
  readonly connect?: (path: string) => Socket;
}

/** Whether the socket at `path` takes a connection. False when it is refused, which on
 *  macOS also happens when a live listener's backlog is full (see `socketHolder`). Any
 *  other failure (no permission, a full backlog on Linux, timeout) leaves it unknown
 *  and throws `SocketPathError`. */
export function acceptsConnection(path: string, opts: ProbeSocketOptions = {}): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const connect = opts.connect ?? createConnection;
  return new Promise<boolean>((resolveProbe, rejectProbe) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = connect(path);

    const unknownError = (reason: string): SocketPathError =>
      new SocketPathError(
        `browxai serve: could not tell whether a daemon is listening on ${path} ` +
          `(${reason}), so it was left alone. Pass a different --socket path.`,
      );

    const swallowError = (): void => undefined;
    const removeSwallow = (): void => {
      probe.off("error", swallowError);
    };

    const cleanup = (keepErrorSwallow: boolean): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      probe.setTimeout(0);
      probe.off("connect", onConnect);
      probe.off("error", onError);
      probe.off("close", onClose);
      probe.off("timeout", onTimeout);
      if (keepErrorSwallow && !probe.destroyed) {
        probe.on("error", swallowError);
        probe.once("close", removeSwallow);
      }
    };

    const settleResolve = (value: boolean, keepErrorSwallow = false): void => {
      if (settled) return;
      settled = true;
      cleanup(keepErrorSwallow);
      if (!probe.destroyed) probe.destroy();
      resolveProbe(value);
    };

    const settleReject = (err: Error, keepErrorSwallow = false): void => {
      if (settled) return;
      settled = true;
      cleanup(keepErrorSwallow);
      if (!probe.destroyed) probe.destroy();
      rejectProbe(err);
    };

    const onConnect = (): void => {
      settleResolve(true, true);
    };

    const onError = (err: NodeJS.ErrnoException): void => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") {
        settleResolve(false);
        return;
      }
      settleReject(unknownError(err.code ?? err.message));
    };

    const onClose = (): void => {
      settleResolve(false);
    };

    const onTimeout = (): void => {
      settleReject(unknownError(`timed out after ${timeoutMs} ms`), true);
    };

    probe.once("connect", onConnect);
    probe.once("error", onError);
    probe.once("close", onClose);
    probe.once("timeout", onTimeout);
    probe.setTimeout(timeoutMs);
    timer = setTimeout(onTimeout, timeoutMs);
    timer.unref?.();
  });
}

/** Remove a leftover socket from an earlier run, so `listen` does not fail with
 *  EADDRINUSE. Only a socket nothing listens on is removed. A live daemon's socket, a
 *  regular file, a directory or a symlink at the path is left alone and the call
 *  rejects with `SocketPathError`. A path with nothing at it is fine. Resolves to
 *  whether something was removed. `holderOf` names the process that has a socket open
 *  although it refused the connection. */
export async function removeStaleSocket(
  path: string,
  holderOf: (path: string) => Promise<number | undefined> = socketHolder,
  opts: { readonly uid?: number | undefined } = {},
): Promise<boolean> {
  const stat = lstatOrUndefined(path);
  if (!stat) return false;
  if (!stat.isSocket()) {
    throw new SocketPathError(
      `browxai serve: ${path} already exists and is not a socket, so it was left alone. ` +
        "Pass a different --socket path, or remove it yourself.",
    );
  }
  const myUid =
    "uid" in opts ? opts.uid : typeof process.getuid === "function" ? process.getuid() : undefined;
  if (myUid !== undefined && stat.uid !== myUid) {
    throw new SocketPathError(
      `browxai serve: ${path} is owned by another user (uid ${stat.uid}), so it was left alone. ` +
        "Pass a different --socket path.",
    );
  }
  const live = await acceptsConnection(path);
  const holder = live ? undefined : await holderOf(path);
  if (holder !== undefined) {
    throw new SocketPathError(
      `browxai serve: process ${holder} has ${path} open but refused a connection, so this daemon did not start. ` +
        "It may be suspended or overloaded. Stop it first, or pass a different --socket path.",
    );
  }
  if (live) {
    throw new SocketPathError(
      `browxai serve: another process is already listening on ${path}, so this daemon did not start. ` +
        "Stop that one first, or pass a different --socket path.",
    );
  }
  // A daemon that started during the probe has its own socket here by now.
  return removeOwnSocket(path, stat);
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
    const onListenError = (err: Error): void => {
      restoreMask();
      rejectListen(err);
    };
    server.once("error", onListenError);
    try {
      server.listen(path, () => {
        restoreMask();
        server.off("error", onListenError);
        // A connection the system could not accept (no file descriptor left) is reported
        // here. The listener goes on, and so do the clients already connected.
        server.on("error", (err) => {
          log.warn("browxai serve: could not accept a connection", { error: err.message });
        });
        resolveListen();
      });
    } catch (err) {
      server.off("error", onListenError);
      restoreMask();
      rejectListen(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
