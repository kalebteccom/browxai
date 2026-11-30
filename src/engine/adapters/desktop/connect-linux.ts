// Linux desktop helper connector (RFC 0016 section 7, D19, D20).
//
// Resolves the helper binary (env-only `BROWX_DESKTOP_HELPER_PATH` or the
// digest-verified binary under `~/.browxai-helpers/bin/`), creates a private
// 0700 temp directory for its Unix socket, spawns the helper with a strictly
// allowlisted environment (only DISPLAY, DBUS_SESSION_BUS_ADDRESS,
// XDG_RUNTIME_DIR, XAUTHORITY and BROWX_DESKTOP_HUMAN_IDLE_MS), connects over
// the socket, and cleans up the child and socket directory on close.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopDriver } from "../../desktop-types.js";
import { DesktopHelperClient } from "./desktop-client.js";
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
  assertSafeHelperOverride,
  HELPER_PATH_ENV,
  HELPER_PINS,
  pinFor,
  verifyHelperDigest,
  type DesktopHelperTarget,
  type HelperPin,
} from "./helper-pins.js";

/** The exact environment variables forwarded to the spawned Linux helper. */
export const LINUX_HELPER_ALLOWED_ENV = [
  "DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XAUTHORITY",
  "BROWX_DESKTOP_HUMAN_IDLE_MS",
] as const;

const READY_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 25;

export type LinuxHelperSpawn = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
) => ChildProcess;

export type LinuxSocketFactory = (socketPath: string) => Promise<DesktopTransport>;

export interface ConnectLinuxDeps {
  ctx?: HelperLayoutContext;
  arch?: string;
  pins?: Readonly<Record<DesktopHelperTarget, HelperPin | null>>;
  spawn?: LinuxHelperSpawn;
  connectSocket?: LinuxSocketFactory;
  readyTimeoutMs?: number;
}

/** Build the minimal child environment for the Linux helper process. */
export function buildLinuxHelperEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of LINUX_HELPER_ALLOWED_ENV) {
    const val = env[key];
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

/** Resolve and verify the Linux helper binary path before spawning it. */
export async function resolveVerifiedLinuxHelper(
  deps: Pick<ConnectLinuxDeps, "ctx" | "arch" | "pins"> = {},
): Promise<string> {
  const ctx = deps.ctx ?? realHelperContext();
  const override = ctx.env[HELPER_PATH_ENV]?.trim();
  if (override) {
    return assertSafeHelperOverride(override, { platform: ctx.platform, uid: ctx.uid });
  }

  const arch = deps.arch ?? process.arch;
  const pin = pinFor(ctx.platform, arch, deps.pins ?? HELPER_PINS);
  if (!pin) {
    throw new DesktopError(
      "linux-app-helper-missing",
      `no Linux desktop helper release is pinned for ${ctx.platform}-${arch} yet. ` +
        `Set ${HELPER_PATH_ENV} to a local helper binary for development or CI.`,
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
      "linux-app-helper-missing",
      `Linux desktop helper not installed at ${paths.binary}. Run \`browxai desktop helper install\`.`,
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

function connectUnixSocket(socketPath: string): Promise<DesktopTransport> {
  return new Promise((resolve, reject) => {
    const sock: Socket = createConnection(socketPath);
    let settled = false;
    const onErr = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    sock.once("error", onErr);
    sock.once("connect", () => {
      settled = true;
      sock.removeListener("error", onErr);
      sock.setEncoding("utf8");
      const transport: DesktopTransport = {
        send(line: string): void {
          sock.write(line);
        },
        onData(listener: (chunk: string) => void): void {
          sock.on("data", (chunk: string | Buffer) =>
            listener(typeof chunk === "string" ? chunk : chunk.toString("utf8")),
          );
        },
        onClose(listener: (reason?: Error) => void): void {
          let closed = false;
          const finish = (err?: Error): void => {
            if (closed) return;
            closed = true;
            listener(err);
          };
          sock.once("error", (err) => finish(err));
          sock.once("close", () => finish());
        },
        close(): void {
          sock.end();
          sock.destroy();
        },
      };
      resolve(transport);
    });
  });
}

async function waitForSocketReady(
  child: ChildProcess,
  socketPath: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderrTail = "";
    let done = false;

    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      clearInterval(poll);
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
          `Linux desktop helper exited before listening (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}.`,
        ),
      );
    };
    const onError = (err: Error): void => {
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperClosed,
          `failed to spawn Linux desktop helper: ${err.message}.`,
        ),
      );
    };

    child.on("exit", onExit);
    child.on("error", onError);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-400);
      if (text.includes("browxai-desktop-helper: listening") && existsSync(socketPath)) {
        finish();
      }
    });

    const poll = setInterval(() => {
      if (existsSync(socketPath)) finish();
    }, POLL_INTERVAL_MS);

    const timer = setTimeout(() => {
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperTimeout,
          `Linux desktop helper did not create its socket within ${timeoutMs} ms.`,
        ),
      );
    }, timeoutMs);
  });
}

/**
 * Spawn the verified Linux desktop helper on a private 0700 Unix socket and
 * return a `DesktopDriver` client over it.
 */
export async function connectLinuxHelper(deps: ConnectLinuxDeps = {}): Promise<DesktopDriver> {
  const ctx = deps.ctx ?? realHelperContext();
  const binary = await resolveVerifiedLinuxHelper(deps);
  const sockDir = mkdtempSync(join(tmpdir(), "browxai-linux-helper-"));
  if (ctx.platform !== "win32") chmodSync(sockDir, 0o700);
  const socketPath = join(sockDir, "helper.sock");
  const childEnv = buildLinuxHelperEnv(ctx.env);
  const spawnFn = deps.spawn ?? defaultSpawn;
  const child = spawnFn(binary, ["--socket", socketPath], childEnv);

  const cleanup = (): void => {
    try {
      if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
    } catch {
      /* process already gone */
    }
    rmSync(sockDir, { recursive: true, force: true });
  };

  try {
    if (!deps.connectSocket) {
      await waitForSocketReady(child, socketPath, deps.readyTimeoutMs ?? READY_TIMEOUT_MS);
    }
    const rawTransport = await (deps.connectSocket ?? connectUnixSocket)(socketPath);
    const wrappedTransport: DesktopTransport = {
      send: (line) => rawTransport.send(line),
      onData: (listener) => rawTransport.onData(listener),
      onClose: (listener) => rawTransport.onClose(listener),
      close: () => {
        rawTransport.close();
        cleanup();
      },
    };
    return new DesktopHelperClient(wrappedTransport);
  } catch (err) {
    cleanup();
    throw err;
  }
}
