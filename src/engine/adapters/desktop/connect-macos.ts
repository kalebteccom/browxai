// macOS desktop helper connector (RFC 0016 section 5).
//
// Connects to the Browxai Desktop Helper Unix domain socket under
// ~/Library/Application Support/Browxai/run/desktop-helper.sock (or the
// override in BROWX_DESKTOP_HELPER_SOCKET). Refuses cleanly with
// `macos-app-helper-missing` when no helper is listening at that path.
//
// With `autoStart` (a macos-app session passes it) and the default socket path,
// a missing or refusing socket starts the signed helper bundle once, then retries
// the connection for a bounded wait. It never starts the helper while the
// operator Stop marker (`desktop-helper.stopped`, next to the socket) exists, and
// refuses with `desktop-stopped-by-operator` then. Starts are spaced at least
// `cooldownMs` apart across every session in the process, so a helper that dies
// at start cannot be relaunched in a tight loop.

import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DesktopDriver } from "../../desktop-types.js";
import { DesktopHelperClient, type DesktopClientOptions } from "./desktop-client.js";
import { DESKTOP_CODES, DesktopError } from "./desktop-errors.js";
import type { DesktopTransport } from "./desktop-protocol.js";
import { connectDesktopSocket, type ConnectSocketOptions } from "./desktop-socket-transport.js";

/** Env var that overrides the macOS helper socket path (tests and manual verification). */
export const MACOS_HELPER_SOCKET_ENV = "BROWX_DESKTOP_HELPER_SOCKET";

/** Default socket path for the signed Browxai Desktop Helper on macOS. */
export function defaultMacosHelperSocketPath(home: string = homedir()): string {
  return join(home, "Library", "Application Support", "Browxai", "run", "desktop-helper.sock");
}

/** Resolved macOS helper socket path: BROWX_DESKTOP_HELPER_SOCKET or the default. */
export function macosHelperSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env[MACOS_HELPER_SOCKET_ENV]?.trim();
  return override || defaultMacosHelperSocketPath(home);
}

/** File name of the operator Stop marker the Browxai.app Stop helper action writes. */
export const MACOS_HELPER_STOP_MARKER = "desktop-helper.stopped";

/** The Stop marker sits in the socket's own directory. */
export function macosHelperStopMarkerPath(socketPath: string): string {
  return join(dirname(socketPath), MACOS_HELPER_STOP_MARKER);
}

/** Process-wide start throttle, shared by every session unless a test passes its own. */
export interface MacosAutoStartState {
  /** When the last start began. Starts are at least `cooldownMs` apart. */
  lastStartAt?: number;
  /** The start running now; concurrent sessions share its outcome. */
  inFlight?: Promise<void>;
  /** Why the last start failed, kept for its cooldown so callers fail fast. */
  lastFailureReason?: string;
}

/** How a macos-app session starts the helper when its socket is gone. */
export interface MacosHelperAutoStart {
  /** Verify the signed helper bundle and start it. Rejects with why it could not. */
  launch: () => Promise<void>;
  /** True while the operator Stop marker exists at `markerPath`. */
  stopped: (markerPath: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Total wait for the socket after a start. Default 8,000 ms. */
  waitMs?: number;
  /** Gap between connection retries. Default 250 ms. */
  pollMs?: number;
  /** Minimum gap between two starts. Default 10,000 ms. */
  cooldownMs?: number;
  state?: MacosAutoStartState;
}

export const MACOS_AUTOSTART_DEFAULTS = { waitMs: 8_000, pollMs: 250, cooldownMs: 10_000 } as const;

const sharedAutoStartState: MacosAutoStartState = {};

export interface ConnectMacosOptions extends ConnectSocketOptions {
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  client?: DesktopClientOptions;
  /** Start the signed helper when the default socket is missing. Off unless passed. */
  autoStart?: MacosHelperAutoStart;
  /** Socket connector seam for tests. */
  connectSocket?: (socketPath: string, opts: ConnectSocketOptions) => Promise<DesktopTransport>;
}

const MISSING_HINT =
  "the macos-app engine reaches macOS through the Browxai Desktop Helper inside Browxai.app, " +
  "and nothing answered on its socket. Install and start Browxai.app (an npm install never " +
  "carries the helper), then run `browxai desktop permissions`.";

function isMissingSocketError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK";
}

function isPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

function helperMissing(detail: string): DesktopError {
  return new DesktopError("macos-app-helper-missing", `${MISSING_HINT} ${detail}`.trimEnd());
}

