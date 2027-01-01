// Linux desktop helper connector (RFC 0016 section 7, D19, D20).
//
// Resolves the helper binary (env-only `BROWX_DESKTOP_HELPER_PATH` or the
// digest-verified binary under `~/.browxai-helpers/bin/`), creates a private
// 0700 temp directory for its Unix socket, spawns the helper with a strictly
// allowlisted environment (only DISPLAY, WAYLAND_DISPLAY, XDG_SESSION_TYPE,
// DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, XAUTHORITY and
// BROWX_DESKTOP_HUMAN_IDLE_MS), connects over the socket, and cleans up the
// child and socket directory on close.

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopDriver } from "../../desktop-types.js";
import { DesktopHelperClient } from "./desktop-client.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import type { DesktopTransport } from "./desktop-protocol.js";
import { connectDesktopSocket } from "./desktop-socket-transport.js";
import { log } from "../../../util/logging.js";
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
  "WAYLAND_DISPLAY",
  "XDG_SESSION_TYPE",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "XAUTHORITY",
  "BROWX_DESKTOP_HUMAN_IDLE_MS",
] as const;

const READY_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 25;
const KILL_GRACE_MS = 500;

/** Socket directories of helpers that are still connected or shutting down. */
const liveSockDirs = new Set<string>();

/** Remove every live helper socket directory, synchronously. Runs on process
 *  exit, when the grace timer and the helper's own exit event no longer fire.
 *  Exported for the unit test. */
export function removeLiveSockDirs(): void {
  for (const dir of liveSockDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* directory already gone or unremovable */
    }
  }
  liveSockDirs.clear();
}

/** Track `dir` for removal on exit, with one exit listener for all helpers. */
function trackSockDir(dir: string): void {
  liveSockDirs.add(dir);
  if (!process.listeners("exit").includes(removeLiveSockDirs)) {
    process.once("exit", removeLiveSockDirs);
  }
}

export type LinuxDisplaySessionKind = "x11" | "wayland" | "xwayland" | "none";

export interface LinuxDisplaySession {
  session: LinuxDisplaySessionKind;
  hasDbusSessionBus: boolean;
}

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
    const val = env[key]?.trim();
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

/** Classify the active Linux display session and D-Bus session bus presence. */
export function detectLinuxDisplaySession(env: NodeJS.ProcessEnv): LinuxDisplaySession {
  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase() ?? "";
  const waylandDisplay = env.WAYLAND_DISPLAY?.trim() ?? "";
  const display = env.DISPLAY?.trim() ?? "";
  const hasDbusSessionBus = Boolean(env.DBUS_SESSION_BUS_ADDRESS?.trim());

  let session: LinuxDisplaySessionKind;
  if (waylandDisplay && display) {
    session = "xwayland";
  } else if (waylandDisplay) {
    session = "wayland";
  } else if (display) {
    session = sessionType === "wayland" ? "xwayland" : "x11";
  } else {
    session = "none";
  }
  return { session, hasDbusSessionBus };
}

