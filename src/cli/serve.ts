// `browxai serve --socket /tmp/foo.sock` — long-running server that listens
// on a Unix domain socket (or named pipe on Windows) and accepts MCP-over-
// socket connections. The wire framing is byte-identical to the stdio path
// (same JSON-lines + ReadBuffer), but the listener lets multiple SDK
// clients attach to ONE browser/session registry — the adopter
// loop-plus-script scenario.
//
// Off by default: there is no `serve` exposed unless the operator explicitly
// runs this subcommand and passes `--socket`. There is no auto-discovery; an
// SDK client must be given the endpoint URL out-of-band.
//
// Permissions: the socket is created with owner-only permissions (the umask is
// set before it is created), so only the owning user can connect. Capability gates are enforced at the
// server, identical to stdio.

import { createServer as createNetServer, type Server } from "node:net";
import type { Duplex } from "node:stream";
import { createServer } from "../server.js";
import { resolveEngineSelection, UnknownEngineError, type EngineKind } from "../engine/index.js";
import { SocketTransport } from "../transport/socket-transport.js";
import { log } from "../util/logging.js";
import { isHeadlessEnv } from "../util/config-store.js";
import { redactedWindowsPipeLabel } from "../util/windows-pipe.js";
import { PACKAGE_VERSION } from "../util/version.js";
import { firstStartLine } from "./runtime-notes.js";
import { connectClientServer, createClientServer } from "./serve-client.js";
import { closeClients, type ServeClient } from "./serve-clients.js";
import { installCrashGuard } from "./crash-guard.js";
import { onShutdownSignals, serveExit } from "./serve-exit.js";
import { createDefaultWindowsPipeListener } from "./serve-windows-pipe.js";
import {
  drainSetting,
  startDrain,
  systemDrainClock,
  type Drain,
  type DrainClock,
} from "./serve-drain.js";
import { reapSetting, startIdleReaper, type IdleReaper, type ReapClock } from "./serve-reap.js";
import {
  assertWindowsPipeListenerWired,
  SocketPathError,
  isPipePath,
  listenPrivate,
  removeStaleSocket,
  resolveSocketPath,
  type HardenedWindowsPipeListener,
} from "./serve-socket.js";

interface ServeOptions {
  readonly socketPath: string;
  readonly attachCdp?: string;
  readonly headless?: boolean;
  /** Server default engine for sessions (from `--engine` / `BROWX_ENGINE`).
   *  Undefined -> server.ts defaults to chromium. Per-session `open_session`
   *  ({engine}) still overrides this default. */
  readonly browserType?: EngineKind;
  /** Optional platform override for cross-platform fail-closed tests. */
  readonly platform?: NodeJS.Platform;
  /** Hardened Windows private-DACL pipe listener (required on win32 / pipe paths). */
  readonly hardenedWindowsListener?: HardenedWindowsPipeListener;
  /** Drain onto a new runtime version when idle (serve-drain.ts). `runServe`
   *  passes the process env; a test passes its own env and clock. */
  readonly drain?: {
    readonly env: NodeJS.ProcessEnv;
    readonly clock?: DrainClock;
    readonly onDrain: (code: number) => void;
  };
  /** Optional idle session reaper overrides for tests (defaults to process.env). */
  readonly idleReap?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly clock?: ReapClock;
    readonly intervalMs?: number;
  };
}

function parseFlagString(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) return undefined;
  return v;
}

/** Printed to stdout for `--help` (exit 0, from `cli.ts`) and to stderr when
 *  the arguments are wrong (exit 2). */
export const SERVE_USAGE =
  "usage: browxai serve --socket <path> [--engine <kind>]\n" +
  "  <path>   a Unix socket path\n" +
  "  Example (macOS, Linux): browxai serve --socket /tmp/browxai.sock\n" +
  "  Windows: serve is refused until a signed helper release is pinned\n";

/** The first argument `serve` does not take, or undefined. `--socket` and
 *  `--engine` read the next argument as their value. */
export function unknownServeArg(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--engine=")) continue;
    if (a === "--socket" || a === "--engine") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) i++;
      continue;
    }
    return a;
  }
  return undefined;
}

