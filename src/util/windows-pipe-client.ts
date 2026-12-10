// Hardened Windows named-pipe client connector for Node (RFC 0028 section 5.2).
//
// Node's built-in `net.createConnection` cannot pass
// `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` or call
// `GetNamedPipeServerProcessId` before transmitting bytes. This connector
// spawns the digest-pinned native Rust helper (`browxai-desktop-helper pipe-connect`)
// with a scrubbed child environment, waits for the helper's `verified` signal
// (confirming server PID, process creation time, logon session, user SID,
// integrity level, and non-sandboxed token posture before any byte leaves Node),
// and returns a standard Node `Duplex` stream.
//
// SECURITY: Never reads environment variables (`BROWX_DESKTOP_HELPER_PATH` or
// `LOCALAPPDATA`) to choose the verifier binary; installed candidates are
// resolved solely from fixed package/OS home paths and verified against their
// SHA-256 digest and byte length before spawn.

import {
  execFile as nodeExecFile,
  execFileSync as nodeExecFileSync,
  spawn as nodeSpawn,
  type ChildProcess,
} from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { scrubWindowsHelperChildEnv, validateWindowsPipePathStrict } from "./windows-pipe.js";
import {
  defaultWindowsPipeEndpointPath,
  isValidProcessStartTime,
  parsePipeEndpointJson,
  type PipeEndpointRecord,
} from "./windows-pipe-endpoint.js";

/** Marker written to stderr by `browxai-desktop-helper pipe-connect` after server SID verification. */
export const WINDOWS_PIPE_VERIFIED_MARKER = "browxai-pipe-connect: verified";

/** Value-free refusal message when no verified Windows pipe client connector is configured. */
export const WINDOWS_PIPE_CLIENT_UNAVAILABLE =
  "refusing to connect to Windows named pipe without verified server SID client connector";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const HELPER_EXE_NAME = "browxai-desktop-helper.exe";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** SHA-256 digest + exact byte length pin for the Windows pipe verifier binary. */
export interface WindowsPipeHelperPin {
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Release pin for `browxai-desktop-helper.exe` (`win32-x64`). Stays `null`
 * (failing closed) until a signed/attested helper release is published (D20).
 */
export const WINDOWS_PIPE_HELPER_PIN: WindowsPipeHelperPin | null = null;

export type PipeConnectorSpawn = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => ChildProcess;

export interface WindowsPipeClientOptions {
  /** Verified helper binary path (explicit DI for pinned callers or tests; never read from env). */
  readonly helperBinary?: string;
  /** Optional SHA-256 + byte-length pin override (defaults to `WINDOWS_PIPE_HELPER_PIN`). */
  readonly expectedPin?: WindowsPipeHelperPin | null;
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
  #ended = false;

