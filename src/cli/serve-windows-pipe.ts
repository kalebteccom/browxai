// Hardened Windows daemon named-pipe listener adapter (RFC 0028 section 5.2).
//
// Wraps `browxai-desktop-helper pipe-listen`, which creates the external daemon
// pipe with `O:<sid>D:P(A;;GA;;;<sid>)`, `PIPE_REJECT_REMOTE_CLIENTS`, and
// `FILE_FLAG_FIRST_PIPE_INSTANCE`, verifies every client's SID, logon session,
// integrity level, and non-sandboxed token posture before reading a byte,
// writes `pipe-endpoint.json` atomically with its own listener PID + creation
// timestamp, and relays each verified client to this daemon over a one-shot
// internal pipe restricted strictly to this daemon's PID.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import {
  buildWindowsDaemonSpawnSpec,
  scrubWindowsChildEnv,
  type WindowsDaemonHandoffInput,
} from "../util/windows-env-handoff.js";
import {
  parseHardenedWindowsPipeName,
  validateWindowsPipePathStrict,
} from "../util/windows-pipe.js";
import { resolveInstalledWindowsPipeHelper } from "../util/windows-pipe-client.js";
import { defaultWindowsPipeEndpointPath } from "../util/windows-pipe-endpoint.js";
import {
  SocketPathError,
  WINDOWS_UNHARDENED_PIPE_REFUSAL,
  type HardenedWindowsPipeListener,
} from "./serve-socket.js";

const DEFAULT_START_TIMEOUT_MS = 5_000;

export type ListenerSpawn = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => ChildProcess;

export interface WindowsNativePipeListenerOptions {
  /** Path to installed `browxai-desktop-helper.exe`. */
  readonly helperBinary: string;
  /** Optional `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` path to publish atomically. */
  readonly endpointFilePath?: string;
  /** Daemon PID pinned by the helper on every internal relay connection. */
  readonly daemonPid?: number;
  /** Timeout waiting for the helper's `listening` event. */
  readonly startTimeoutMs?: number;
  /** Inherited environment (scrubbed before spawn). */
  readonly env?: NodeJS.ProcessEnv;
  /** Invoked when the listener helper exits unexpectedly after startup (fail closed). */
  readonly onUnexpectedExit?: (code: number | null) => void;
  /** Injectable spawn seam for unit tests. */
  readonly spawn?: ListenerSpawn;
  /** Injectable internal relay opener for unit tests. */
  readonly openRelayPipe?: (internalPipe: string) => Duplex;
}

export interface ListenerProcessIdentity {
  readonly pid: number;
  readonly processStartTime: string;
}

type ParsedListenerEvent =
  | {
      readonly event: "listening";
      readonly pipe: string;
      readonly listenerPid?: number;
      readonly processStartTime?: string;
    }
  | { readonly event: "accept"; readonly pipe: string };

function parseListenerEvent(line: string): ParsedListenerEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if ((rec.event !== "listening" && rec.event !== "accept") || typeof rec.pipe !== "string") {
    return null;
  }
  const check = validateWindowsPipePathStrict(rec.pipe);
  if (!check.ok) return null;
  if (rec.event === "listening") {
    const listenerPid =
      typeof rec.listenerPid === "number" &&
      Number.isInteger(rec.listenerPid) &&
      rec.listenerPid > 0
        ? rec.listenerPid
        : undefined;
    const processStartTime =
      typeof rec.processStartTime === "string" && rec.processStartTime.length > 0
        ? rec.processStartTime
        : undefined;
    return { event: "listening", pipe: rec.pipe, listenerPid, processStartTime };
  }
  return { event: "accept", pipe: rec.pipe };
}