export async function runServe(rawArgs: string[]): Promise<number> {
  const unknown = unknownServeArg(rawArgs);
  if (unknown !== undefined) {
    process.stderr.write(`browxai serve: unknown argument "${unknown}"\n${SERVE_USAGE}`);
    return 2;
  }
  const socketPath = parseFlagString(rawArgs, "--socket");
  if (!socketPath) {
    process.stderr.write(SERVE_USAGE);
    return 2;
  }
  const attachCdp = process.env.BROWX_ATTACH_CDP?.trim() || undefined;
  const headless = isHeadlessEnv(process.env.BROWX_HEADLESS);
  // Server default engine: `--engine <kind>` > `BROWX_ENGINE` > chromium (left
  // to server.ts when undefined). An unknown engine fails loudly here, before
  // the server starts — same posture as `browxai` stdio (src/cli.ts). Per-session
  // `open_session({engine})` overrides this default at runtime.
  let browserType: EngineKind | undefined;
  try {
    browserType = resolveEngineSelection(rawArgs);
  } catch (err) {
    if (
      err instanceof UnknownEngineError ||
      (err instanceof Error && err.message.includes("--engine"))
    ) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  }
  const isWindowsTarget = isPipePath(socketPath) || process.platform === "win32";
  const hardenedWindowsListener = isWindowsTarget
    ? createDefaultWindowsPipeListener({
        env: process.env,
        onUnexpectedExit: (code) => {
          log.error(
            "browxai serve: hardened Windows pipe listener exited unexpectedly; exiting fail-closed",
            {
              exitCode: code,
            },
          );
          process.exit(1);
        },
      })
    : undefined;
  try {
    return await startServe({
      socketPath,
      attachCdp,
      headless,
      browserType,
      hardenedWindowsListener,
    });
  } catch (err) {
    if (err instanceof SocketPathError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    throw err;
  }
}

function wireClientStream(
  socket: Duplex,
  browxai: Awaited<ReturnType<typeof createServer>>,
  liveConnections: Set<ServeClient>,
  drain: Drain | undefined,
): void {
  void (async () => {
    let unsubscribe: (() => void) | undefined;
    try {
      const mcp = createClientServer(browxai);
      const transport = new SocketTransport(socket);
      unsubscribe = await connectClientServer(mcp, browxai, transport);
      const conn: ServeClient = {
        stream: socket,
        close: async () => {
          await mcp.close().catch(() => undefined);
          await transport.close().catch(() => undefined);
        },
      };
      liveConnections.add(conn);
      drain?.activity();
      socket.on("close", () => {
        liveConnections.delete(conn);
        drain?.activity();
      });
    } catch (err) {
      unsubscribe?.();
      log.error(
        "browxai serve: could not set up this client connection, so it was closed. The server is still running.",
        {
          error: err instanceof Error ? err.message : String(err),
        },
      );
      socket.destroy();
    }
  })();
}

/** The socket path as logs may show it: a Windows pipe name is redacted. */
function socketLabel(socketPath: string): string {
  return isPipePath(socketPath) ? redactedWindowsPipeLabel(socketPath) : socketPath;
}

/** Exposed for tests: programmatic `browxai serve` startup that returns the
 *  underlying net.Server so a test can `close()` it cleanly. */
export async function startServeForTests(opts: ServeOptions): Promise<{
  server: Server;
  shutdown: () => Promise<void>;
  /** Socket clients connected now. */
  connections: () => number;
}> {
  const socketPath = resolveSocketPath(opts.socketPath);
  const platform = opts.platform ?? process.platform;
  const isWindowsPipe = isPipePath(socketPath) || platform === "win32";
  // Fail closed on Windows or named pipes unless a hardened private-DACL listener is wired.
  assertWindowsPipeListenerWired(socketPath, {
    platform,
    hardenedWindowsListener: opts.hardenedWindowsListener,
  });

  if (!isWindowsPipe) {
    try {
      await removeStaleSocket(socketPath);
    } catch (err) {
      if (err instanceof SocketPathError) throw err;
      /* race; the listen() below will fail loudly if it actually mattered */
    }
  }

  const browxai = await createServer({
    attachCdp: opts.attachCdp,
    headless: opts.headless,
    browserType: opts.browserType,
    daemonSocket: socketLabel(socketPath),
  });

  const liveConnections = new Set<ServeClient>();
  // Every open client stream, the ones still being set up included.
  const streams = new Set<Duplex>();
  let stopping = false;
  const drain = opts.drain ? drainFor(opts.drain, browxai, () => liveConnections.size) : undefined;
  const idleReaper = idleReaperFor(opts.idleReap, browxai);
  const onClient = (stream: Duplex): void => {
    if (stopping) {
      stream.destroy();
      return;
    }
    streams.add(stream);
    stream.once("close", () => streams.delete(stream));
    wireClientStream(stream, browxai, liveConnections, drain);
  };

  const netServer: Server = createNetServer((socket) => onClient(socket));

  if (isWindowsPipe && opts.hardenedWindowsListener) {
    await opts.hardenedWindowsListener.start(socketPath, onClient);
  }
  await listenPrivate(netServer, socketPath, {
    platform,
    hardenedWindowsListener: opts.hardenedWindowsListener,
  });

  const shutdown = async (): Promise<void> => {
    idleReaper?.stop();
    drain?.stop();
    stopping = true;
    // The listener stops accepting now and finishes closing once every client socket
    // is gone, so nothing before the session teardown waits for it. The Windows helper
    // relays the client streams, so it stops after they are closed.
    const listenerClosed = isWindowsPipe
      ? undefined
      : new Promise<void>((resolve) => {
          netServer.close(() => resolve());
        });
    // Closing the listener also unlinks the socket path, by name: libuv does it, and it
    // removes whatever is there. A socket another process put at this path while the
    // daemon ran goes too. `removeStaleSocket` stops a second daemon from doing that.
    await closeClients(liveConnections, streams);
    liveConnections.clear();
    await browxai.shutdown().catch(() => undefined);
    await (listenerClosed ?? opts.hardenedWindowsListener?.close().catch(() => undefined));
  };

  return { server: netServer, shutdown, connections: () => liveConnections.size };
}

/** The idle drain of a daemon the runtime launcher started, or undefined. */
function drainFor(
  opts: NonNullable<ServeOptions["drain"]>,
  browxai: { openSessions: () => number },
  connections: () => number,
): Drain | undefined {
  const setting = drainSetting(opts.env, PACKAGE_VERSION);
  if (!setting.on) {
    if (setting.warning) log.warn(`browxai serve: ${setting.warning}`);
    return undefined;
  }
  return startDrain({
    root: setting.root,
    version: setting.version,
    connections,
    sessions: browxai.openSessions,
    clock: opts.clock ?? systemDrainClock,
    log: (line) => log.info(line),
    onDrain: opts.onDrain,
  });
}

/** Opt-in idle session reaper for `browxai serve` (`BROWX_SESSION_IDLE_REAP_MS`). */
function idleReaperFor(
  opts: ServeOptions["idleReap"],
  browxai: { reapIdleSessions: (idleMs: number) => Promise<string[]> },
): IdleReaper | undefined {
  const setting = reapSetting(opts?.env ?? process.env);
  if (setting.warning) log.warn(`browxai serve: ${setting.warning}`);
  if (!setting.on) return undefined;
  return startIdleReaper({
    idleMs: setting.idleMs,
    reap: (idleMs) => browxai.reapIdleSessions(idleMs),
    onReaped: (id) =>
      log.info("browxai serve: reaped idle session", { session: id, idleMs: setting.idleMs }),
    onError: (err) =>
      log.warn("browxai serve: idle session reap failed", {
        error: err instanceof Error ? err.message : String(err),
      }),
    clock: opts?.clock,
    intervalMs: opts?.intervalMs,
  });
}

async function startServe(opts: ServeOptions): Promise<number> {
  const notes = firstStartLine(process.env);
  if (notes) process.stderr.write(notes);
  // The drain's first check runs 5 minutes after the start, so `shutdown` is set by then.
  const started: { shutdown?: () => Promise<void> } = {};
  const exit = serveExit({
    shutdown: () => started.shutdown?.() ?? Promise.resolve(),
    exit: (code) => process.exit(code),
  });
  const { shutdown } = await startServeForTests({
    ...opts,
    drain: { env: process.env, onDrain: exit.drain },
  });
  started.shutdown = shutdown;
  log.info("serve listening", { socket: socketLabel(opts.socketPath) });

  // Keep the process alive until a signal. A signal always ends in exit 0
  // within SIGNAL_EXIT_BOUND_MS (serve-exit.ts).
  onShutdownSignals((sig) => exit.signal(sig));
  installCrashGuard(exit);

  // Block indefinitely.
  await new Promise<void>(() => {
    /* never resolves; signals exit */
  });
  return 0;
}
