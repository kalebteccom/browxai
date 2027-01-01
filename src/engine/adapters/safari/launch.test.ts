import { describe, it, expect } from "vitest";
import {
  assertSafariAvailable,
  launchSafaridriver,
  SafariUnavailableError,
  SafariLaunchTimeoutError,
  type ProcessLike,
} from "./launch.js";

// The launch orchestration — platform/binary precheck + the readiness poll —
// tested with injected seams (spawn, the readiness probe, the sleep, the port
// pick), entirely WITHOUT safaridriver or macOS. The real IO is covered by the
// Safari-gated keystone.

function fakeProc(): { proc: ProcessLike; killed: () => number } {
  let kills = 0;
  return {
    proc: { pid: 7, kill: () => (kills++, true) },
    killed: () => kills,
  };
}

describe("assertSafariAvailable", () => {
  it("throws when safaridriver is absent and names the checked path", () => {
    expect(() =>
      assertSafariAvailable({
        platform: "darwin",
        driverPath: "/custom/safaridriver",
        binaryExists: () => false,
      }),
    ).toThrow(/not found at \/custom\/safaridriver.*\(\/custom\/safaridriver\)/);
  });
});

function distinctPorts(start = 4444): () => Promise<number> {
  let next = start;
  return async () => next++;
}

describe("launchSafaridriver", () => {
  const base = {
    platform: "darwin" as NodeJS.Platform,
    binaryExists: () => true,
    pickPort: distinctPorts(4444),
    sleep: async () => undefined,
  };

  it("spawns with distinct HTTP and BiDi ports and returns once /status is ready", async () => {
    const { proc } = fakeProc();
    const spawnCalls: string[][] = [];
    let probes = 0;
    const result = await launchSafaridriver({
      ...base,
      pickPort: distinctPorts(4444),
      spawnImpl: (cmd, args) => {
        spawnCalls.push([cmd, ...args]);
        return proc;
      },
      // not ready for the first two polls, then ready
      probeReady: async () => ++probes >= 3,
      pollIntervalMs: 1,
      readinessTimeoutMs: 100,
    });
    expect(result.baseUrl).toBe("http://127.0.0.1:4444");
    expect(spawnCalls[0]?.[0]).toMatch(/safaridriver$/);
    expect(spawnCalls[0]).toEqual(["/usr/bin/safaridriver", "-p", "4444", "--bidi", "4445"]);
    expect(probes).toBe(3);
  });

  it("retries pickPort when bidiPort collides with httpPort", async () => {
    const ports = [4444, 4444, 4444, 4449];
    const spawnCalls: string[][] = [];
    const { proc } = fakeProc();
    await launchSafaridriver({
      ...base,
      pickPort: async () => ports.shift()!,
      spawnImpl: (cmd, args) => {
        spawnCalls.push([cmd, ...args]);
        return proc;
      },
      probeReady: async () => true,
    });
    expect(spawnCalls[0]).toEqual(["/usr/bin/safaridriver", "-p", "4444", "--bidi", "4449"]);
  });

  it("throws when pickPort cannot produce a distinct BiDi port within retry budget", async () => {
    let spawned = false;
    await expect(
      launchSafaridriver({
        ...base,
        pickPort: async () => 4444,
        spawnImpl: () => {
          spawned = true;
          return fakeProc().proc;
        },
        probeReady: async () => true,
      }),
    ).rejects.toThrow(/distinct from HTTP port 4444/);
    expect(spawned).toBe(false);
  });

  it("fails fast with stderr diagnostics when the process exits early", async () => {
    let stderrListener: ((chunk: Buffer | string) => void) | undefined;
    let exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
    let kills = 0;
    let probes = 0;
    const proc: ProcessLike = {
      pid: 9,
      kill: () => (kills++, true),
      stderr: {
        on: (_event, listener) => {
          stderrListener = listener;
        },
      },
      once: (event: string, listener: unknown) => {
        if (event === "exit") {
          exitListener = listener as (code: number | null, signal: NodeJS.Signals | null) => void;
        }
      },
    };
    await expect(
      launchSafaridriver({
        ...base,
        pickPort: distinctPorts(4450),
        spawnImpl: () => proc,
        probeReady: async () => {
          probes++;
          stderrListener?.("address already in use\n");
          exitListener?.(1, null);
          return false;
        },
        pollIntervalMs: 1,
        readinessTimeoutMs: 1000,
      }),
    ).rejects.toThrow(/exited prematurely \(code 1\).*address already in use/);
    expect(probes).toBe(1);
    expect(kills).toBe(1);
  });

  it("fails fast on spawn error (e.g. ENOENT)", async () => {
    let errorListener: ((err: Error) => void) | undefined;
    const proc: ProcessLike = {
      pid: 10,
      kill: () => true,
      once: (event: string, listener: unknown) => {
        if (event === "error") {
          errorListener = listener as (err: Error) => void;
        }
      },
    };
    await expect(
      launchSafaridriver({
        ...base,
        pickPort: distinctPorts(4460),
        spawnImpl: () => proc,
        probeReady: async () => {
          errorListener?.(new Error("spawn ENOENT"));
          return false;
        },
        pollIntervalMs: 1,
        readinessTimeoutMs: 1000,
      }),
    ).rejects.toThrow(/failed to spawn.*spawn ENOENT/);
  });

  it("stops the process and rethrows when probeReady throws", async () => {
    const { proc, killed } = fakeProc();
    await expect(
      launchSafaridriver({
        ...base,
        pickPort: distinctPorts(4470),
        spawnImpl: () => proc,
        probeReady: async () => {
          throw new Error("probe boom");
        },
        pollIntervalMs: 1,
        readinessTimeoutMs: 100,
      }),
    ).rejects.toThrow("probe boom");
    expect(killed()).toBe(1);
  });

  it("kills the process once (idempotent stop) and skips trailing sleep on timeout", async () => {
    const { proc, killed } = fakeProc();
    let sleeps = 0;
    await expect(
      launchSafaridriver({
        ...base,
        pickPort: distinctPorts(4480),
        sleep: async () => {
          sleeps++;
        },
        spawnImpl: () => proc,
        probeReady: async () => false,
        pollIntervalMs: 1_000,
        readinessTimeoutMs: 3_000,
      }),
    ).rejects.toBeInstanceOf(SafariLaunchTimeoutError);
    expect(killed()).toBe(1);
    expect(sleeps).toBe(2);
  });

  it("makes returned stop() idempotent", async () => {
    const { proc, killed } = fakeProc();
    const res = await launchSafaridriver({
      ...base,
      pickPort: distinctPorts(4490),
      spawnImpl: () => proc,
      probeReady: async () => true,
    });
    res.stop();
    res.stop();
    expect(killed()).toBe(1);
  });

  it("fast-fails off-macOS without spawning", async () => {
    let spawned = false;
    await expect(
      launchSafaridriver({
        platform: "linux",
        spawnImpl: () => {
          spawned = true;
          return fakeProc().proc;
        },
      }),
    ).rejects.toBeInstanceOf(SafariUnavailableError);
    expect(spawned).toBe(false);
  });
});