function defaultListenerSpawn(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
): ChildProcess {
  return nodeSpawn(binary, [...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

export class WindowsNativePipeListener implements HardenedWindowsPipeListener {
  readonly #opts: WindowsNativePipeListenerOptions;
  #child: ChildProcess | null = null;
  #active = false;
  #closing = false;
  #stdoutBuf = "";
  #identity: ListenerProcessIdentity | null = null;

  constructor(opts: WindowsNativePipeListenerOptions) {
    this.#opts = opts;
  }

  isActive(): boolean {
    return this.#active;
  }

  listenerIdentity(): ListenerProcessIdentity | null {
    return this.#identity;
  }

  start(pipePath: string, onClient: (stream: Duplex) => void): Promise<void> {
    const parsed = parseHardenedWindowsPipeName(pipePath);
    if (!parsed || parsed.role !== "daemon") {
      return Promise.reject(new SocketPathError(WINDOWS_UNHARDENED_PIPE_REFUSAL));
    }
    this.#closing = false;
    const daemonPid = this.#opts.daemonPid ?? process.pid;
    const args = [
      "pipe-listen",
      "--pipe",
      pipePath,
      "--daemon-pid",
      String(daemonPid),
      "--started-at",
      new Date().toISOString(),
    ];
    if (this.#opts.endpointFilePath) {
      args.push("--endpoint-file", this.#opts.endpointFilePath);
    }
    const env = scrubWindowsChildEnv(this.#opts.env ?? process.env);
    const child = (this.#opts.spawn ?? defaultListenerSpawn)(this.#opts.helperBinary, args, env);
    this.#child = child;
    return this.#awaitListening(child, onClient);
  }

  #awaitListening(child: ChildProcess, onClient: (stream: Duplex) => void): Promise<void> {
    const timeoutMs = this.#opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const openRelay = this.#opts.openRelayPipe ?? ((p: string): Duplex => createConnection(p));

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (): void => {
        if (settled) return;
        settled = true;
        this.#active = false;
        clearTimeout(timer);
        this.#killChild();
        reject(new SocketPathError(WINDOWS_UNHARDENED_PIPE_REFUSAL));
      };

      const onStdout = (chunk: Buffer | string): void => {
        this.#stdoutBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let nl = this.#stdoutBuf.indexOf("\n");
        while (nl >= 0) {
          const line = this.#stdoutBuf.slice(0, nl).trim();
          this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
          const ev = parseListenerEvent(line);
          if (ev?.event === "listening" && !settled) {
            settled = true;
            this.#active = true;
            if (ev.listenerPid !== undefined && ev.processStartTime !== undefined) {
              this.#identity = { pid: ev.listenerPid, processStartTime: ev.processStartTime };
            }
            clearTimeout(timer);
            resolve();
          } else if (ev?.event === "accept" && this.#active) {
            onClient(openRelay(ev.pipe));
          }
          nl = this.#stdoutBuf.indexOf("\n");
        }
      };

      const onTerminated = (code: number | null): void => {
        const wasActive = this.#active;
        this.#active = false;
        if (!settled) {
          fail();
          return;
        }
        if (wasActive && !this.#closing) {
          this.#opts.onUnexpectedExit?.(code);
        }
      };

      const timer = setTimeout(fail, timeoutMs);
      child.stdout?.on("data", onStdout);
      child.once("exit", (code) => onTerminated(code));
      child.once("error", () => onTerminated(null));
    });
  }

  #killChild(): void {
    const child = this.#child;
    this.#child = null;
    if (!child) return;
    try {
      if (!child.killed && child.exitCode === null) child.kill();
    } catch {
      /* already exited */
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#active = false;
    const child = this.#child;
    if (child && !child.killed && child.exitCode === null) {
      try {
        child.stdin?.end();
      } catch {
        /* stdin already closed */
      }
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 250);
        child.once("exit", finish);
      });
    }
    this.#killChild();
  }
}

/**
 * Construct the default hardened Windows pipe listener using the installed
 * `browxai-desktop-helper.exe` binary and `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json`.
 * Returns `undefined` when no installed helper binary is present (callers fail closed).
 */
export function createDefaultWindowsPipeListener(
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly onUnexpectedExit?: (code: number | null) => void;
    readonly helperBinary?: string;
  } = {},
): WindowsNativePipeListener | undefined {
  const env = opts.env ?? process.env;
  const helperBinary = opts.helperBinary?.trim() || resolveInstalledWindowsPipeHelper({ env });
  if (!helperBinary) return undefined;
  let endpointFilePath: string | undefined;
  try {
    endpointFilePath = defaultWindowsPipeEndpointPath(env);
  } catch {
    endpointFilePath = undefined;
  }
  return new WindowsNativePipeListener({
    helperBinary,
    endpointFilePath,
    env,
    onUnexpectedExit: opts.onUnexpectedExit,
  });
}

/**
 * Spawn `browxai serve --socket <pipe>` on Windows using the R7/fail-closed
 * scrubbed handoff environment from `buildWindowsDaemonHandoffEnv`.
 */
export function spawnWindowsHardenedDaemon(
  command: string,
  handoff: WindowsDaemonHandoffInput,
  spawnFn: ListenerSpawn = defaultListenerSpawn,
): ChildProcess {
  const spec = buildWindowsDaemonSpawnSpec(handoff);
  return spawnFn(command, spec.args, spec.env);
}
