// Windows desktop helper connector (RFC 0016 section 6.4, D19, D20).
//
// Supports two connection modes:
//   1. Explicit standing pipe (`BROWX_DESKTOP_HELPER_PIPE` or `deps.pipePath`)
//      for scheduled-task / manual interactive helper sessions.
//   2. Managed per-session spawn of the verified helper binary
//      (`BROWX_DESKTOP_HELPER_PATH` or digest-pinned release under
//      `~/.browxai-helpers/bin/`) on a fresh `\\.\pipe\browxai-desktop-<nonce>`
//      named pipe with a minimal allowlisted environment.
//   3. Fallback to the default user pipe (`\\.\pipe\browxai-desktop-<user>`)
//      when neither override nor pinned helper binary is present.
//
// Refuses cleanly with `windows-app-helper-missing` when no helper is available.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import type { Duplex } from "node:stream";
import {
  formatHardenedWindowsPipeName,
  redactedWindowsPipeLabel,
  WINDOWS_PIPE_PREFIX as SHARED_WINDOWS_PIPE_PREFIX,
} from "../../../util/windows-pipe.js";
import {
  connectVerifiedWindowsPipe,
  stageVerifiedHelperBinarySync,
  type WindowsPipeHelperPin,
} from "../../../util/windows-pipe-client.js";
import type { DesktopDriver } from "../../desktop-types.js";
import { DesktopHelperClient, type DesktopClientOptions } from "./desktop-client.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import type { DesktopTransport } from "./desktop-protocol.js";
import {
  helperPaths,
  inspectHelperDir,
  realHelperContext,
  resolveHelperDir,
  type HelperLayoutContext,
} from "./helper-layout.js";
import {
  HELPER_PINS,
  pinFor,
  verifyHelperDigest,
  type DesktopHelperTarget,
  type HelperPin,
} from "./helper-pins.js";

/** Prefix required on every Windows local named pipe path. */
export const WINDOWS_PIPE_PREFIX = SHARED_WINDOWS_PIPE_PREFIX;

/** Env var overriding the Windows helper pipe path (tests and manual verification). */
export const WINDOWS_HELPER_PIPE_ENV = "BROWX_DESKTOP_HELPER_PIPE";

/** Strict environment allowlist forwarded to a spawned Windows helper process. */
export const WINDOWS_HELPER_ALLOWED_ENV = [
  "SYSTEMROOT",
  "WINDIR",
  "USERNAME",
  "USERDOMAIN",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "BROWX_DESKTOP_HUMAN_IDLE_MS",
] as const;

const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
const READY_TIMEOUT_MS = 5_000;

/** Build the minimal allowlisted environment for a spawned Windows helper. */
export function buildWindowsHelperEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of WINDOWS_HELPER_ALLOWED_ENV) {
    const val = env[key];
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

/** Derive `\\.\pipe\browxai-desktop-<user>` matching `backend-windows/src/pipe.rs`. */
export function windowsPipeNameForUser(username: string): string {
  const trimmed = username.trim();
  if (!trimmed) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      "Windows username is empty; cannot derive named pipe path.",
    );
  }
  const sanitized = trimmed
    .split("")
    .map((ch) => (/[A-Za-z0-9._-]/.test(ch) ? ch.toLowerCase() : "_"))
    .join("");
  if (!sanitized || /^[._]+$/.test(sanitized)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `Windows username "${trimmed}" has no usable ASCII characters for pipe derivation.`,
    );
  }
  const path = `${WINDOWS_PIPE_PREFIX}browxai-desktop-${sanitized}`;
  validateWindowsPipePath(path);
  return path;
}

/** Derive a hardened SID-hash + 128-bit nonce desktop pipe (`RFC 0028 section 5.1`):
 *  `\\.\pipe\browxai-desktop-<sid-hash>-<nonce>`. */
export function windowsPipeNameForSid(userSid: string, nonce?: string): string {
  try {
    return formatHardenedWindowsPipeName("desktop", userSid, nonce);
  } catch (err) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/** Derive a per-session nonce pipe `\\.\pipe\browxai-desktop-<nonce>`. */
export function windowsPipeNameWithNonce(nonce: string = randomBytes(12).toString("hex")): string {
  const trimmed = nonce.trim();
  if (trimmed.length < 8 || trimmed.length > 64 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `invalid Windows named pipe nonce "${trimmed}".`,
    );
  }
  const path = `${WINDOWS_PIPE_PREFIX}browxai-desktop-${trimmed}`;
  validateWindowsPipePath(path);
  return path;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validate that `pipePath` is a local Windows named pipe with no traversal or control chars. */
export function validateWindowsPipePath(pipePath: string): void {
  if (!pipePath.startsWith(WINDOWS_PIPE_PREFIX)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `Windows pipe path must start with ${WINDOWS_PIPE_PREFIX}, got "${pipePath}".`,
    );
  }
  const leaf = pipePath.slice(WINDOWS_PIPE_PREFIX.length);
  if (
    !leaf ||
    leaf.length > 240 ||
    hasControlChar(leaf) ||
    leaf.includes("\\") ||
    leaf.includes("/") ||
    leaf.includes("..")
  ) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowsPipeError,
      `invalid Windows named pipe leaf "${leaf}".`,
    );
  }
}

