// `browxai bridge`: an MCP server on standard input and output that relays every message
// to a running `browxai serve --socket` daemon. An MCP client starts its server as a
// child process and talks to it over stdio, so this is how such a client reaches a
// daemon that other clients, the SDK and the shell route share: one session registry,
// one config store, one capability set.
//
// The command starts no server of its own, runs no tool, opens no listener and writes
// nothing to disk. Standard output carries MCP frames and nothing else. Everything for a
// person goes to standard error, and no frame, tool argument or variable value is ever
// written there.

import type { Readable, Writable } from "node:stream";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { connectOwnSocket, SocketGuardError } from "../transport/socket-guard.js";
import { ListingTrimTransport } from "../transport/listing-trim.js";
import { MAX_SOCKET_MESSAGE_BYTES, SocketTransport } from "../transport/socket-transport.js";
import { log } from "../util/logging.js";
import { isProfileToolEntry } from "../util/tool-compact.js";
import { isCompactProfile, isCoreSetProfile, type ToolProfile } from "../util/tool-profile.js";
import { BridgeRelay, RelayFatalError, type DaemonLink } from "./bridge-relay.js";
import {
  agentStarter,
  runningAppLauncher,
  type AgentStarter,
  type LauncherRunner,
} from "./bridge-start.js";
import { parseBridgeArgs, SOCKET_ENV, TOOL_PROFILE_ENV } from "./shell-args.js";
import {
  appNotRunningMessage,
  isSetupCompleted,
  noSocketMessage,
  socketPathOf,
  unsafeSocketMessage,
} from "./shell-connect.js";
import { EXIT } from "./shell-result.js";

/** Printed for `browxai bridge --help` (exit 0, from `cli.ts`) and to standard error
 *  when the arguments are wrong (exit 2). */
export const BRIDGE_USAGE =
  "usage: browxai bridge [--socket PATH] [--connect-timeout MS]\n" +
  "                      [--tool-profile PROFILE] [--start] [--verbose]\n" +
  "  An MCP server on standard input and output that relays every message to a\n" +
  "  running `browxai serve --socket` daemon. Use it as the command of an MCP\n" +
  "  client's server entry, so the client drives the daemon's sessions and\n" +
  "  several clients share one daemon. It starts no server and runs no tool:\n" +
  "  the daemon's tools, capabilities and settings apply. BROWX_* settings in\n" +
  "  the client's entry, other than BROWX_SOCKET and BROWX_TOOL_PROFILE, do\n" +
  "  nothing.\n" +
  "\n" +
  "  --socket PATH           the daemon's socket, or set BROWX_SOCKET. No default,\n" +
  "                          and nothing is searched for. The socket must be owned\n" +
  "                          by you and closed to other users.\n" +
  "  --connect-timeout MS    how long to wait at start for the daemon to answer\n" +
  "                          (default 15000, 0 tries once)\n" +
  "  --tool-profile PROFILE  project the daemon's tools/list for this client\n" +
  "                          (full, core, or agy-compact), or set\n" +
  "                          BROWX_TOOL_PROFILE. Never adds tools the daemon\n" +
  "                          omitted.\n" +
  "  --start                 from the Browxai app only: when no daemon answers,\n" +
  "                          ask the app's launcher once to start its login\n" +
  "                          agent. It starts an agent that is registered and\n" +
  "                          allowed to run, and registers nothing. Anywhere\n" +
  "                          else it is a usage error.\n" +
  "  --verbose               show socket paths and raw errors when connect fails\n" +
  "\n" +
  "  If the daemon stops, open calls get an error and the bridge connects again\n" +
  "  when it is back. Sessions of a restarted daemon are gone.\n" +
  "\n" +
  "  Exit codes: 0 the client closed or the bridge was stopped, 1 internal error\n" +
  "  or a line from the client over 32 MiB, 2 usage, 3 daemon unreachable, the\n" +
  "  socket is not yours, or a restarted daemon negotiated different terms.\n" +
  "\n" +
  "  Examples:\n" +
  "    browxai bridge --socket /tmp/b.sock             # macOS, Linux\n" +
  "    Windows: not available yet. serve is refused there until a signed\n" +
  "    helper release is pinned.\n";

/** How often the socket is tried while waiting for the daemon at start. */
const CONNECT_RETRY_MS = 250;
/** How long responses on their way get to reach the client after it closes its input. */
const DRAIN_MS = 2_000;
/** Room in the client-side read buffer past the longest line, for the chunk that
 *  arrives while a full line is still buffered. */
const CLIENT_BUFFER_SLACK_BYTES = 1024 * 1024;