function operatorStopped(markerPath: string): DesktopError {
  return new DesktopError(
    DESKTOP_CODES.stopped,
    "the operator stopped Browxai Desktop Helper, so a session does not start it. " +
      `Start it again from Browxai.app (Start helper), which removes ${markerPath}.`,
  );
}

type Attempt = { driver: DesktopDriver } | { missing: true };

async function attempt(socketPath: string, opts: ConnectMacosOptions): Promise<Attempt> {
  const connect = opts.connectSocket ?? connectDesktopSocket;
  try {
    const transport = await connect(socketPath, opts);
    return { driver: new DesktopHelperClient(transport, opts.client) };
  } catch (err) {
    if (err instanceof DesktopError) throw err;
    if (isMissingSocketError(err)) return { missing: true };
    if (isPermissionError(err)) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new DesktopError(
        "macos-app-helper-missing",
        `permission denied (${code}) connecting to the Browxai Desktop Helper socket at ${socketPath}. ` +
          `Check socket and parent directory ownership and permissions (expected current user, mode 0600 on socket and 0700 on directory). ` +
          `(${err instanceof Error ? err.message : String(err)})`,
      );
    }
    throw helperMissing(`(${err instanceof Error ? err.message : String(err)})`);
  }
}

async function startAndConnect(
  socketPath: string,
  opts: ConnectMacosOptions,
  auto: MacosHelperAutoStart,
): Promise<DesktopDriver> {
  const markerPath = macosHelperStopMarkerPath(socketPath);
  if (await auto.stopped(markerPath)) throw operatorStopped(markerPath);
  const now = auto.now ?? Date.now;
  const sleep = auto.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = auto.waitMs ?? MACOS_AUTOSTART_DEFAULTS.waitMs;
  const pollMs = Math.max(1, auto.pollMs ?? MACOS_AUTOSTART_DEFAULTS.pollMs);
  const cooldownMs = auto.cooldownMs ?? MACOS_AUTOSTART_DEFAULTS.cooldownMs;
  const state = auto.state ?? sharedAutoStartState;

  const refused = (reason: string) =>
    helperMissing(`Auto-start refused: ${reason}. (${socketPath})`);
  const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const startedAt = now();
  if (state.inFlight) {
    // Another session is starting it: share that outcome, start nothing more.
    try {
      await state.inFlight;
    } catch (err) {
      throw refused(reasonOf(err));
    }
  } else if (state.lastStartAt === undefined || startedAt - state.lastStartAt >= cooldownMs) {
    // Claim the slot with no await in between, so concurrent sessions start it once.
    state.lastStartAt = startedAt;
    state.lastFailureReason = undefined;
    const run = auto.launch();
    state.inFlight = run;
    try {
      await run;
    } catch (err) {
      state.lastFailureReason = reasonOf(err);
      throw refused(state.lastFailureReason);
    } finally {
      state.inFlight = undefined;
    }
  } else if (state.lastFailureReason !== undefined) {
    // Inside the cooldown after a failed start: no socket to wait for.
    throw refused(state.lastFailureReason);
  }

  // cap: waitMs / pollMs retries; each pass sleeps pollMs before it tries again.
  const deadline = now() + waitMs;
  while (now() < deadline) {
    await sleep(pollMs);
    if (await auto.stopped(markerPath)) throw operatorStopped(markerPath);
    const next = await attempt(socketPath, opts);
    if ("driver" in next) return next.driver;
  }
  throw helperMissing(
    `Browxai Desktop Helper did not answer within ${Math.round(waitMs / 1000)} s of a start. (${socketPath})`,
  );
}

/** Connect to the macOS desktop helper socket and return a `DesktopDriver`. */
export async function connectMacosHelper(opts: ConnectMacosOptions = {}): Promise<DesktopDriver> {
  const socketPath = opts.socketPath ?? macosHelperSocketPath(opts.env, opts.home);
  const defaultSocket = defaultMacosHelperSocketPath(opts.home);
  const first = await attempt(socketPath, opts);
  if ("driver" in first) {
    if (opts.autoStart && socketPath === defaultSocket) {
      const state = opts.autoStart.state ?? sharedAutoStartState;
      state.lastFailureReason = undefined;
    }
    return first.driver;
  }
  // A started helper binds only the default path, so an override never auto-starts.
  if (opts.autoStart && socketPath === defaultSocket) {
    return startAndConnect(socketPath, opts, opts.autoStart);
  }
  const overrideNote =
    Boolean(opts.autoStart) && opts.socketPath === undefined && socketPath !== defaultSocket
      ? ` (${MACOS_HELPER_SOCKET_ENV} is set, so auto-start is disabled)`
      : "";
  throw helperMissing(`(${socketPath})${overrideNote}`);
}