/** Resolve the Windows helper pipe path from `BROWX_DESKTOP_HELPER_PIPE` or the user name. */
export function windowsHelperPipePath(
  env: NodeJS.ProcessEnv = process.env,
  username?: string,
): string {
  const override = env[WINDOWS_HELPER_PIPE_ENV]?.trim();
  if (override) {
    validateWindowsPipePath(override);
    return override;
  }
  const rawUser = username ?? env.USERNAME?.trim() ?? safeCurrentUsername();
  return windowsPipeNameForUser(rawUser);
}

function safeCurrentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

export type WindowsPipeFactory = (pipePath: string) => Promise<DesktopTransport>;

export type WindowsHelperSpawn = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => ChildProcess;

export interface ConnectWindowsDeps {
  pipePath?: string;
  env?: NodeJS.ProcessEnv;
  username?: string;
  ctx?: HelperLayoutContext;
  arch?: string;
  pins?: Readonly<Record<DesktopHelperTarget, HelperPin | null>>;
  spawn?: WindowsHelperSpawn;
  connectPipe?: WindowsPipeFactory;
  timeoutMs?: number;
  readyTimeoutMs?: number;
  nonce?: string;
  client?: DesktopClientOptions;
}

const MISSING_HINT =
  "the windows-app engine reaches Windows through the browxai desktop helper over its " +
  "user-only named pipe, and nothing answered. Install the digest-pinned helper (`browxai desktop helper install`), " +
  "start browxai-desktop-helper in the logged-on interactive session, or set BROWX_DESKTOP_HELPER_PIPE.";

/** Resolve and digest-verify the Windows helper binary strictly from pinned releases (never from env). */
export async function resolveVerifiedWindowsHelper(
  deps: Pick<ConnectWindowsDeps, "ctx" | "arch" | "pins"> = {},
): Promise<string> {
  const ctx = deps.ctx ?? realHelperContext();
  const arch = deps.arch ?? process.arch;
  const pin = pinFor(ctx.platform, arch, deps.pins ?? HELPER_PINS);
  if (!pin) {
    throw new DesktopError(
      "windows-app-helper-missing",
      `no Windows desktop helper release is pinned for ${ctx.platform}-${arch} yet. ` +
        `Install a pinned helper release or set ${WINDOWS_HELPER_PIPE_ENV} to a running helper pipe.`,
    );
  }

  const resolved = resolveHelperDir(ctx);
  if ("error" in resolved) {
    throw new DesktopError(DESKTOP_EXTRA_CODES.helperUnsafePath, resolved.error);
  }
  const checked = inspectHelperDir(resolved.dir, ctx);
  if (!checked.ok) {
    throw new DesktopError(DESKTOP_EXTRA_CODES.helperUnsafePath, checked.reason);
  }
  const paths = helperPaths(resolved.dir, ctx.platform);
  if (!existsSync(paths.binary)) {
    throw new DesktopError(
      "windows-app-helper-missing",
      `Windows desktop helper not installed at ${paths.binary}. Run \`browxai desktop helper install\`.`,
    );
  }
  await verifyHelperDigest(paths.binary, pin);
  return paths.binary;
}