/** What the command touches of the outside world, so a test can supply its own. */
export interface BridgeIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin: Readable & { isTTY?: boolean };
  readonly stdout: Writable;
  /** Write one line for a person to standard error. */
  readonly stderr: (text: string) => void;
  /** Call `stop` when the process is told to stop (SIGTERM, SIGINT, and
   *  SIGBREAK on Windows). */
  readonly onStop: (stop: () => void) => void;
  /** Open a checked connection to the daemon's socket. */
  readonly connect?: (path: string) => Promise<DaemonLink>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** The launcher of the Browxai app this process runs from, or undefined outside it. */
  readonly appLauncher?: () => string | undefined;
  /** Run the launcher. Used by `--start` only. */
  readonly runLauncher?: LauncherRunner;
  /** Language for human-facing error lines. Defaults to English. */
  readonly lang?: Lang;
  /** True when this user's setup record carries `completedOnce`. */
  readonly setupCompleted?: () => boolean;
  /** The host platform. Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/** Call `stop` once on SIGTERM or SIGINT, and on Windows also on SIGBREAK,
 *  which Ctrl+Break and a console close send to a Node process there. */
export function registerBridgeStopSignals(
  stop: () => void,
  platform: NodeJS.Platform = process.platform,
  target: Pick<NodeJS.Process, "once"> = process,
): void {
  target.once("SIGTERM", stop);
  target.once("SIGINT", stop);
  if (platform === "win32") target.once("SIGBREAK", stop);
}

export function processBridgeIo(lang?: Lang): BridgeIo {
  return {
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: (text) => void process.stderr.write(text),
    onStop: (stop) => registerBridgeStopSignals(stop),
    platform: process.platform,
    ...(lang !== undefined ? { lang } : {}),
    setupCompleted: () => isSetupCompleted(),
  };
}

/** Connect to the daemon at `path`, after the owner check, as a relay link. */
export async function openDaemonLink(path: string): Promise<DaemonLink> {
  const socket = await connectOwnSocket(path);
  return {
    transport: new SocketTransport(socket),
    pause: () => void socket.pause(),
    resume: () => void socket.resume(),
  };
}

/** The `BROWX_*` settings in the environment that a bridge ignores, by name.
 *  Windows environment names are case-insensitive, so there `browx_workspace`
 *  counts as `BROWX_WORKSPACE`. */
export function ignoredSettings(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return Object.keys(env)
    .filter((name) => {
      if (env[name] === undefined) return false;
      const key = platform === "win32" ? name.toUpperCase() : name;
      return key.startsWith("BROWX_") && key !== SOCKET_ENV && key !== TOOL_PROFILE_ENV;
    })
    .sort();
}

const errnoOf = (err: unknown): string | undefined =>
  err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;

type FirstLink =
  { readonly link: DaemonLink } | { readonly code: number; readonly message?: string };

/** Try the socket every 250 ms until a daemon answers, the time runs out, or the
 *  process is told to stop. A socket that fails the owner check ends the wait at once. */
async function waitForDaemon(
  path: string,
  timeoutMs: number,
  io: BridgeIo,
  stopped: () => boolean,
  starter: AgentStarter | undefined,
  opts: { readonly launcher: string | undefined; readonly verbose: boolean },
): Promise<FirstLink> {
  const connect = io.connect ?? openDaemonLink;
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = io.now ?? Date.now;
  const deadline = now() + timeoutMs;
  let lastErrno: string | undefined;
  let last = "nothing is there";
  // cap: ends at `deadline`; every pass that fails waits CONNECT_RETRY_MS.
  for (;;) {
    try {
      return { link: await connect(path) };
    } catch (err) {
      if (err instanceof SocketGuardError) {
        const msg = unsafeSocketMessage(err, { lang: io.lang, verbose: opts.verbose });
        return { code: EXIT.unreachable, message: `browxai bridge: ${msg}\n` };
      }
      lastErrno = errnoOf(err);
      last = lastErrno === "ENOENT" ? "nothing is there" : (lastErrno ?? "it did not open");
    }
    if (stopped()) return { code: EXIT.ok };
    await starter?.ask();
    if (now() + CONNECT_RETRY_MS > deadline) break;
    await sleep(CONNECT_RETRY_MS);
    if (stopped()) return { code: EXIT.ok };
  }
  const findingCode: "service.not-running" | "service.not-answering" =
    lastErrno === undefined || lastErrno === "ENOENT" || lastErrno === "ECONNREFUSED"
      ? "service.not-running"
      : "service.not-answering";
  const lang = io.lang ?? DEFAULT_LANG;
  if (opts.launcher !== undefined) {
    const detail = `socket ${path}, waited ${timeoutMs} ms (${last}); check "${opts.launcher}" login-item status`;
    const body = appNotRunningMessage({
      lang,
      setupCompleted: io.setupCompleted?.(),
      findingCode,
      verbose: opts.verbose,
      detail,
    });
    return { code: EXIT.unreachable, message: `browxai bridge: ${body}\n` };
  }
  const { t } = createTranslator(lang);
  const base = t("errors.bridge.no-daemon", {
    command: `browxai serve --socket ${path}`,
    code: findingCode,
  });
  const detail = opts.verbose
    ? `\n  details: socket ${path}, waited ${timeoutMs} ms (${last})`
    : "";
  return { code: EXIT.unreachable, message: `browxai bridge: ${base}${detail}\n` };
}

