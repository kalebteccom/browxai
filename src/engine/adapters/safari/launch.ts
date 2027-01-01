// safaridriver process lifecycle for the SafaridriverHybridAdapter
// — spawn the driver, poll it to readiness, and own its teardown. Split into a
// platform/binary precheck + the spawn/poll, with the IO seams (spawn, the
// readiness probe, the sleep) injected so the orchestration unit-tests WITHOUT a
// real safaridriver — the same discipline as adb.ts. The real IO path is covered
// by the Safari-gated keystone.
//
// safaridriver is macOS-only and ships inside the Safari cryptex
// (`/usr/bin/safaridriver` → `/System/Cryptexes/App/usr/bin/safaridriver`). It
// is launched as `safaridriver -p <httpPort> --bidi <bidiPort>`: the HTTP port
// serves WebDriver Classic + session creation; `--bidi` enables BiDi for hosted
// sessions (the actual ws:// socket is allocated dynamically and reported in the
// granted caps, NOT bound to the passed port value).

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { SafariWebDriverClient } from "./webdriver-client.js";

/** Canonical safaridriver path (the symlink in /usr/bin resolves into the Safari
 *  cryptex). Overridable in tests via `SafariLaunchDeps.driverPath`. */
export const SAFARIDRIVER_PATH = "/usr/bin/safaridriver";

const MAX_PORT_ATTEMPTS = 5;
const MAX_STDERR_TAIL = 2048;

/** The minimal child-process surface the launcher owns. Satisfied by Node's
 *  `ChildProcess`; the test double records the kill. */
export interface ProcessLike {
  readonly pid?: number;
  kill(): boolean;
  readonly stderr?: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  } | null;
  once?(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once?(event: "error", listener: (err: Error) => void): unknown;
}

export type SpawnLike = (cmd: string, args: string[]) => ProcessLike;

/** Raised when Safari automation cannot run on this host at all — not macOS, or
 *  safaridriver is absent. Structured (no vague crash) per the doctrine, naming
 *  the fix. */
export class SafariUnavailableError extends Error {
  constructor(reason: string, driverPath: string = SAFARIDRIVER_PATH) {
    super(
      `safari-unavailable: ${reason}. Real Safari automation needs macOS with safaridriver ` +
        `(${driverPath}).`,
    );
    this.name = "SafariUnavailableError";
  }
}

/** Raised when safaridriver never reaches readiness within the poll window. */
export class SafariLaunchTimeoutError extends Error {
  constructor(ms: number, detail?: string) {
    super(
      `safari-launch-timeout: safaridriver did not become ready within ${ms}ms` +
        (detail ? `: ${detail}` : ""),
    );
    this.name = "SafariLaunchTimeoutError";
  }
}

/** Injectable IO seams (defaults shell out / probe for real). */
export interface SafariLaunchDeps {
  spawnImpl?: SpawnLike;
  /** Resolve a free loopback port (defaults to adb.ts's `pickFreePort`). */
  pickPort?: () => Promise<number>;
  /** Probe whether a driver at `baseUrl` is ready (defaults to a real GET
   *  /status). Injected so the poll loop tests without a driver. */
  probeReady?: (baseUrl: string) => Promise<boolean>;
  /** Whether the safaridriver binary is an executable regular file (defaults to
   *  `statSync(path).isFile()` + `accessSync(path, constants.X_OK)`). */
  binaryExists?: (path: string) => boolean;
  /** The host platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override the driver path (tests). */
  driverPath?: string;
  /** Sleep between readiness polls (injected so tests don't wait). */
  sleep?: (ms: number) => Promise<void>;
  readinessTimeoutMs?: number;
  pollIntervalMs?: number;
}

/** A running safaridriver. `baseUrl` is the WebDriver HTTP endpoint; `stop()`
 *  kills the process. */
export interface SafariDriverProcess {
  baseUrl: string;
  httpPort: number;
  process: ProcessLike;
  stop(): void;
}

