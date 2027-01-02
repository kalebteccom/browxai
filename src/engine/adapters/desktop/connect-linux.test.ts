// Linux helper connector unit tests: env allowlist filtering, digest check
// before spawn, and child/socket cleanup on close.

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLinuxHelperEnv,
  connectLinuxHelper,
  detectLinuxDisplaySession,
  LINUX_HELPER_ALLOWED_ENV,
  removeLiveSockDirs,
  resolveVerifiedLinuxHelper,
  waitForSocketReady,
} from "./connect-linux.js";
import { fakeHelper } from "./__fixtures__/fake-helper.js";
import { HELPER_PATH_ENV } from "./helper-pins.js";
import type { HelperLayoutContext } from "./helper-layout.js";
import { log } from "../../../util/logging.js";

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-conn-linux-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

function testUid(): number | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === 0 ? undefined : uid;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("connect-linux", () => {
  it("forwards only the 7 allowlisted environment variables to the helper", () => {
    const filtered = buildLinuxHelperEnv({
      DISPLAY: ":99",
      WAYLAND_DISPLAY: "wayland-0",
      XDG_SESSION_TYPE: "wayland",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XAUTHORITY: "/home/u/.Xauthority",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
      SECRET_TOKEN: "must-not-leak",
      PATH: "/usr/bin",
      HOME: "/home/u",
    });
    expect(Object.keys(filtered).sort()).toEqual([...LINUX_HELPER_ALLOWED_ENV].sort());
    expect(filtered.WAYLAND_DISPLAY).toBe("wayland-0");
    expect(filtered.XDG_SESSION_TYPE).toBe("wayland");
    expect(filtered.SECRET_TOKEN).toBeUndefined();
    expect(filtered.PATH).toBeUndefined();
  });

  it("spawns the verified override binary with a 0700 socket dir and cleans up on close", async () => {
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper");
    writeFileSync(bin, "binary");
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    const ctx: HelperLayoutContext = {
      env: {
        [HELPER_PATH_ENV]: bin,
        DISPLAY: ":99",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
        UNRELATED_SECRET: "nope",
      },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    let spawnedBinary = "";
    let spawnedArgs: readonly string[] = [];
    let spawnedEnv: Record<string, string> = {};
    let killed = false;
    let capturedSocketPath = "";

    const rawChild = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill() {
        killed = true;
        rawChild.killed = true;
        rawChild.signalCode = "SIGTERM";
        rawChild.emit("exit", null, "SIGTERM");
        return true;
      },
    });
    const fakeChild = rawChild as unknown as ChildProcess;

    const { transport } = fakeHelper();
    const driver = await connectLinuxHelper({
      ctx,
      arch: "x64",
      spawn: (b, args, env) => {
        spawnedBinary = b;
        spawnedArgs = args;
        spawnedEnv = env;
        return fakeChild;
      },
      connectSocket: (socketPath) => {
        capturedSocketPath = socketPath;
        return Promise.resolve(transport);
      },
    });

    expect(spawnedBinary).toBe(bin);
    expect(spawnedArgs).toEqual(["--socket", capturedSocketPath]);
    expect(spawnedEnv).toEqual({
      DISPLAY: ":99",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
    });

    const hello = await driver.hello();
    expect(hello.protocol).toBe(1);

    const sockDir = dirname(capturedSocketPath);
    expect(existsSync(sockDir)).toBe(true);
    await driver.close();
    expect(killed).toBe(true);
    expect(existsSync(sockDir)).toBe(false);
  });

  it.each([
    ["an X11", { DISPLAY: ":99" }, 10_000],
    ["an XWayland", { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }, 100_000],
    ["a Wayland", { WAYLAND_DISPLAY: "wayland-0" }, 100_000],
  ])("gives input on %s session the time its helper can take", async (_label, display, limit) => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper");
    writeFileSync(bin, "binary");
    if (process.platform !== "win32") chmodSync(bin, 0o755);
    const child = Object.assign(new EventEmitter(), {
      exitCode: 0,
      signalCode: null,
    }) as unknown as ChildProcess;
    const { helper, transport } = fakeHelper();
    helper.never("text");
    try {
      const driver = await connectLinuxHelper({
        ctx: {
          env: { [HELPER_PATH_ENV]: bin, ...display },
          home: dir,
          platform: "linux",
          uid: testUid(),
        },
        arch: "x64",
        spawn: () => child,
        connectSocket: () => Promise.resolve(transport),
      });
      await driver.hello();
      vi.useFakeTimers();
      let settled = false;
      const call = driver.text({ pid: 100, windowId: "w1" }, "a").catch((e: Error) => {
        settled = true;
        return e;
      });
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(String(await call)).toContain("desktop-helper-timeout");
      vi.useRealTimers();
      await driver.close();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("trims allowlisted environment values and drops whitespace-only entries", () => {
    const filtered = buildLinuxHelperEnv({
      DISPLAY: "  :99  ",
      WAYLAND_DISPLAY: "   ",
      XDG_SESSION_TYPE: "  x11\n",
      DBUS_SESSION_BUS_ADDRESS: "\t",
    });
    expect(filtered).toEqual({
      DISPLAY: ":99",
      XDG_SESSION_TYPE: "x11",
    });
  });

  it("classifies Linux display sessions and D-Bus session bus presence", () => {
    expect(detectLinuxDisplaySession({})).toEqual({ session: "none", hasDbusSessionBus: false });
    expect(detectLinuxDisplaySession({ DISPLAY: "   ", WAYLAND_DISPLAY: " " })).toEqual({
      session: "none",
      hasDbusSessionBus: false,
    });
    expect(
      detectLinuxDisplaySession({
        DISPLAY: ":99",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      }),
    ).toEqual({ session: "x11", hasDbusSessionBus: true });
    expect(detectLinuxDisplaySession({ WAYLAND_DISPLAY: "wayland-0" })).toEqual({
      session: "wayland",
      hasDbusSessionBus: false,
    });
    expect(
      detectLinuxDisplaySession({
        WAYLAND_DISPLAY: " wayland-0 ",
        DISPLAY: " :0 ",
        DBUS_SESSION_BUS_ADDRESS: "  ",
      }),
    ).toEqual({ session: "xwayland", hasDbusSessionBus: false });
    expect(detectLinuxDisplaySession({ XDG_SESSION_TYPE: " WAYLAND ", DISPLAY: ":0" })).toEqual({
      session: "xwayland",
      hasDbusSessionBus: false,
    });
  });

  it("refuses off-Linux hosts with linux-app-os-unsupported", async () => {
    const dir = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: { DISPLAY: ":99" },
      home: dir,
      platform: "darwin",
      uid: testUid(),
    };
    await expect(resolveVerifiedLinuxHelper({ ctx, arch: "arm64" })).rejects.toThrow(
      /^linux-app-os-unsupported: /,
    );
    await expect(connectLinuxHelper({ ctx, arch: "arm64" })).rejects.toThrow(
      /^linux-app-os-unsupported: /,
    );
  });

  it("fails fast on headless sessions and warns on pure Wayland sessions", async () => {
    const dir = makeTempDir();
    const headlessCtx: HelperLayoutContext = {
      env: {},
      home: dir,
      platform: "linux",
      uid: testUid(),
    };
    await expect(connectLinuxHelper({ ctx: headlessCtx, arch: "x64" })).rejects.toThrow(
      /^linux-app-no-x11: .*(?:Wayland|xvfb-run)/,
    );

    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const waylandCtx: HelperLayoutContext = {
        env: {
          WAYLAND_DISPLAY: "wayland-0",
          XDG_SESSION_TYPE: "wayland",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
        },
        home: dir,
        platform: "linux",
        uid: testUid(),
      };
      await expect(connectLinuxHelper({ ctx: waylandCtx, arch: "x64" })).rejects.toThrow(
        /^linux-app-helper-missing: /,
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("pure Wayland session detected"),
        expect.objectContaining({ waylandDisplay: "wayland-0" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("logs warnings for XWayland and missing DBUS_SESSION_BUS_ADDRESS", async () => {
    const dir = makeTempDir();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const ctx: HelperLayoutContext = {
        env: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
        home: dir,
        platform: "linux",
        uid: testUid(),
      };
      await expect(connectLinuxHelper({ ctx, arch: "x64" })).rejects.toThrow(
        /^linux-app-helper-missing: /,
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("XWayland session detected"),
        expect.objectContaining({ display: ":0", waylandDisplay: "wayland-0" }),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("DBUS_SESSION_BUS_ADDRESS"));
    } finally {
      warn.mockRestore();
    }
  });

  it("cleans up the socket directory if spawn throws synchronously", async () => {
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper");
    writeFileSync(bin, "binary");
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    const ctx: HelperLayoutContext = {
      env: {
        [HELPER_PATH_ENV]: bin,
        DISPLAY: ":99",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
      },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    let capturedSockDir = "";
    await expect(
      connectLinuxHelper({
        ctx,
        arch: "x64",
        spawn: (_b, args) => {
          capturedSockDir = dirname(args[1]!);
          throw new Error("spawn boom");
        },
      }),
    ).rejects.toThrow("spawn boom");
    expect(capturedSockDir).not.toBe("");
    expect(existsSync(capturedSockDir)).toBe(false);
  });

  it("runs idempotent cleanup when the underlying transport closes unexpectedly", async () => {
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper");
    writeFileSync(bin, "binary");
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    const ctx: HelperLayoutContext = {
      env: {
        [HELPER_PATH_ENV]: bin,
        DISPLAY: ":99",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
      },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    let killCalls = 0;
    let capturedSocketPath = "";
    const rawChild = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill() {
        killCalls += 1;
        rawChild.killed = true;
        rawChild.signalCode = "SIGTERM";
        rawChild.emit("exit", null, "SIGTERM");
        return true;
      },
    });
    const { transport } = fakeHelper();
    const driver = await connectLinuxHelper({
      ctx,
      arch: "x64",
      spawn: () => rawChild as unknown as ChildProcess,
      connectSocket: (socketPath) => {
        capturedSocketPath = socketPath;
        return Promise.resolve(transport);
      },
    });

    const sockDir = dirname(capturedSocketPath);
    expect(existsSync(sockDir)).toBe(true);
    transport.close();
    expect(killCalls).toBe(1);
    expect(existsSync(sockDir)).toBe(false);
    await driver.close();
    expect(killCalls).toBe(1);
  });

  it("clears SIGKILL escalation on graceful exit and escalates after 500 ms otherwise", async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir();
      const bin = join(dir, "browxai-desktop-helper");
      writeFileSync(bin, "binary");
      if (process.platform !== "win32") chmodSync(bin, 0o755);
      const ctx: HelperLayoutContext = {
        env: {
          [HELPER_PATH_ENV]: bin,
          DISPLAY: ":99",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
        },
        home: dir,
        platform: "linux",
        uid: testUid(),
      };

      const gracefulSignals: Array<NodeJS.Signals | number | undefined> = [];
      let gracefulSockDir = "";
      const graceful = Object.assign(new EventEmitter(), {
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill(sig?: NodeJS.Signals | number) {
          gracefulSignals.push(sig);
          graceful.killed = true;
          return true;
        },
      });
      const d1 = await connectLinuxHelper({
        ctx,
        arch: "x64",
        spawn: () => graceful as unknown as ChildProcess,
        connectSocket: (socketPath) => {
          gracefulSockDir = dirname(socketPath);
          return Promise.resolve(fakeHelper().transport);
        },
      });
      await d1.close();
      expect(existsSync(gracefulSockDir)).toBe(true);
      graceful.exitCode = 0;
      graceful.emit("exit", 0, null);
      expect(existsSync(gracefulSockDir)).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(gracefulSignals).toEqual(["SIGTERM"]);

      const stubbornSignals: Array<NodeJS.Signals | number | undefined> = [];
      let stubbornSockDir = "";
      const stubborn = Object.assign(new EventEmitter(), {
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill(sig?: NodeJS.Signals | number) {
          stubbornSignals.push(sig);
          stubborn.killed = true;
          return true;
        },
      });
      const d2 = await connectLinuxHelper({
        ctx,
        arch: "x64",
        spawn: () => stubborn as unknown as ChildProcess,
        connectSocket: (socketPath) => {
          stubbornSockDir = dirname(socketPath);
          return Promise.resolve(fakeHelper().transport);
        },
      });
      await d2.close();
      expect(stubbornSignals).toEqual(["SIGTERM"]);
      expect(existsSync(stubbornSockDir)).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(stubbornSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(existsSync(stubbornSockDir)).toBe(false);

      let throwingSockDir = "";
      const throwingChild = Object.assign(new EventEmitter(), {
        killed: false,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill() {
          throw new Error("ESRCH");
        },
      });
      const d3 = await connectLinuxHelper({
        ctx,
        arch: "x64",
        spawn: () => throwingChild as unknown as ChildProcess,
        connectSocket: (socketPath) => {
          throwingSockDir = dirname(socketPath);
          return Promise.resolve(fakeHelper().transport);
        },
      });
      await d3.close();
      expect(throwingChild.listenerCount("exit")).toBe(0);
      expect(existsSync(throwingSockDir)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes socket directories synchronously on process exit, with one listener", async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir();
      const bin = join(dir, "browxai-desktop-helper");
      writeFileSync(bin, "binary");
      if (process.platform !== "win32") chmodSync(bin, 0o755);
      const ctx: HelperLayoutContext = {
        env: {
          [HELPER_PATH_ENV]: bin,
          DISPLAY: ":99",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
        },
        home: dir,
        platform: "linux",
        uid: testUid(),
      };
      const sockDirs: string[] = [];
      const connect = () =>
        connectLinuxHelper({
          ctx,
          arch: "x64",
          // Ignores SIGTERM, so its directory waits for the grace timer.
          spawn: () =>
            Object.assign(new EventEmitter(), {
              killed: false,
              exitCode: null,
              signalCode: null,
              kill: () => true,
            }) as unknown as ChildProcess,
          connectSocket: (socketPath) => {
            sockDirs.push(dirname(socketPath));
            return Promise.resolve(fakeHelper().transport);
          },
        });
      const closing = await connect();
      await connect();
      await closing.close();
      expect(sockDirs.map((d) => existsSync(d))).toEqual([true, true]);
      expect(process.listeners("exit").filter((l) => l === removeLiveSockDirs)).toHaveLength(1);

      removeLiveSockDirs();
      expect(sockDirs.map((d) => existsSync(d))).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(600);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses with linux-app-helper-missing when no override or published pin exists", async () => {
    const dir = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: { DISPLAY: ":99", DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus" },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };
    await expect(connectLinuxHelper({ ctx, arch: "x64" })).rejects.toThrow(
      /^linux-app-helper-missing: /,
    );
  });
});

describe("waitForSocketReady", () => {
  function makeChild() {
    let resumed = false;
    const stderr = Object.assign(new EventEmitter(), {
      resume() {
        resumed = true;
      },
    });
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stderr,
    });
    return {
      child: child as unknown as ChildProcess,
      emitter: child,
      stderr,
      wasResumed: () => resumed,
    };
  }

  it("handles chunk-split readiness markers, cleans up listeners, resumes stderr, and guards post-ready errors", async () => {
    const dir = makeTempDir();
    const socketPath = join(dir, "helper.sock");
    writeFileSync(socketPath, "");
    const { child, emitter, stderr, wasResumed } = makeChild();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const wait = waitForSocketReady(child, socketPath, 500);
      stderr.emit("data", Buffer.from("browxai-desktop-"));
      stderr.emit("data", Buffer.from("helper: listening\n"));
      await wait;
      expect(stderr.listenerCount("data")).toBe(0);
      expect(wasResumed()).toBe(true);
      expect(() => emitter.emit("error", new Error("late error"))).not.toThrow();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("helper process error after startup"),
        expect.objectContaining({ error: "late error" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects immediately when child already exited", async () => {
    const dir = makeTempDir();
    const { child, emitter } = makeChild();
    emitter.exitCode = 2;
    await expect(waitForSocketReady(child, join(dir, "missing.sock"), 500)).rejects.toThrow(
      /^desktop-helper-closed: .*code=2/,
    );
  });

  it("rejects on spawn error and early exit with stderr tail", async () => {
    const dir = makeTempDir();
    const first = makeChild();
    const p1 = waitForSocketReady(first.child, join(dir, "missing.sock"), 500);
    first.emitter.emit("error", new Error("ENOENT"));
    await expect(p1).rejects.toThrow(/^desktop-helper-closed: .*ENOENT/);

    const second = makeChild();
    const p2 = waitForSocketReady(second.child, join(dir, "missing.sock"), 500);
    second.stderr.emit("data", "cannot open display :99\n");
    second.emitter.emit("exit", 1, null);
    await expect(p2).rejects.toThrow(/^desktop-helper-closed: .*cannot open display :99/);
  });

  it("appends stderr tail on timeout", async () => {
    const dir = makeTempDir();
    const { child, stderr, wasResumed } = makeChild();
    const p = waitForSocketReady(child, join(dir, "missing.sock"), 40);
    stderr.emit("data", "waiting for dbus\n");
    await expect(p).rejects.toThrow(/^desktop-helper-timeout: .*waiting for dbus/);
    expect(stderr.listenerCount("data")).toBe(0);
    expect(wasResumed()).toBe(true);
  });
});
