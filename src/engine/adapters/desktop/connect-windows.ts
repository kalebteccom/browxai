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

import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { redactedWindowsPipeLabel } from "../../../util/windows-pipe.js";
import {
  killChildAndCleanup,
  stageVerifiedHelperBinarySync,
} from "../../../util/windows-pipe-client.js";
import type { DesktopDriver } from "../../desktop-types.js";
import {
  WINDOWS_HELPER_PIPE_ENV,
  buildWindowsHelperEnv,
  connectHardenedPipe,
  defaultSpawn,
  validateWindowsPipePath,
  waitForHelperListening,
  windowsHelperPipePath,
  windowsPipeNameWithNonce,
} from "./connect-windows-helpers.js";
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
import {
  verifyWindowsHelperAuthenticode,
  type WindowsAuthenticodeDeps,
} from "./helper-windows-authenticode.js";

export {
  WINDOWS_HELPER_ALLOWED_ENV,
  WINDOWS_HELPER_PIPE_ENV,
  WINDOWS_PIPE_PREFIX,
  buildWindowsHelperEnv,
  validateWindowsPipePath,
  windowsHelperPipePath,
  windowsPipeNameForSid,
  windowsPipeNameForUser,
  windowsPipeNameWithNonce,
} from "./connect-windows-helpers.js";

const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
const READY_TIMEOUT_MS = 5_000;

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
  windowsAuthenticode?: WindowsAuthenticodeDeps;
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
  platform: NodeJS.Platform,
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
  if (platform === "win32" && pin.signer) {
    const sig = verifyWindowsHelperAuthenticode(
      staged.path,
      pin.signer,
      { env, ...deps.windowsAuthenticode },
      "staged helper binary",
    );
    if (!sig.ok) {
      staged.cleanup();
      throw new DesktopError(DESKTOP_EXTRA_CODES.helperSignatureInvalid, sig.reason, {
        authenticodeCode: sig.code,
      });
    }
  }
  const pipePath = windowsPipeNameWithNonce(deps.nonce);
  const childEnv = buildWindowsHelperEnv(env);
  const spawnFn = deps.spawn ?? defaultSpawn;
  const child = spawnFn(staged.path, ["--socket", pipePath], childEnv);

  const cleanup = (): void => {
    killChildAndCleanup(child, staged.cleanup);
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
    return spawnAndConnectWindowsHelper(binary, pin, ctx.platform, env, deps);
  }

  // Fallback to a standing user pipe (`\\.\pipe\browxai-desktop-<user>`) if already running.
  const defaultPipe = windowsHelperPipePath(env, deps.username);
  return connectExistingPipe(defaultPipe, deps);
}