const START_OUTSIDE_APP =
  "--start works only when browxai runs from the Browxai app, which has a login agent to start. " +
  "Start a daemon yourself with `browxai serve --socket PATH`.";

const TTY_HINT =
  "browxai bridge: this is an MCP server on stdio. It waits for an MCP client to connect, so there is nothing to type here.\n" +
  '  Add it to your client\'s MCP config (command: "browxai", arguments: "bridge"). Ctrl+C quits.\n';

/** Say what a person starting the bridge needs to know, on standard error. */
function announce(io: BridgeIo): void {
  const ignored = ignoredSettings(io.env, io.platform);
  if (ignored.length > 0) {
    io.stderr(
      `browxai bridge: ignoring ${ignored.join(", ")}. The bridge starts no server, so the daemon's own settings apply.\n`,
    );
  }
  if (io.stdin.isTTY) io.stderr(TTY_HINT);
}

/** Stdio MCP transport for `browxai bridge`. Unlike the SDK's `StdioServerTransport`,
 *  a `send()` waiting for `drain` settles with an error when stdout emits `error` or
 *  `close`, is already destroyed/ended, or when the transport closes, and `close()`
 *  idempotently removes only this transport's own stdin/stdout listeners. */
export class BridgeStdioTransport implements Transport {
  private readonly _stdin: Readable;
  private readonly _stdout: Writable;
  private readonly _readBuffer: ReadBuffer;
  private readonly _pendingSendCancel = new Set<() => void>();
  private _started = false;
  private _closed = false;
  private _stdoutBroken = false;

  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: (message: JSONRPCMessage) => void;