/** Resolve and verify the Linux helper binary path before spawning it. */
export async function resolveVerifiedLinuxHelper(
  deps: Pick<ConnectLinuxDeps, "ctx" | "arch" | "pins"> = {},
): Promise<string> {
  const ctx = deps.ctx ?? realHelperContext();
  if (ctx.platform !== "linux") {
    throw new DesktopError(
      "linux-app-os-unsupported",
      `the linux-app engine drives Linux apps and this server runs on ${ctx.platform}. A server drives the desktop it runs on.`,
    );
  }
  const override = ctx.env[HELPER_PATH_ENV]?.trim();
  if (override) {
    return assertSafeHelperOverride(override, {
      platform: ctx.platform,
      uid: ctx.uid,
      env: ctx.env,
      windowsAcl: ctx.windowsAcl,
    });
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

/** Wait until the Linux helper creates its socket or reports ready on stderr. */
export async function waitForSocketReady(
  child: ChildProcess,
  socketPath: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const stderr = child.stderr;
    let stderrTail = "";
    let done = false;
    const timers: {
      poll?: ReturnType<typeof setInterval>;
      timer?: ReturnType<typeof setTimeout>;
    } = {};

    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      if (timers.poll) clearInterval(timers.poll);
      if (timers.timer) clearTimeout(timers.timer);
      child.off("exit", onExit);
      child.off("error", onError);
      stderr?.off("data", onStderr);
      stderr?.resume();
      if (err) {
        child.on("error", () => undefined);
        reject(err);
      } else {
        child.on("error", (postErr: Error) => {
          log.warn("linux-app: helper process error after startup", { error: postErr.message });
        });
        resolve();
      }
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
    const onStderr = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-400);
      if (stderrTail.includes("browxai-desktop-helper: listening") && existsSync(socketPath)) {
        finish();
      }
    };

    child.on("exit", onExit);
    child.on("error", onError);
    stderr?.on("data", onStderr);

    if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) {
      onExit(child.exitCode ?? null, child.signalCode ?? null);
      return;
    }

    timers.poll = setInterval(() => {
      if (existsSync(socketPath)) finish();
    }, POLL_INTERVAL_MS);

    timers.timer = setTimeout(() => {
      const detail = stderrTail.trim();
      finish(
        new DesktopError(
          DESKTOP_EXTRA_CODES.helperTimeout,
          `Linux desktop helper did not create its socket within ${timeoutMs} ms${detail ? `: ${detail}` : ""}.`,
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
  if (ctx.platform !== "linux") {
    throw new DesktopError(
      "linux-app-os-unsupported",
      `the linux-app engine drives Linux apps and this server runs on ${ctx.platform}. A server drives the desktop it runs on.`,
    );
  }
  const display = detectLinuxDisplaySession(ctx.env);
  if (display.session === "none") {
    throw new DesktopError(
      DESKTOP_CODES.linuxNoX11,
      "no Linux display session detected (neither DISPLAY nor WAYLAND_DISPLAY is set). " +
        "Run inside an X11 or Wayland session, or under `xvfb-run`, with an AT-SPI2 session bus.",
    );
  }
  if (display.session === "wayland") {
    log.warn("linux-app: pure Wayland session detected; portal and compositor limits may apply", {
      waylandDisplay: ctx.env.WAYLAND_DISPLAY?.trim(),
    });
  }
  if (display.session === "xwayland") {
    log.warn("linux-app: XWayland session detected; portal and compositor limits may apply", {
      display: ctx.env.DISPLAY?.trim(),
      waylandDisplay: ctx.env.WAYLAND_DISPLAY?.trim(),
    });
  }
  if (!display.hasDbusSessionBus) {
    log.warn(
      "linux-app: DBUS_SESSION_BUS_ADDRESS is not set; AT-SPI2 accessibility discovery may be unavailable",
    );
  }

  const binary = await resolveVerifiedLinuxHelper(deps);
  const sockDir = mkdtempSync(join(tmpdir(), "browxai-linux-helper-"));
  trackSockDir(sockDir);
  const socketPath = join(sockDir, "helper.sock");
  let child: ChildProcess | undefined;
  let cleaned = false;
  let sockDirRemoved = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const removeSockDir = (): void => {
    if (sockDirRemoved) return;
    sockDirRemoved = true;
    liveSockDirs.delete(sockDir);
    try {
      rmSync(sockDir, { recursive: true, force: true });
    } catch {
      /* directory already gone or unremovable */
    }
  };

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    const proc = child;
    if (!proc) {
      removeSockDir();
      return;
    }
    try {
      if ((proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null) {
        removeSockDir();
        return;
      }
      const onChildExit = (): void => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        removeSockDir();
      };
      proc.once("exit", onChildExit);
      let killFailed = false;
      if (!proc.killed) {
        try {
          proc.kill("SIGTERM");
        } catch {
          killFailed = true;
          proc.off("exit", onChildExit);
        }
      }
      if (!killFailed && (proc.exitCode ?? null) === null && (proc.signalCode ?? null) === null) {
        killTimer = setTimeout(() => {
          killTimer = undefined;
          try {
            if ((proc.exitCode ?? null) === null && (proc.signalCode ?? null) === null) {
              proc.kill("SIGKILL");
            }
          } catch {
            /* process already gone */
          }
          removeSockDir();
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      } else {
        proc.off("exit", onChildExit);
        removeSockDir();
      }
    } catch {
      removeSockDir();
    }
  };

  try {
    if (process.platform !== "win32") chmodSync(sockDir, 0o700);
    const childEnv = buildLinuxHelperEnv(ctx.env);
    const spawnFn = deps.spawn ?? defaultSpawn;
    child = spawnFn(binary, ["--socket", socketPath], childEnv);
    if (!deps.connectSocket) {
      await waitForSocketReady(child, socketPath, deps.readyTimeoutMs ?? READY_TIMEOUT_MS);
    }
    const rawTransport = await (
      deps.connectSocket ??
      ((path: string) => connectDesktopSocket(path, { platform: ctx.platform, uid: ctx.uid }))
    )(socketPath);
    rawTransport.onClose(() => cleanup());
    const wrappedTransport: DesktopTransport = {
      send: (line) => rawTransport.send(line),
      onData: (listener) => rawTransport.onData(listener),
      onClose: (listener) => rawTransport.onClose(listener),
      close: () => {
        rawTransport.close();
        cleanup();
      },
    };
    // The helper takes the portal path on every Wayland session, XWayland included.
    return new DesktopHelperClient(wrappedTransport, { usesPortal: display.session !== "x11" });
  } catch (err) {
    cleanup();
    throw err;
  }
}
