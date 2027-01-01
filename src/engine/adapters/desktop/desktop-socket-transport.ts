// Shared net-based `DesktopTransport` over a Unix domain socket or Windows named
// pipe (RFC 0016 section 1.3). Shared by macOS, Linux, and Windows connectors.
//
// On POSIX hosts, before connecting, verifies that the socket path is a plain
// socket (never a symlink), owned by the current user, not group/world writable,
// and that its parent directory is owned by the current user and not group/world
// writable.

import { lstatSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import type { DesktopTransport } from "./desktop-protocol.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";

/** Default socket connect timeout in milliseconds. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;

export interface PosixSocketCheckOptions {
  platform?: NodeJS.Platform;
  uid?: number;
}

/** Verify a POSIX Unix domain socket path and its parent directory before connecting.
 *  No-op on Windows (named pipes use an OS security descriptor / DACL). */
export function checkPosixSocketSafety(
  socketPath: string,
  opts: PosixSocketCheckOptions = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return;

  const expectedUid = opts.uid ?? process.getuid?.();
  const st = lstatSync(socketPath);
  if (st.isSymbolicLink()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `refusing to connect to symlink socket at ${socketPath}.`,
    );
  }
  if (!st.isSocket()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `path ${socketPath} is not a Unix domain socket.`,
    );
  }
  if (expectedUid !== undefined && st.uid !== expectedUid) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `socket ${socketPath} is owned by uid ${st.uid}, expected ${expectedUid}.`,
    );
  }
  if ((st.mode & 0o022) !== 0) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `socket ${socketPath} is group or world writable (mode 0${(st.mode & 0o777).toString(8)}).`,
    );
  }

  const parent = dirname(socketPath);
  const parentStat = lstatSync(parent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `socket parent ${parent} is not a plain directory.`,
    );
  }
  if (expectedUid !== undefined && parentStat.uid !== expectedUid) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `socket parent ${parent} is owned by uid ${parentStat.uid}, expected ${expectedUid}.`,
    );
  }
  if ((parentStat.mode & 0o022) !== 0) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.socketUnsafe,
      `socket parent ${parent} is group or world writable (mode 0${(parentStat.mode & 0o777).toString(8)}).`,
    );
  }
}

class NetDesktopTransport implements DesktopTransport {
  private readonly dataListeners: Array<(chunk: string) => void> = [];
  private readonly closeListeners: Array<(reason?: Error) => void> = [];
  private closed = false;
  private lastError: Error | undefined;

  constructor(private readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      for (const listener of this.dataListeners) listener(chunk);
    });
    socket.on("error", (err: Error) => {
      this.lastError = err;
    });
    socket.on("close", () => {
      this.notifyClosed(this.lastError);
    });
  }

  private notifyClosed(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener(reason);
  }

  send(line: string): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(line, "utf8");
  }

  onData(listener: (chunk: string) => void): void {
    this.dataListeners.push(listener);
  }

  onClose(listener: (reason?: Error) => void): void {
    this.closeListeners.push(listener);
    if (this.closed) listener(this.lastError);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.notifyClosed();
    } finally {
      this.socket.destroy();
    }
  }
}

export interface ConnectSocketOptions extends PosixSocketCheckOptions {
  timeoutMs?: number;
}

/** Connect to a Unix domain socket or Windows named pipe and return a `DesktopTransport`. */
export function connectDesktopSocket(
  socketPath: string,
  opts: ConnectSocketOptions = {},
): Promise<DesktopTransport> {
  checkPosixSocketSafety(socketPath, opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  return new Promise<DesktopTransport>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperTimeout,
          `timed out connecting to desktop helper at ${socketPath} after ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);

    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(new NetDesktopTransport(socket));
    });

    socket.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}
