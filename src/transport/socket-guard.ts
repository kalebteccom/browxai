// The check every client makes on a daemon's Unix socket or Windows named pipe
// before it connects, and the one function that opens the connection after it.
// `browxai call`, `browxai tools`, the SDK's socket transport and `browxai bridge`
// all connect here.
//
// On POSIX, the daemon creates its socket owned by the user who started it, at
// mode 0600 (`listenPrivate` in src/cli/serve-socket.ts). Before connecting,
// `assertOwnSocket` confirms the path is a real socket, not a symlink, owned by
// this user, and closed to group and others.
//
// On Windows named pipes (RFC 0028 section 5.2), `assertOwnSocket` validates
// strict local pipe syntax (`\\.\pipe\<leaf>` with no traversal or control
// characters), and `connectOwnSocket` routes through the native verified pipe
// client (`SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` plus
// `GetNamedPipeServerProcessId` SID verification), failing closed with
// `SocketGuardError` if verification fails or no native verifier is present.

import { lstatSync, type Stats } from "node:fs";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { isPipePath, validateWindowsPipePathStrict } from "../util/windows-pipe.js";
import {
  connectVerifiedWindowsPipe,
  readVerifiedWindowsPipeEndpointSync,
  type ReadEndpointHelperOptions,
  type WindowsPipeClientOptions,
} from "../util/windows-pipe-client.js";
import type { PipeEndpointRecord } from "../util/windows-pipe-endpoint.js";

export { isPipePath };

/** The socket or pipe at the path is not one this user's daemon made. */
export class SocketGuardError extends Error {}

/** Mode bits that let the group or others reach a POSIX socket. */
const GROUP_AND_OTHER_BITS = 0o077;

/** What the guard reads. A test passes its own. */
export interface SocketGuardDeps {
  readonly lstat: (path: string) => Stats;
  /** The current user id, or undefined where the platform has none (Windows). */
  readonly uid: () => number | undefined;
  readonly platform: NodeJS.Platform;
}

const realDeps: SocketGuardDeps = {
  lstat: (path) => lstatSync(path),
  uid: () => process.getuid?.(),
  platform: process.platform,
};

/** Why a POSIX path fails the check, or undefined when it passes. */
function refusal(path: string, stat: Stats, uid: number): string | undefined {
  if (stat.isSymbolicLink()) {
    return `${path} is a symbolic link. Pass the path of the socket itself.`;
  }
  if (!stat.isSocket()) return `${path} is not a socket.`;
  if (stat.uid !== uid) {
    return `${path} is owned by another user (uid ${stat.uid}), and this is uid ${uid}.`;
  }
  if ((stat.mode & GROUP_AND_OTHER_BITS) !== 0) {
    const mode = (stat.mode & 0o777).toString(8).padStart(3, "0");
    return `${path} has mode ${mode}, which lets other users reach it. A browxai daemon creates its socket at mode 600.`;
  }
  return undefined;
}

/**
 * Throw {@link SocketGuardError} unless `path` is either:
 * - a valid local Windows named pipe (`\\.\pipe\<leaf>` with no traversal/control chars), or
 * - on POSIX, a Unix socket owned by the current user and closed to group and others.
 * A missing POSIX socket throws the `lstat` error as is (`ENOENT`).
 */
export function assertOwnSocket(path: string, deps: SocketGuardDeps = realDeps): void {
  if (!path || path.includes("\0")) {
    throw new SocketGuardError(
      "refusing to connect: socket path must be non-empty without NUL bytes",
    );
  }
  if (isPipePath(path)) {
    const check = validateWindowsPipePathStrict(path);
    if (!check.ok) throw new SocketGuardError(`refusing to connect: ${check.reason}`);
    return;
  }
  if (deps.platform === "win32") return;
  const uid = deps.uid();
  if (uid === undefined) return;
  const why = refusal(path, deps.lstat(path), uid);
  if (why !== undefined) throw new SocketGuardError(`refusing to connect: ${why}`);
}