  constructor(stdin: Readable, stdout: Writable, options?: { maxBufferSize?: number }) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._readBuffer = new ReadBuffer({ maxBufferSize: options?.maxBufferSize });
  }

  public start(): Promise<void> {
    if (this._started) {
      return Promise.reject(new Error("BridgeStdioTransport already started"));
    }
    if (this._closed) return Promise.resolve();
    this._started = true;
    this._stdin.on("data", this._onData);
    this._stdin.on("error", this._onError);
    return Promise.resolve();
  }

  public send(message: JSONRPCMessage): Promise<void> {
    if (this._closed) {
      return Promise.reject(new Error("BridgeStdioTransport: send after close"));
    }
    if (this._stdoutBroken || this._stdout.destroyed || this._stdout.writableEnded) {
      this._stdoutBroken = true;
      return Promise.reject(new Error("BridgeStdioTransport: stdout is closed"));
    }
    let json: string;
    try {
      json = serializeMessage(message);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        this._stdout.off("drain", onDrain);
        this._stdout.off("error", onError);
        this._stdout.off("close", onClose);
        this._pendingSendCancel.delete(onCancel);
      };
      const settleResolve = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const settleReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        this._stdoutBroken = true;
        cleanup();
        reject(err);
      };
      const onDrain = (): void => settleResolve();
      const onError = (err: Error): void => settleReject(err);
      const onClose = (): void =>
        settleReject(new Error("BridgeStdioTransport: stdout closed before drain"));
      const onCancel = (): void =>
        settleReject(new Error("BridgeStdioTransport: closed while waiting for drain"));

      this._stdout.once("error", onError);
      this._stdout.once("close", onClose);
      this._pendingSendCancel.add(onCancel);

      let ok: boolean;
      try {
        ok = this._stdout.write(json, (err) => {
          if (!err) return;
          this._stdoutBroken = true;
          settleReject(err);
        });
      } catch (err) {
        settleReject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (settled) return;
      if (ok) {
        settleResolve();
        return;
      }
      if (this._stdout.destroyed || this._stdout.writableEnded) {
        settleReject(new Error("BridgeStdioTransport: stdout closed before drain"));
        return;
      }
      this._stdout.once("drain", onDrain);
    });
  }

  public close(): Promise<void> {
    if (this._closed) return Promise.resolve();
    this._closed = true;
    this._stdin.off("data", this._onData);
    this._stdin.off("error", this._onError);
    if (this._started && this._stdin.listenerCount("data") === 0) {
      this._stdin.pause();
    }
    this._readBuffer.clear();
    for (const cancel of [...this._pendingSendCancel]) cancel();
    this.onclose?.();
    return Promise.resolve();
  }

  private _onData = (chunk: Buffer | string): void => {
    if (this._closed) return;
    try {
      this._readBuffer.append(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      this._processReadBuffer();
    } catch (err) {
      this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      void this.close().catch(() => undefined);
    }
  };

  private _onError = (err: Error): void => {
    if (this._closed) return;
    this.onerror?.(err);
  };

  private _processReadBuffer(): void {
    // cap: ends when the buffer has no more complete lines or the transport closes.
    while (!this._closed) {
      try {
        const message = this._readBuffer.readMessage();
        if (message === null) break;
        this.onmessage?.(message);
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }
}

/** Relay between the client on stdio and the daemon until one side ends it. */
async function relay(
  path: string,
  first: DaemonLink,
  io: BridgeIo,
  starter: AgentStarter | undefined,
  verbose: boolean,
  toolProfile: ToolProfile | undefined,
): Promise<number> {
  const connect = io.connect ?? openDaemonLink;
  const stdio = new BridgeStdioTransport(io.stdin, io.stdout, {
    maxBufferSize: MAX_SOCKET_MESSAGE_BYTES + CLIENT_BUFFER_SLACK_BYTES,
  });
  const client =
    toolProfile !== undefined && isCoreSetProfile(toolProfile)
      ? new ListingTrimTransport(
          stdio,
          (_name, tool) => isProfileToolEntry(tool, toolProfile),
          isCompactProfile(toolProfile) ? { compact: true, stripMeta: true } : undefined,
        )
      : stdio;
  const bridge = new BridgeRelay({
    client,
    clientFlow: { pause: () => void io.stdin.pause(), resume: () => void io.stdin.resume() },
    openDaemon: async () => {
      let link: DaemonLink;
      try {
        link = await connect(path);
      } catch (err) {
        if (err instanceof SocketGuardError) {
          const msg = unsafeSocketMessage(err, { lang: io.lang, verbose });
          throw new RelayFatalError(`browxai bridge: ${msg}`);
        }
        // The daemon is not back. With `--start` the launcher is asked once per loss.
        await starter?.ask();
        throw err;
      }
      starter?.reset();
      return link;
    },
    log: (message, fields) => log.info(`bridge: ${message}`, fields),
    sleep: io.sleep,
    clientLineLimit: "32 MiB",
  });
  // The stdio transport does not watch for the end of input.
  const inputEnded = (): void => void bridge.drain(DRAIN_MS);
  const onStdoutError = (): void => void bridge.close();
  io.stdin.once("end", inputEnded);
  io.stdin.once("close", inputEnded);
  // A failed write to standard output means the client is gone.
  io.stdout.on("error", onStdoutError);
  io.onStop(() => void bridge.close());
  try {
    await bridge.start(first);
    const end = await bridge.done;
    if (end.message !== undefined) io.stderr(`${end.message}\n`);
    return end.code;
  } finally {
    io.stdin.off("end", inputEnded);
    io.stdin.off("close", inputEnded);
    io.stdout.off("error", onStdoutError);
    await stdio.close().catch(() => undefined);
  }
}

/** The handler for `browxai bridge`. Returns the exit code. */
export async function runBridge(rest: string[], io: BridgeIo = processBridgeIo()): Promise<number> {
  const parsed = parseBridgeArgs(rest, io.env);
  if (!parsed.ok) {
    io.stderr(`browxai bridge: ${parsed.message}\n${BRIDGE_USAGE}`);
    return EXIT.usage;
  }
  const launcher = (io.appLauncher ?? runningAppLauncher)();
  let starter: AgentStarter | undefined;
  if (parsed.value.start) {
    if (launcher === undefined) {
      io.stderr(`browxai bridge: ${START_OUTSIDE_APP}\n${BRIDGE_USAGE}`);
      return EXIT.usage;
    }
    starter = agentStarter(launcher, io.stderr, io.runLauncher);
  }
  if (parsed.value.socket === undefined) {
    const message = noSocketMessage({
      lang: io.lang,
      verbose: parsed.value.verbose,
      appInstalled: launcher !== undefined,
      setupCompleted: launcher !== undefined ? io.setupCompleted?.() : undefined,
    });
    io.stderr(`browxai bridge: ${message}\n`);
    return EXIT.unreachable;
  }
  let path: string;
  try {
    path = socketPathOf(parsed.value.socket);
  } catch (err) {
    io.stderr(`browxai bridge: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.unreachable;
  }
  announce(io);
  let stopped = false;
  io.onStop(() => (stopped = true));
  const first = await waitForDaemon(
    path,
    parsed.value.connectTimeoutMs,
    io,
    () => stopped,
    starter,
    { launcher, verbose: parsed.value.verbose },
  );
  if (!("link" in first)) {
    if (first.message !== undefined) io.stderr(first.message);
    return first.code;
  }
  starter?.reset();
  log.info("bridge: connected to the daemon", { socket: path });
  return relay(path, first.link, io, starter, parsed.value.verbose, parsed.value.toolProfile);
}