function defaultSpawn(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
): ChildProcess {
  return nodeSpawn(binary, [...args], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function waitForHelperListening(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderrTail = "";
    let done = false;

    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      if (err) reject(err);
      else resolve();
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderrTail.trim();
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperClosed,
          `Windows desktop helper exited before listening (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}.`,
        ),
      );
    };
    const onError = (err: Error): void => {
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperClosed,
          `failed to spawn Windows desktop helper: ${err.message}.`,
        ),
      );
    };

    child.on("exit", onExit);
    child.on("error", onError);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-400);
      if (text.includes("browxai-desktop-helper: listening")) {
        finish();
      }
    });

    const timer = setTimeout(() => {
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperTimeout,
          `Windows desktop helper did not report listening within ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);
  });
}

function wrapVerifiedDuplex(stream: Duplex): DesktopTransport {
  stream.setEncoding("utf8");
  const dataListeners: Array<(chunk: string) => void> = [];
  const closeListeners: Array<(reason?: Error) => void> = [];
  let closed = false;
  let lastError: Error | undefined;
  const notifyClose = (reason?: Error): void => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener(reason);
  };
  stream.on("data", (chunk: string) => {
    for (const listener of dataListeners) listener(chunk);
  });
  stream.on("error", (err: Error) => {
    lastError = err;
  });
  stream.on("close", () => notifyClose(lastError));
  return {
    send(line: string): void {
      if (!closed && !stream.destroyed) stream.write(line, "utf8");
    },
    onData(listener: (chunk: string) => void): void {
      dataListeners.push(listener);
    },
    onClose(listener: (reason?: Error) => void): void {
      closeListeners.push(listener);
      if (closed) listener(lastError);
    },
    close(): void {
      if (closed) return;
      notifyClose();
      stream.destroy();
    },
  };
}

async function connectHardenedPipe(
  pipePath: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  stagedBinary?: string,
  expectedPin?: WindowsPipeHelperPin,
  expectedServerPid?: number,
): Promise<DesktopTransport> {
  const stream = await connectVerifiedWindowsPipe(pipePath, {
    helperBinary: stagedBinary,
    expectedPin,
    alreadyStaged: stagedBinary !== undefined,
    expectedServerPid,
    timeoutMs,
    env,
  });
  return wrapVerifiedDuplex(stream);
}

async function connectExistingPipe(
  pipePath: string,
  deps: ConnectWindowsDeps,
): Promise<DesktopDriver> {
  validateWindowsPipePath(pipePath);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const env = deps.ctx?.env ?? deps.env ?? process.env;
  try {
    const transport = deps.connectPipe
      ? await deps.connectPipe(pipePath)
      : await connectHardenedPipe(pipePath, timeoutMs, env);
    return new DesktopHelperClient(transport, deps.client);
  } catch (err) {
    if (err instanceof DesktopError) throw err;
    throw new DesktopError(
      "windows-app-helper-missing",
      `${MISSING_HINT} (${redactedWindowsPipeLabel(pipePath)}: ${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

async function spawnAndConnectWindowsHelper(
  binary: string,
  pin: HelperPin,
  env: NodeJS.ProcessEnv,
  deps: ConnectWindowsDeps,
): Promise<DesktopDriver> {
  // Stage verified helper bytes into a per-run private directory once and reuse
  // that exact staged path for BOTH the desktop helper spawn and pipe verifier
  // spawn (eliminating verify-then-spawn TOCTOU and any second path lookup).
  const staged = stageVerifiedHelperBinarySync(binary, { sha256: pin.sha256, bytes: pin.bytes });
  if (!staged) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperDigestMismatch,
      "Windows desktop helper failed digest staging verification before spawn.",
    );
  }
  const pipePath = windowsPipeNameWithNonce(deps.nonce);
  const childEnv = buildWindowsHelperEnv(env);
  const spawnFn = deps.spawn ?? defaultSpawn;
  const child = spawnFn(staged.path, ["--socket", pipePath], childEnv);

  const cleanup = (): void => {
    try {
      if (!child.killed && child.exitCode === null) child.kill();
    } catch {
      /* child already exited */
    }
    staged.cleanup();
  };

  try {
    if (!deps.connectPipe) {
      await waitForHelperListening(child, deps.readyTimeoutMs ?? READY_TIMEOUT_MS);
    }
    const timeoutMs = deps.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const rawTransport = deps.connectPipe
      ? await deps.connectPipe(pipePath)
      : await connectHardenedPipe(
          pipePath,
          timeoutMs,
          env,
          staged.path,
          { sha256: pin.sha256, bytes: pin.bytes },
          child.pid,
        );
    const wrapped: DesktopTransport = {
      send: (line) => rawTransport.send(line),
      onData: (listener) => rawTransport.onData(listener),
      onClose: (listener) => rawTransport.onClose(listener),
      close: () => {
        rawTransport.close();
        cleanup();
      },
    };
    return new DesktopHelperClient(wrapped, deps.client);
  } catch (err) {
    cleanup();
    if (err instanceof DesktopError) throw err;
    throw new DesktopError(
      "windows-app-helper-missing",
      `${MISSING_HINT} (${redactedWindowsPipeLabel(pipePath)}: ${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

/** Connect to the Windows desktop helper named pipe (or spawn the digest-pinned staged binary on a nonce pipe). */
export async function connectWindowsHelper(deps: ConnectWindowsDeps = {}): Promise<DesktopDriver> {
  const env = deps.ctx?.env ?? deps.env ?? process.env;
  const explicitPipe = deps.pipePath ?? env[WINDOWS_HELPER_PIPE_ENV]?.trim();
  if (explicitPipe) {
    return connectExistingPipe(explicitPipe, deps);
  }

  // Resolve the digest-pinned helper binary (never via unpinned env var).
  const ctx: HelperLayoutContext = deps.ctx ?? { ...realHelperContext(), env };
  const arch = deps.arch ?? process.arch;
  const pin = pinFor(ctx.platform, arch, deps.pins ?? HELPER_PINS);
  if (pin !== null || deps.spawn) {
    const binary = await resolveVerifiedWindowsHelper({ ctx, arch: deps.arch, pins: deps.pins });
    if (!pin) {
      throw new DesktopError(
        "windows-app-helper-missing",
        `no Windows desktop helper release is pinned for ${ctx.platform}-${arch} yet.`,
      );
    }
    return spawnAndConnectWindowsHelper(binary, pin, env, deps);
  }

  // Fallback to a standing user pipe (`\\.\pipe\browxai-desktop-<user>`) if already running.
  const defaultPipe = windowsHelperPipePath(env, deps.username);
  return connectExistingPipe(defaultPipe, deps);
}
