// Hardened Windows named-pipe client connector for Node (RFC 0028 section 5.2).
//
// Node's built-in `net.createConnection` cannot pass
// `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` or call
// `GetNamedPipeServerProcessId` before transmitting bytes. This connector
// verifies the digest-pinned native Rust helper (`browxai-desktop-helper.exe`),
// stages the verified bytes into a per-run private directory and re-hashes the
// staged copy before spawning (defeating verify-then-spawn TOCTOU), waits for
// the helper's `verified` signal (confirming server PID, process creation time,
// logon session, user SID, integrity level, and non-sandboxed token posture
// before any byte leaves Node), and returns a standard Node `Duplex` stream.
//
// SECURITY: Never reads environment variables (`BROWX_DESKTOP_HELPER_PATH` or
// `LOCALAPPDATA`) to choose the verifier binary, and NEVER skips digest pin
// verification even when `helperBinary` is explicitly provided.

import {
  execFile as nodeExecFile,
  execFileSync as nodeExecFileSync,
  spawn as nodeSpawn,
  type ChildProcess,
} from "node:child_process";
import { Duplex } from "node:stream";
import {
  killChildAndCleanup,
  scrubWindowsHelperChildEnv,
  validateWindowsPipePathStrict,
} from "./windows-pipe.js";
export { killChildAndCleanup };
import {
  defaultWindowsPipeEndpointPath,
  isValidProcessStartTime,
  parsePipeEndpointJson,
  type PipeEndpointRecord,
} from "./windows-pipe-endpoint.js";
import {
  resolveAndStageHelperBinary,
  type WindowsPipeHelperPin,
} from "./windows-pipe-client-helpers.js";
export {
  hasNoSymlinkInInstallChain,
  isValidWindowsPipeHelperPin,
  PACKAGED_WINDOWS_HELPER_REL_PATH,
  resolveInstalledWindowsPipeHelper,
  stageVerifiedHelperBinarySync,
  verifyHelperPinSync,
  WINDOWS_PIPE_HELPER_PIN,
  type StagedHelperBinary,
  type WindowsPipeHelperPin,
} from "./windows-pipe-client-helpers.js";

/** Marker written to stderr by `browxai-desktop-helper pipe-connect` after server SID verification. */
export const WINDOWS_PIPE_VERIFIED_MARKER = "browxai-pipe-connect: verified";

/** Value-free refusal message when no verified Windows pipe client connector is configured. */
export const WINDOWS_PIPE_CLIENT_UNAVAILABLE =
  "refusing to connect to Windows named pipe without verified server SID client connector";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
/** How long the helper may stay after this side ended its writes. A named pipe has
 *  no half-close, so the server cannot see that end and may never close. */
export const PIPE_CLOSE_GRACE_MS = 2_000;
const MAX_TIMER_MS = 0x7fff_ffff;

function normalizeTimeoutMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_CONNECT_TIMEOUT_MS;
  if (raw < 1) return 1;
  return Math.min(Math.floor(raw), MAX_TIMER_MS);
}

export type PipeConnectorSpawn = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => ChildProcess;

export interface WindowsPipeClientOptions {
  /** Verified helper binary path (explicit DI for pinned callers or tests; NEVER skips pin verification). */
  readonly helperBinary?: string;
  /** Required SHA-256 + byte-length pin override (defaults to `WINDOWS_PIPE_HELPER_PIN`; null fails closed). */
  readonly expectedPin?: WindowsPipeHelperPin | null;
  /** True only when `helperBinary` was already staged into a per-run private directory by the caller. */
  readonly alreadyStaged?: boolean;
  /** Optional listener PID pinned from `pipe-endpoint.json`. */
  readonly expectedServerPid?: number;
  /** Optional listener process creation time (u64 100ns ticks) pinned from `pipe-endpoint.json`. */
  readonly expectedServerStartTime?: string;
  /** Timeout in ms waiting for server SID verification. */
  readonly timeoutMs?: number;
  /** Inherited environment (scrubbed before spawn). */
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable spawn seam for cross-platform unit tests. */
  readonly spawn?: PipeConnectorSpawn;
}

class VerifiedHelperPipeStream extends Duplex {
  readonly #child: ChildProcess;
  readonly #cleanup: (() => void) | undefined;
  #ended = false;
  #cleaned = false;
  #exited = false;
  #graceTimer: NodeJS.Timeout | undefined;