export interface ConnectOwnSocketOptions {
  /** Options forwarded to the hardened Windows named-pipe client connector. */
  readonly windowsPipe?: WindowsPipeClientOptions;
  /** Platform override for cross-platform tests. */
  readonly platform?: NodeJS.Platform;
  /** Injectable endpoint reader for unit tests (defaults to `readVerifiedWindowsPipeEndpointSync`). */
  readonly readEndpoint?: (opts?: ReadEndpointHelperOptions) => PipeEndpointRecord | undefined;
}

/**
 * Check `path` with {@link assertOwnSocket}, then connect to it.
 * Windows named pipes ALWAYS route through {@link connectVerifiedWindowsPipe}
 * (`SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` + server SID check) and
 * fail closed with {@link SocketGuardError} if unverified.
 */
export async function connectOwnSocket(
  path: string,
  opts: ConnectOwnSocketOptions = {},
): Promise<Duplex> {
  const platform = opts.platform ?? process.platform;
  let initialStat: Stats | undefined;
  const captureDeps: SocketGuardDeps = {
    ...realDeps,
    platform,
    lstat: (p) => {
      const stat = realDeps.lstat(p);
      initialStat = stat;
      return stat;
    },
  };
  assertOwnSocket(path, captureDeps);

  if (isPipePath(path) || platform === "win32") {
    try {
      let windowsPipe = opts.windowsPipe;
      // Auto-pin server PID and creation time from the verified endpoint file
      // whenever a caller dials a Windows daemon pipe without explicit pins.
      // Match pipe paths case-insensitively on Windows, and fail closed if an
      // active endpoint record names a different pipe.
      if (isPipePath(path) && windowsPipe?.expectedServerPid === undefined) {
        const readEp = opts.readEndpoint ?? readVerifiedWindowsPipeEndpointSync;
        const ep = readEp({
          helperBinary: windowsPipe?.helperBinary,
          expectedPin: windowsPipe?.expectedPin,
          alreadyStaged: windowsPipe?.alreadyStaged,
          env: windowsPipe?.env,
        });
        if (ep) {
          if (ep.pipe.toLowerCase() !== path.toLowerCase()) {
            throw new SocketGuardError(
              "refusing to connect: requested Windows pipe does not match the active verified endpoint record",
            );
          }
          windowsPipe = {
            ...windowsPipe,
            expectedServerPid: ep.pid,
            expectedServerStartTime: ep.processStartTime,
          };
        }
      }
      return await connectVerifiedWindowsPipe(path, windowsPipe);
    } catch (err) {
      if (err instanceof SocketGuardError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new SocketGuardError(msg);
    }
  }

  return new Promise<Duplex>((resolve, reject) => {
    const socket = createConnection({ path });
    const cleanup = (): void => {
      socket.removeListener("connect", onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    const onConnect = (): void => {
      cleanup();
      const failAndDestroy = (err: SocketGuardError): void => {
        socket.on("error", () => undefined);
        socket.destroy();
        reject(err);
      };
      if (initialStat !== undefined) {
        const uid = captureDeps.uid();
        if (uid !== undefined) {
          try {
            const after = realDeps.lstat(path);
            const why = refusal(path, after, uid);
            if (why !== undefined) {
              failAndDestroy(new SocketGuardError(`refusing to connect: ${why}`));
              return;
            }
            if (after.dev !== initialStat.dev || after.ino !== initialStat.ino) {
              failAndDestroy(
                new SocketGuardError(`refusing to connect: ${path} was replaced while connecting.`),
              );
              return;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            failAndDestroy(
              new SocketGuardError(
                `refusing to connect: could not re-verify ${path} after connect (${msg})`,
              ),
            );
            return;
          }
        }
      }
      resolve(socket);
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error(`socket closed before connect: ${path}`));
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}