  constructor(child: ChildProcess) {
    super();
    this.#child = child;
    const finishRead = (): void => {
      if (this.#ended) return;
      this.#ended = true;
      this.push(null);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) child.stdout?.pause();
    });
    child.stdout?.on("end", finishRead);
    child.on("exit", () => {
      finishRead();
      if (!this.writableEnded) this.end();
    });
    child.on("close", () => {
      finishRead();
      if (!this.writableEnded) this.end();
    });
    child.on("error", (err) => {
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
    stdin.write(chunk, encoding, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    const stdin = this.#child.stdin;
    if (stdin && !stdin.destroyed) stdin.end(() => callback());
    else callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    try {
      if (!this.#child.killed && this.#child.exitCode === null) this.#child.kill();
    } catch {
      /* process already exited */
    }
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
 * Verify a candidate helper binary on disk is a regular non-symlink file whose
 * byte length and SHA-256 digest match `pin` in constant time.
 */
export function verifyHelperPinSync(filePath: string, pin: WindowsPipeHelperPin): boolean {
  if (!Number.isSafeInteger(pin.bytes) || pin.bytes <= 0) return false;
  const expectedHex = pin.sha256.toLowerCase();
  if (!SHA256_HEX_RE.test(expectedHex)) return false;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== pin.bytes) return false;
    const data = readFileSync(filePath);
    if (data.byteLength !== pin.bytes) return false;
    const actualHex = createHash("sha256").update(data).digest("hex");
    return timingSafeEqual(Buffer.from(actualHex, "utf8"), Buffer.from(expectedHex, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Resolve the installed Windows pipe verifier binary strictly from fixed
 * non-env installation paths (package directory and OS `homedir()`) and verify
 * its SHA-256 digest and byte length against `expectedPin` (failing closed when
 * no pin is configured or digest does not match).
 */
export function resolveInstalledWindowsPipeHelper(
  opts: {
    readonly home?: string;
    readonly packageRoot?: string;
    readonly expectedPin?: WindowsPipeHelperPin | null;
    readonly verifyPin?: (path: string, pin: WindowsPipeHelperPin) => boolean;
  } = {},
): string | undefined {
  const pin = opts.expectedPin !== undefined ? opts.expectedPin : WINDOWS_PIPE_HELPER_PIN;
  if (!pin) return undefined;

  const checkPin = opts.verifyPin ?? verifyHelperPinSync;
  const home = opts.home ?? homedir();
  const pkgRoot = opts.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

  // Never read process.env.LOCALAPPDATA or BROWX_DESKTOP_HELPER_PATH here;
  // derive known user-local paths exclusively from OS homedir() and package root.
  const candidates: string[] = [
    join(pkgRoot, "helpers", "desktop", "bin", HELPER_EXE_NAME),
    join(home, ".browxai-helpers", "bin", HELPER_EXE_NAME),
    join(home, "AppData", "Local", "Browxai", "bin", HELPER_EXE_NAME),
  ];
  for (const candidate of candidates) {
    if (checkPin(candidate, pin)) return candidate;
  }
  return undefined;
}

function resolveHelperBinary(opts: WindowsPipeClientOptions): string | undefined {
  const direct = opts.helperBinary?.trim();
  if (direct) {
    if (opts.expectedPin) {
      return verifyHelperPinSync(direct, opts.expectedPin) ? direct : undefined;
    }
    return direct;
  }
  return resolveInstalledWindowsPipeHelper({ expectedPin: opts.expectedPin });
}

/**
 * Connect to a Windows named pipe through the native `pipe-connect` helper,
 * enforcing `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` and server
 * PID/creation-time/session/SID/IL verification before returning a Duplex stream.
 * Fails closed when no digest-pinned helper binary is available.
 */
export function connectVerifiedWindowsPipe(
  pipePath: string,
  opts: WindowsPipeClientOptions = {},
): Promise<Duplex> {
  const check = validateWindowsPipePathStrict(pipePath);
  if (!check.ok) {
    return Promise.reject(new Error(`refusing to connect: ${check.reason}`));
  }
  const binary = resolveHelperBinary(opts);
  if (!binary) {
    return Promise.reject(new Error(WINDOWS_PIPE_CLIENT_UNAVAILABLE));
  }
  const args = ["pipe-connect", "--pipe", pipePath];
  if (opts.expectedServerPid !== undefined) {
    args.push("--expected-pid", String(opts.expectedServerPid));
  }
  if (opts.expectedServerStartTime !== undefined) {
    if (!isValidProcessStartTime(opts.expectedServerStartTime)) {
      return Promise.reject(
        new Error("expectedServerStartTime must be a positive u64 decimal string"),
      );
    }
    args.push("--expected-start-time", opts.expectedServerStartTime);
  }
  const childEnv = scrubWindowsHelperChildEnv(opts.env ?? process.env);
  const child = (opts.spawn ?? defaultConnectorSpawn)(binary, args, childEnv);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return waitForVerifiedHelper(child, timeoutMs);
}

export interface ReadEndpointHelperOptions {
  readonly helperBinary?: string;
  readonly expectedPin?: WindowsPipeHelperPin | null;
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
 * via `browxai-desktop-helper pipe-read-endpoint` (which checks full directory
 * chain ACLs, zero reparse points, and live listener PID + start time).
 * Returns `undefined` when absent, stale, or unverified.
 */
export function readVerifiedWindowsPipeEndpointSync(
  opts: ReadEndpointHelperOptions = {},
): PipeEndpointRecord | undefined {
  const binary = resolveHelperBinary({
    helperBinary: opts.helperBinary,
    expectedPin: opts.expectedPin,
  });
  if (!binary) return undefined;
  const args = buildReadEndpointArgs(opts);
  const env = scrubWindowsHelperChildEnv(opts.env ?? process.env);
  try {
    const out = opts.execSync
      ? opts.execSync(binary, args, env)
      : nodeExecFileSync(binary, args, {
          env,
          encoding: "utf8",
          timeout: opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
          maxBuffer: 16_384,
          windowsHide: true,
        });
    return parsePipeEndpointJson(out.trim());
  } catch {
    return undefined;
  }
}

/** Async counterpart to {@link readVerifiedWindowsPipeEndpointSync}. */
export async function readVerifiedWindowsPipeEndpoint(
  opts: ReadEndpointHelperOptions = {},
): Promise<PipeEndpointRecord | undefined> {
  const binary = resolveHelperBinary({
    helperBinary: opts.helperBinary,
    expectedPin: opts.expectedPin,
  });
  if (!binary) return undefined;
  const args = buildReadEndpointArgs(opts);
  const env = scrubWindowsHelperChildEnv(opts.env ?? process.env);
  try {
    const out = opts.execAsync
      ? await opts.execAsync(binary, args, env)
      : await new Promise<string>((resolveOut, rejectOut) => {
          nodeExecFile(
            binary,
            args,
            {
              env,
              encoding: "utf8",
              timeout: opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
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
  }
}

function waitForVerifiedHelper(child: ChildProcess, timeoutMs: number): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    let settled = false;
    let stderrBuf = "";

    const cleanupChild = (): void => {
      try {
        if (!child.killed && child.exitCode === null) child.kill();
      } catch {
        /* already exited */
      }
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
        child.off("exit", onExit);
        child.off("error", onError);
        resolve(new VerifiedHelperPipeStream(child));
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

    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}
