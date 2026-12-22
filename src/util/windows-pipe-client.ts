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
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { pinFor } from "./helper-pins-data.js";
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

/** Canonical POSIX relative path of the bundled desktop helper inside the Windows MSIX package. */
export const PACKAGED_WINDOWS_HELPER_REL_PATH = `Resources/helpers/${HELPER_EXE_NAME}`;

/** SHA-256 digest + exact byte length pin for the Windows pipe verifier binary. */
export interface WindowsPipeHelperPin {
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Single canonical release pin for `browxai-desktop-helper.exe` (`win32-x64`),
 * derived directly from `pinFor("win32", "x64")` in `src/util/helper-pins-data.ts`.
 * Stays `null` (failing closed) until a signed/attested Windows helper release
 * is built and pinned via the RFC 0027 release flow.
 */
export const WINDOWS_PIPE_HELPER_PIN: WindowsPipeHelperPin | null = pinFor("win32", "x64");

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
    child.on("exit", () => {
      finishRead();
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
    if (!this.#cleaned) {
      this.#cleaned = true;
      try {
        this.#cleanup?.();
      } catch {
        /* best-effort temp staging cleanup */
      }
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

/** True when `pin` has a valid 64-hex SHA-256 digest and positive safe integer byte size. */
export function isValidWindowsPipeHelperPin(pin: WindowsPipeHelperPin): boolean {
  return (
    Number.isSafeInteger(pin.bytes) && pin.bytes > 0 && SHA256_HEX_RE.test(pin.sha256.toLowerCase())
  );
}

/**
 * Check `filePath` and its install directory chain (up to 3 ancestor dirs:
 * file, `bin/`, helper root) for symlinks / reparse points via `lstatSync`.
 */
export function hasNoSymlinkInInstallChain(filePath: string): boolean {
  let current = resolve(filePath);
  for (let depth = 0; depth < 3; depth += 1) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return false;
      if (depth === 0 && !stat.isFile()) return false;
      if (depth > 0 && !stat.isDirectory()) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return true;
}

/**
 * Verify a candidate helper binary on disk is a regular non-symlink file inside
 * a non-symlink install dir chain whose byte length and SHA-256 digest match
 * `pin` in constant time.
 */
export function verifyHelperPinSync(filePath: string, pin: WindowsPipeHelperPin): boolean {
  if (!isValidWindowsPipeHelperPin(pin)) return false;
  if (!hasNoSymlinkInInstallChain(filePath)) return false;
  const expectedHex = pin.sha256.toLowerCase();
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

export interface StagedHelperBinary {
  readonly path: string;
  readonly cleanup: () => void;
}

/**
 * Defeat verify-then-spawn TOCTOU on user-writable install directories:
 * verify `sourcePath` against `pin`, copy its verified bytes into a per-run
 * private directory (`0700`), re-hash the staged copy against `pin`, and return
 * the staged path + cleanup callback. Returns `undefined` on any mismatch.
 */
export function stageVerifiedHelperBinarySync(
  sourcePath: string,
  pin: WindowsPipeHelperPin,
): StagedHelperBinary | undefined {
  if (!verifyHelperPinSync(sourcePath, pin)) return undefined;
  let stageDir: string | undefined;
  try {
    const bytes = readFileSync(sourcePath);
    if (bytes.byteLength !== pin.bytes) return undefined;
    const srcDigest = createHash("sha256").update(bytes).digest("hex");
    if (
      !timingSafeEqual(
        Buffer.from(srcDigest, "utf8"),
        Buffer.from(pin.sha256.toLowerCase(), "utf8"),
      )
    ) {
      return undefined;
    }
    stageDir = mkdtempSync(join(tmpdir(), "browxai-helper-run-"));
    if (process.platform !== "win32") chmodSync(stageDir, 0o700);
    const stagedPath = join(stageDir, HELPER_EXE_NAME);
    writeFileSync(stagedPath, bytes, { mode: 0o700 });
    if (!verifyHelperPinSync(stagedPath, pin)) {
      rmSync(stageDir, { recursive: true, force: true });
      return undefined;
    }
    const dirToClean = stageDir;
    return {
      path: stagedPath,
      cleanup: () => {
        try {
          rmSync(dirToClean, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      },
    };
  } catch {
    if (stageDir) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
    return undefined;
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
  if (!pin || !isValidWindowsPipeHelperPin(pin)) return undefined;

  const checkPin = opts.verifyPin ?? verifyHelperPinSync;
  const home = opts.home ?? homedir();
  const pkgRoot = opts.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

  // Never read process.env.LOCALAPPDATA or BROWX_DESKTOP_HELPER_PATH here;
  // derive known user-local paths exclusively from OS homedir() and package root.
  const packagedRelParts = PACKAGED_WINDOWS_HELPER_REL_PATH.split("/");
  const candidates: string[] = [join(pkgRoot, ...packagedRelParts)];
  if (
    basename(pkgRoot).toLowerCase() === "app" &&
    basename(dirname(pkgRoot)).toLowerCase() === "resources"
  ) {
    // Inside an MSIX install, import.meta.url sits under <msixRoot>/Resources/app/dist/,
    // so pkgRoot is <msixRoot>/Resources/app and the sibling helper lives at
    // <msixRoot>/Resources/helpers/browxai-desktop-helper.exe.
    candidates.push(join(resolve(pkgRoot, "..", ".."), ...packagedRelParts));
  }
  candidates.push(
    join(pkgRoot, "helpers", "desktop", "bin", HELPER_EXE_NAME),
    join(home, ".browxai-helpers", "bin", HELPER_EXE_NAME),
    join(home, "AppData", "Local", "Browxai", "bin", HELPER_EXE_NAME),
  );
  for (const candidate of candidates) {
    if (checkPin(candidate, pin)) return candidate;
  }
  return undefined;
}

function resolveAndStageHelperBinary(
  opts: Pick<WindowsPipeClientOptions, "helperBinary" | "expectedPin" | "alreadyStaged">,
): StagedHelperBinary | undefined {
  const pin = opts.expectedPin !== undefined ? opts.expectedPin : WINDOWS_PIPE_HELPER_PIN;
  // SECURITY: Never skip pin verification even when helperBinary is explicitly provided.
  if (!pin || !isValidWindowsPipeHelperPin(pin)) return undefined;

  const source =
    opts.helperBinary?.trim() || resolveInstalledWindowsPipeHelper({ expectedPin: pin });
  if (!source) return undefined;

  if (opts.alreadyStaged) {
    return verifyHelperPinSync(source, pin)
      ? { path: source, cleanup: () => undefined }
      : undefined;
  }
  return stageVerifiedHelperBinarySync(source, pin);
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
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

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
          timeout: opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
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
      try {
        if (!child.killed && child.exitCode === null) child.kill();
      } catch {
        /* already exited */
      }
      cleanup();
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

    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}