  constructor(child: ChildProcess, cleanup?: () => void) {
    super();
    this.#child = child;
    this.#cleanup = cleanup;
    const finishRead = (): void => {
      if (this.#ended) return;
      this.#ended = true;
      this.push(null);
    };
    const runCleanup = (): void => {
      if (this.#cleaned) return;
      this.#cleaned = true;
      try {
        this.#cleanup?.();
      } catch {
        /* best-effort temp staging cleanup */
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) child.stdout?.pause();
    });
    child.stdout?.on("end", finishRead);
    // A helper that dies mid-write also emits EPIPE on its stdin. The write callback
    // carries the error; with no listener the event would end this process.
    child.stdin?.on("error", () => undefined);
    // Output the helper wrote before it exited can still be in the pipe, so the read
    // side ends with stdout.
    child.on("exit", () => {
      this.#exited = true;
      if (!this.writableEnded) this.end();
    });
    child.on("close", () => {
      finishRead();
      if (!this.writableEnded) this.end();
      runCleanup();
    });
    child.on("error", (err) => {
      runCleanup();
      if (!this.destroyed) this.destroy(err);
    });
  }

  override _read(): void {
    this.#child.stdout?.resume();
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const stdin = this.#child.stdin;
    if (!stdin || stdin.destroyed) {
      callback(new Error("verified Windows pipe helper stdin is closed"));
      return;
    }
    try {
      stdin.write(chunk, encoding, callback);
    } catch (err) {
      const writeErr = err instanceof Error ? err : new Error(String(err));
      callback(writeErr);
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    const stdin = this.#child.stdin;
    const flushed = (): void => {
      if (!this.#exited && !this.destroyed) {
        this.#graceTimer = setTimeout(() => this.destroy(), PIPE_CLOSE_GRACE_MS);
        this.#graceTimer.unref?.();
      }
      callback();
    };
    if (stdin && !stdin.destroyed) stdin.end(flushed);
    else flushed();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.#graceTimer);
    const onceCleanup = (): void => {
      if (this.#cleaned) return;
      this.#cleaned = true;
      this.#cleanup?.();
    };
    killChildAndCleanup(this.#child, onceCleanup);
    callback(error);
  }
}

function defaultConnectorSpawn(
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

/**
 * Connect to a Windows named pipe through the digest-pinned, staged native
 * `pipe-connect` helper, enforcing `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`
 * and server PID/creation-time/session/SID/IL verification before returning a
 * Duplex stream. Fails closed when no digest-pinned helper binary is available.
 */
export function connectVerifiedWindowsPipe(
  pipePath: string,
  opts: WindowsPipeClientOptions = {},
): Promise<Duplex> {
  const check = validateWindowsPipePathStrict(pipePath);
  if (!check.ok) {
    return Promise.reject(new Error(`refusing to connect: ${check.reason}`));
  }
  const staged = resolveAndStageHelperBinary(opts);
  if (!staged) {
    return Promise.reject(new Error(WINDOWS_PIPE_CLIENT_UNAVAILABLE));
  }
  const args = ["pipe-connect", "--pipe", pipePath];
  if (opts.expectedServerPid !== undefined) {
    if (
      typeof opts.expectedServerPid !== "number" ||
      !Number.isInteger(opts.expectedServerPid) ||
      opts.expectedServerPid < 1 ||
      opts.expectedServerPid > 0xffff_ffff
    ) {
      staged.cleanup();
      return Promise.reject(
        new Error("expectedServerPid must be a positive 32-bit integer (1..4294967295)"),
      );
    }
    args.push("--expected-pid", String(opts.expectedServerPid));
  }
  if (opts.expectedServerStartTime !== undefined) {
    if (!isValidProcessStartTime(opts.expectedServerStartTime)) {
      staged.cleanup();
      return Promise.reject(
        new Error("expectedServerStartTime must be a positive u64 decimal string"),
      );
    }
    args.push("--expected-start-time", opts.expectedServerStartTime);
  }
  const childEnv = scrubWindowsHelperChildEnv(opts.env ?? process.env);
  let child: ChildProcess;
  try {
    child = (opts.spawn ?? defaultConnectorSpawn)(staged.path, args, childEnv);
  } catch (err) {
    staged.cleanup();
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  const timeoutMs = normalizeTimeoutMs(opts.timeoutMs);

  return waitForVerifiedHelper(child, timeoutMs, staged.cleanup);
}

export interface ReadEndpointHelperOptions {
  readonly helperBinary?: string;
  readonly expectedPin?: WindowsPipeHelperPin | null;
  readonly alreadyStaged?: boolean;
  readonly endpointPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly execSync?: (
    binary: string,
    args: readonly string[],
    env: Record<string, string>,
  ) => string;
  readonly execAsync?: (
    binary: string,
    args: readonly string[],
    env: Record<string, string>,
  ) => Promise<string>;
}

function buildReadEndpointArgs(opts: ReadEndpointHelperOptions): string[] {
  const args = ["pipe-read-endpoint"];
  const epPath =
    opts.endpointPath?.trim() ??
    (() => {
      try {
        return defaultWindowsPipeEndpointPath(opts.env ?? process.env);
      } catch {
        return undefined;
      }
    })();
  if (epPath) args.push("--path", epPath);
  return args;
}

/**
 * Synchronously read and validate `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json`
 * via the digest-pinned, staged `browxai-desktop-helper pipe-read-endpoint`.
 * Returns `undefined` when absent, stale, or unverified.
 */
export function readVerifiedWindowsPipeEndpointSync(
  opts: ReadEndpointHelperOptions = {},
): PipeEndpointRecord | undefined {
  const staged = resolveAndStageHelperBinary(opts);
  if (!staged) return undefined;
  const args = buildReadEndpointArgs(opts);
  const env = scrubWindowsHelperChildEnv(opts.env ?? process.env);
  try {
    const out = opts.execSync
      ? opts.execSync(staged.path, args, env)
      : nodeExecFileSync(staged.path, args, {
          env,
          encoding: "utf8",
          timeout: normalizeTimeoutMs(opts.timeoutMs),
          maxBuffer: 16_384,
          windowsHide: true,
        });
    return parsePipeEndpointJson(out.trim());
  } catch {
    return undefined;
  } finally {
    staged.cleanup();
  }
}

/** Async counterpart to {@link readVerifiedWindowsPipeEndpointSync}. */
export async function readVerifiedWindowsPipeEndpoint(
  opts: ReadEndpointHelperOptions = {},
): Promise<PipeEndpointRecord | undefined> {
  const staged = resolveAndStageHelperBinary(opts);
  if (!staged) return undefined;
  const args = buildReadEndpointArgs(opts);
  const env = scrubWindowsHelperChildEnv(opts.env ?? process.env);
  try {
    const out = opts.execAsync
      ? await opts.execAsync(staged.path, args, env)
      : await new Promise<string>((resolveOut, rejectOut) => {
          nodeExecFile(
            staged.path,
            args,
            {
              env,
              encoding: "utf8",
              timeout: normalizeTimeoutMs(opts.timeoutMs),
              maxBuffer: 16_384,
              windowsHide: true,
            },
            (err, stdout) => {
              if (err) rejectOut(new Error(err.message));
              else resolveOut(stdout);
            },
          );
        });
    return parsePipeEndpointJson(out.trim());
  } catch {
    return undefined;
  } finally {
    staged.cleanup();
  }
}

function waitForVerifiedHelper(
  child: ChildProcess,
  timeoutMs: number,
  cleanup: () => void,
): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    let settled = false;
    let stderrBuf = "";

    const cleanupChild = (): void => {
      killChildAndCleanup(child, cleanup);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupChild();
      reject(err);
    };

    const onStderr = (chunk: Buffer | string): void => {
      stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stderrBuf.length > 2048) stderrBuf = stderrBuf.slice(-2048);
      if (stderrBuf.includes(WINDOWS_PIPE_VERIFIED_MARKER)) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stderr?.off("data", onStderr);
        child.stderr?.resume();
        child.off("exit", onExit);
        child.off("error", onError);
        resolve(new VerifiedHelperPipeStream(child, cleanup));
      }
    };

    const onExit = (code: number | null): void => {
      const codeOnly = code === null ? "signal" : `code ${code}`;
      fail(new Error(`Windows pipe server verification failed (${codeOnly})`));
    };

    const onError = (err: Error): void => {
      fail(new Error(`Windows pipe verifier failed to start: ${err.message}`));
    };

    const timer = setTimeout(() => {
      fail(new Error(`Windows pipe server verification timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}
