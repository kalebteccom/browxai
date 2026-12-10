// Hardened Windows named-pipe client connector for Node (RFC 0028 section 5.2).
//
// Node's built-in `net.createConnection` cannot pass
// `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` or call
// `GetNamedPipeServerProcessId` before transmitting bytes. This connector
// spawns the verified native Rust helper (`browxai-desktop-helper pipe-connect`)
// with a scrubbed child environment, waits for the helper's `verified` signal
// (confirming server PID, logon session, and user SID match before any byte
// leaves Node), and returns a standard Node `Duplex` stream.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import { scrubWindowsChildEnv } from "./windows-env-handoff.js";
import { validateWindowsPipePathStrict } from "./windows-pipe.js";

/** Marker written to stderr by `browxai-desktop-helper pipe-connect` after server SID verification. */
export const WINDOWS_PIPE_VERIFIED_MARKER = "browxai-pipe-connect: verified";

/** Value-free refusal message when no verified Windows pipe client connector is configured. */
export const WINDOWS_PIPE_CLIENT_UNAVAILABLE =
  "refusing to connect to Windows named pipe without verified server SID client connector";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

export type PipeConnectorSpawn = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => ChildProcess;

export interface WindowsPipeClientOptions {
  /** Path to the verified `browxai-desktop-helper.exe` binary. */
  readonly helperBinary?: string;
  /** Optional server PID pinned from `pipe-endpoint.json`. */
  readonly expectedServerPid?: number;
  /** Timeout in ms waiting for server SID verification. */
  readonly timeoutMs?: number;
  /** Inherited environment (scrubbed before spawn). */
  readonly env?: NodeJS.ProcessEnv;
  /** Injectable spawn seam for cross-platform unit tests. */
  readonly spawn?: PipeConnectorSpawn;
}

class VerifiedHelperPipeStream extends Duplex {
  readonly #child: ChildProcess;

  constructor(child: ChildProcess) {
    super();
    this.#child = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!this.push(chunk)) child.stdout?.pause();
    });
    child.stdout?.on("end", () => {
      this.push(null);
    });
    child.on("close", () => {
      if (!this.destroyed) this.destroy();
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

function resolveHelperBinary(opts: WindowsPipeClientOptions): string | undefined {
  const direct = opts.helperBinary?.trim();
  if (direct) return direct;
  const fromEnv = (opts.env ?? process.env).BROWX_DESKTOP_HELPER_PATH?.trim();
  return fromEnv || undefined;
}

/**
 * Connect to a Windows named pipe through the native `pipe-connect` helper,
 * enforcing `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` and server
 * PID/session/SID verification before returning a Duplex stream.
 * Fails closed when no verified helper binary is available.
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
  const childEnv = scrubWindowsChildEnv(opts.env ?? process.env);
  const child = (opts.spawn ?? defaultConnectorSpawn)(binary, args, childEnv);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  return waitForVerifiedHelper(child, timeoutMs);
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