function defaultBinaryExists(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultSpawn(cmd: string, args: string[]): ProcessLike {
  // detached:false — the driver dies with the parent; pipe stderr only so
  // early failures (port collision, unsupported --bidi) surface immediately
  // with actionable diagnostics instead of waiting for the readiness timeout.
  return spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Platform + binary precheck. Throws `SafariUnavailableError` off-macOS or when
 *  safaridriver is absent — the launch fast-fails with a clear reason rather than
 *  spawning a doomed process. */
export function assertSafariAvailable(deps: SafariLaunchDeps = {}): void {
  const platform = deps.platform ?? process.platform;
  const driverPath = deps.driverPath ?? SAFARIDRIVER_PATH;
  if (platform !== "darwin") {
    throw new SafariUnavailableError(`host platform is "${platform}", not macOS`, driverPath);
  }
  const exists = deps.binaryExists ?? defaultBinaryExists;
  if (!exists(driverPath)) {
    throw new SafariUnavailableError(`safaridriver not found at ${driverPath}`, driverPath);
  }
}

/** Spawn safaridriver and poll it to readiness. Pre-checks availability, picks a
 *  free HTTP port (+ a distinct BiDi port), spawns `safaridriver -p <http> --bidi <bidi>`,
 *  then polls GET /status until ready or the timeout — killing the process if it
 *  never comes up (no leaked driver). */
export async function launchSafaridriver(
  deps: SafariLaunchDeps = {},
): Promise<SafariDriverProcess> {
  assertSafariAvailable(deps);

  const { pickFreePort } = await import("../adb.js");
  const pickPort = deps.pickPort ?? pickFreePort;
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const sleep = deps.sleep ?? defaultSleep;
  const timeoutMs = deps.readinessTimeoutMs ?? 10_000;
  const intervalMs = deps.pollIntervalMs ?? 150;
  const driverPath = deps.driverPath ?? SAFARIDRIVER_PATH;

  const httpPort = await pickPort();
  let bidiPort: number | undefined;
  for (let i = 0; i < MAX_PORT_ATTEMPTS; i++) {
    const candidate = await pickPort();
    if (candidate !== httpPort) {
      bidiPort = candidate;
      break;
    }
  }
  if (bidiPort === undefined) {
    throw new Error(
      `safari-launch-failed: could not pick a BiDi port distinct from HTTP port ${httpPort} ` +
        `after ${MAX_PORT_ATTEMPTS} attempts`,
    );
  }

  const baseUrl = `http://127.0.0.1:${httpPort}`;
  const probeReady =
    deps.probeReady ??
    ((url: string) => new SafariWebDriverClient({ baseUrl: url }).status().then((s) => s.ready));

  const proc = spawnImpl(driverPath, ["-p", String(httpPort), "--bidi", String(bidiPort)]);
  let stderrTail = "";
  let exited = false;
  let exitDetail: string | undefined;
  let spawnError: Error | undefined;

  proc.stderr?.on("data", (chunk) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderrTail = (stderrTail + text).slice(-MAX_STDERR_TAIL);
  });
  proc.once?.("error", (err) => {
    spawnError = err;
  });
  proc.once?.("exit", (code, signal) => {
    exited = true;
    exitDetail =
      code !== null ? `code ${code}` : signal !== null ? `signal ${signal}` : "unknown status";
  });

  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      proc.kill();
    } catch {
      /* already dead */
    }
  };

  const failWithTail = (headline: string): Error => {
    const tail = stderrTail.trim();
    return new Error(tail ? `${headline}: ${tail}` : headline);
  };

  const checkEarlyFailure = (): void => {
    if (spawnError) {
      throw failWithTail(
        `safari-launch-failed: failed to spawn ${driverPath} (${spawnError.message})`,
      );
    }
    if (exited) {
      throw failWithTail(
        `safari-launch-failed: safaridriver exited prematurely (${exitDetail ?? "unknown status"})`,
      );
    }
  };

  const deadline = Date.now() + timeoutMs;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / Math.max(1, intervalMs)));
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      checkEarlyFailure();
      const ready = await probeReady(baseUrl);
      checkEarlyFailure();
      if (ready) {
        return { baseUrl, httpPort, process: proc, stop };
      }
      if (Date.now() >= deadline || attempt + 1 >= maxAttempts) break;
      await sleep(intervalMs);
    }
  } catch (err) {
    stop();
    throw err;
  }
  stop();
  const tail = stderrTail.trim();
  throw new SafariLaunchTimeoutError(timeoutMs, tail || undefined);
}
