import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AndroidDevice, type AndroidDeviceIO } from "./device.js";
import { AndroidDeviceRateLimiter } from "./device-limits.js";
import { AndroidPhoneDevice } from "./phone-device.js";
import { ANDROID_PINCH_DEX_PATH_ENV } from "./pinch-helper-pins.js";
import type { AndroidPinchExit, AndroidPinchProcess } from "./pinch-process.js";
import { disposeAndroidPinchSession, extractAppWindowBoundsFromHierarchy } from "./pinch-runner.js";

const tempDirs: string[] = [];

function makeValidOverrideDex(content = "fake-dex-binary-for-unit-tests"): string {
  const dir = mkdtempSync(join(tmpdir(), "browx-pinch-runner-"));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  const dexPath = join(dir, "pinch.dex");
  writeFileSync(dexPath, Buffer.from(content, "utf8"));
  chmodSync(dexPath, 0o400);
  return dexPath;
}

const APP_HIERARCHY =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<hierarchy rotation="0">' +
  '<node index="0" package="com.android.systemui" bounds="[0,0][1080,100]" />' +
  '<node index="1" package="com.acme.app" bounds="[100,200][980,2000]">' +
  '<node index="0" package="com.acme.app" bounds="[120,250][400,400]" />' +
  "</node></hierarchy>";

interface ControllableProcess {
  readonly proc: AndroidPinchProcess;
  readonly stopped: { count: number };
  emitLine(line: string): void;
  finish(exit: AndroidPinchExit): void;
}

function makeControllableProcess(): ControllableProcess {
  const listeners: Array<(line: string) => void> = [];
  const seen: string[] = [];
  let done = false;
  const stopped = { count: 0 };
  let resolveExit!: (exit: AndroidPinchExit) => void;
  const exited = new Promise<AndroidPinchExit>((resolve) => {
    resolveExit = resolve;
  });

  const finish = (exit: AndroidPinchExit): void => {
    if (done) return;
    done = true;
    resolveExit(exit);
  };

  const proc: AndroidPinchProcess = {
    get done() {
      return done;
    },
    exited,
    onStdoutLine(listener) {
      listeners.push(listener);
      for (const line of seen) listener(line);
    },
    stop() {
      stopped.count += 1;
      finish({ code: 143, signal: "SIGTERM", stdout: seen.join("\n"), stderr: "" });
      return exited;
    },
  };

  return {
    proc,
    stopped,
    emitLine(line: string) {
      seen.push(line);
      for (const listener of listeners) listener(line);
    },
    finish,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("extractAppWindowBoundsFromHierarchy", () => {
  it("extracts outermost matching package bounds and ignores other packages", () => {
    expect(extractAppWindowBoundsFromHierarchy(APP_HIERARCHY, "com.acme.app")).toEqual({
      x: 100,
      y: 200,
      width: 880,
      height: 1800,
    });
    expect(extractAppWindowBoundsFromHierarchy(APP_HIERARCHY, "com.other.app")).toBeNull();
    expect(extractAppWindowBoundsFromHierarchy("", "com.acme.app")).toBeNull();
  });

  it("descends past zero-area wrapper nodes while still failing closed when no positive bounds exist", () => {
    const wrapped =
      '<hierarchy rotation="0">' +
      '<node index="0" package="com.acme.app" bounds="[0,0][0,0]">' +
      '<node index="0" package="com.acme.app" bounds="[50,150][1000,1900]" />' +
      "</node></hierarchy>";
    expect(extractAppWindowBoundsFromHierarchy(wrapped, "com.acme.app")).toEqual({
      x: 50,
      y: 150,
      width: 950,
      height: 1750,
    });

    const zeroOnly =
      '<hierarchy rotation="0"><node index="0" package="com.acme.app" bounds="[0,0][0,0]" /></hierarchy>';
    expect(extractAppWindowBoundsFromHierarchy(zeroOnly, "com.acme.app")).toBeNull();
  });
});

describe("AndroidDevice.pinch (emulator lane and close-during-start)", () => {
  it("refuses with native-pinch-needs-multitouch-driver without touching adb when unconfigured", async () => {
    const calls: string[][] = [];
    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        return "";
      },
      binary: async () => Buffer.alloc(0),
    };
    const dev = new AndroidDevice("emulator-5554", io);
    await expect(dev.pinch({ coords: { x: 540, y: 1100 }, scale: 2, env: {} })).rejects.toThrow(
      /native-pinch-needs-multitouch-driver/,
    );
    expect(calls).toEqual([]);
  });

  it("stages once, executes combined verify+exec with rounded args, reuses stage, and cleans up on dispose", async () => {
    const dexPath = makeValidOverrideDex();
    const calls: string[][] = [];
    const spawnCalls: string[][] = [];

    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        if (args.includes("'ro.build.version.sdk'")) return "34\n";
        if (args.includes("wm") && args.includes("size")) return "Physical size: 1080x2220\n";
        return "";
      },
      binary: async () => Buffer.alloc(0),
      spawnPinch: (args) => {
        spawnCalls.push([...args]);
        const ctrl = makeControllableProcess();
        ctrl.emitLine("PID:5151");
        ctrl.finish({ code: 0, signal: null, stdout: "PID:5151\nOK\n", stderr: "" });
        return ctrl.proc;
      },
    };

    const dev = new AndroidDevice("emulator-5554", io);
    const report = await dev.pinch({
      coords: { x: 540.4, y: 1100.6 },
      scale: 2,
      env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
    });

    expect(report).toEqual({
      ok: true,
      coords: { x: 540, y: 1101 },
      scale: 2,
      steps: 12,
      startOffset: 40,
      endOffset: 80,
    });
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.slice(-10)).toEqual([
      "500",
      "1101",
      "460",
      "1101",
      "580",
      "1101",
      "620",
      "1101",
      "240",
      "12",
    ]);

    const pushCountAfterFirst = calls.filter((c) => c.includes("push")).length;
    expect(pushCountAfterFirst).toBe(1);

    // Second pinch reuses the staged directory (no second push or mkdir).
    await dev.pinch({
      coords: { x: 540, y: 1100 },
      scale: 0.5,
      env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
    });
    expect(calls.filter((c) => c.includes("push")).length).toBe(1);
    expect(spawnCalls).toHaveLength(2);

    // Dispose runs guarded rm -rf once.
    await disposeAndroidPinchSession(dev);
    const rmCalls = calls.filter((c) => c.join(" ").includes("rm -rf"));
    expect(rmCalls).toHaveLength(1);
  });

  it("refuses API < 29 and removes staged dir on digest mismatch", async () => {
    const dexPath = makeValidOverrideDex();
    const lowApiDev = new AndroidDevice("emulator-5554", {
      text: async (args) => (args.includes("'ro.build.version.sdk'") ? "28\n" : ""),
      binary: async () => Buffer.alloc(0),
    });
    await expect(
      lowApiDev.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-pinch-api-unsupported/);

    const calls: string[][] = [];
    const tamperDev = new AndroidDevice("emulator-5554", {
      text: async (args) => {
        calls.push([...args]);
        if (args.includes("'ro.build.version.sdk'")) return "34\n";
        if (args.includes("wm") && args.includes("size")) return "Physical size: 1080x2220\n";
        return "";
      },
      binary: async () => Buffer.alloc(0),
      spawnPinch: () => {
        const ctrl = makeControllableProcess();
        ctrl.finish({
          code: 1,
          signal: null,
          stdout: "ERR:digest-mismatch:sha256-mismatch\n",
          stderr: "",
        });
        return ctrl.proc;
      },
    });
    await expect(
      tamperDev.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-pinch-digest-mismatch/);
    expect(calls.some((c) => c.join(" ").includes("rm -rf"))).toBe(true);
  });

  it("refuses overlapping pinch with android-pinch-in-progress and handles close-during-push cleanly", async () => {
    const dexPath = makeValidOverrideDex();
    const calls: string[][] = [];
    let pushStarted!: () => void;
    const pushStartedPromise = new Promise<void>((resolve) => {
      pushStarted = resolve;
    });
    let releasePush!: () => void;
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve;
    });
    let spawnCount = 0;

    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        if (args.includes("'ro.build.version.sdk'")) return "34\n";
        if (args.includes("wm") && args.includes("size")) return "Physical size: 1080x2220\n";
        if (args.includes("push")) {
          pushStarted();
          await pushGate;
          return "1 file pushed.\n";
        }
        return "";
      },
      binary: async () => Buffer.alloc(0),
      spawnPinch: () => {
        spawnCount += 1;
        return makeControllableProcess().proc;
      },
    };

    const dev = new AndroidDevice("emulator-5554", io);
    const first = dev.pinch({
      coords: { x: 540, y: 1100 },
      scale: 2,
      env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
    });
    await pushStartedPromise;

    // Overlapping pinch rejects immediately without touching adb.
    await expect(
      dev.pinch({
        coords: { x: 540, y: 1100 },
        scale: 1.5,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-pinch-in-progress/);

    // Close during push waits for staging to unwind and removes the staged dir.
    const disposePromise = disposeAndroidPinchSession(dev);
    releasePush();

    await expect(first).rejects.toThrow(/android-pinch-session-closed/);
    await disposePromise;
    expect(spawnCount).toBe(0);
    expect(calls.some((c) => c.join(" ").includes("rm -rf"))).toBe(true);
  });

  it("stops active child and sends PID-verified TERM then KILL on close-during-exec", async () => {
    const dexPath = makeValidOverrideDex();
    const calls: string[][] = [];
    const ctrl = makeControllableProcess();
    let launched!: () => void;
    const launchedPromise = new Promise<void>((resolve) => {
      launched = resolve;
    });

    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        if (args.includes("'ro.build.version.sdk'")) return "34\n";
        if (args.includes("wm") && args.includes("size")) return "Physical size: 1080x2220\n";
        return "";
      },
      binary: async () => Buffer.alloc(0),
      spawnPinch: () => {
        ctrl.emitLine("PID:7777");
        launched();
        return ctrl.proc;
      },
    };

    const dev = new AndroidDevice("emulator-5554", io);
    const running = dev.pinch({
      coords: { x: 540, y: 1100 },
      scale: 2,
      env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
    });
    await launchedPromise;

    await disposeAndroidPinchSession(dev, io, { remoteTermGraceMs: 0, sleep: async () => {} });
    await expect(running).rejects.toThrow(/android-pinch-session-closed/);
    expect(ctrl.stopped.count).toBe(1);

    const joined = calls.map((c) => c.join(" "));
    expect(joined.some((l) => l.includes("kill -TERM") && l.endsWith("7777"))).toBe(true);
    expect(joined.some((l) => l.includes("kill -9") && l.endsWith("7777"))).toBe(true);
    expect(joined.some((l) => l.includes("rm -rf"))).toBe(true);
  });
});

describe("AndroidPhoneDevice.pinch (physical device G2/G3/G5/G6/G7/G10)", () => {
  const PHYSICAL_SERIAL = "192.168.1.99:5555";

  function makePhone(
    opts: {
      foreground?: () => string;
      hierarchy?: string;
      maxInputs?: number;
      spawnPinch?: (args: readonly string[]) => AndroidPinchProcess;
    } = {},
  ) {
    const calls: string[][] = [];
    const fgFn = opts.foreground ?? (() => "  mCurrentFocus=Window{1 u0 com.acme.app/.Main}\n");
    const io: AndroidDeviceIO = {
      text: async (args) => {
        calls.push([...args]);
        if (args.includes("dumpsys") && args.includes("window")) return fgFn();
        if (args.includes("'ro.build.version.sdk'")) return "34\n";
        if (args.includes("wm") && args.includes("size")) return "Physical size: 1080x2220\n";
        return "";
      },
      binary: async (args) => {
        calls.push([...args]);
        if (args.includes("uiautomator")) {
          return Buffer.from(
            `${opts.hierarchy ?? APP_HIERARCHY}\nUI hierchary dumped to: /dev/tty\n`,
            "utf8",
          );
        }
        return Buffer.alloc(0);
      },
      ...(opts.spawnPinch ? { spawnPinch: opts.spawnPinch } : {}),
    };
    const limits = new AndroidDeviceRateLimiter({
      input: opts.maxInputs ?? 10,
      inputsPerSecond: 10,
      launch: 10,
      install: 10,
      deepLink: 10,
    });
    const phone = new AndroidPhoneDevice({
      serial: PHYSICAL_SERIAL,
      io,
      apps: ["com.acme.app"],
      appId: "com.acme.app",
      schemes: [],
      limits,
      sleep: async () => {},
      pinchPollIntervalMs: 15,
      pinchTermGraceMs: 0,
    });
    return { phone, calls, limits };
  }

  it("enforces G2 pre-launch foreground fence and G6 live app-window bounds without burning quota", async () => {
    const dexPath = makeValidOverrideDex();
    const { phone: offListPhone, calls: offCalls } = makePhone({
      foreground: () => "  mCurrentFocus=Window{1 u0 com.other.app/.Main}\n",
    });
    await expect(
      offListPhone.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-device-foreground-not-allowed/);
    expect(offCalls.some((c) => c.includes("push"))).toBe(false);

    // App window in APP_HIERARCHY is x=[100..979], y=[200..1999].
    // coords (120, 1100) with startOffset 40 -> p0Start.x = 80 < 100 (outside app window, inside display).
    // Even if a caller supplies a spoofed wide req.appBounds, live hierarchy bounds MUST win.
    const { phone: boundsPhone, calls: boundsCalls } = makePhone();
    await expect(
      boundsPhone.pinch({
        coords: { x: 120, y: 1100 },
        scale: 1,
        startOffset: 40,
        appBounds: { x: 0, y: 0, width: 1080, height: 2220 },
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-pinch-out-of-bounds/);
    expect(boundsCalls.some((c) => c.includes("push"))).toBe(false);
  });

  it("issues remote kill -TERM immediately in parallel without waiting for local proc.stop() to settle", async () => {
    const dexPath = makeValidOverrideDex();
    let fgText = "  mCurrentFocus=Window{1 u0 com.acme.app/.Main}\n";
    let termObservedBeforeLocalExit = false;
    let releaseLocalStop!: () => void;
    const localStopGate = new Promise<void>((resolve) => {
      releaseLocalStop = resolve;
    });
    let localStopSettled = false;

    const listeners: Array<(line: string) => void> = [];
    const seen: string[] = [];
    let resolveExit!: (exit: AndroidPinchExit) => void;
    const exited = new Promise<AndroidPinchExit>((resolve) => {
      resolveExit = resolve;
    });
    const slowStopProc: AndroidPinchProcess = {
      get done() {
        return localStopSettled;
      },
      exited,
      onStdoutLine(l) {
        listeners.push(l);
        for (const s of seen) l(s);
      },
      stop() {
        void localStopGate.then(() => {
          localStopSettled = true;
          resolveExit({ code: 143, signal: "SIGTERM", stdout: seen.join("\n"), stderr: "" });
        });
        return exited;
      },
    };

    const io: AndroidDeviceIO = {
      text: async (args) => {
        const joined = args.join(" ");
        if (joined.includes("kill -TERM") && joined.endsWith("6161")) {
          termObservedBeforeLocalExit = !localStopSettled;
          releaseLocalStop();
        }
        if (args.includes("dumpsys") && args.includes("window")) return fgText;
        if (args.includes("'ro.build.version.sdk'")) return "34\n";
        if (args.includes("wm") && args.includes("size")) return "Physical size: 1080x2220\n";
        return "";
      },
      binary: async (args) =>
        args.includes("uiautomator")
          ? Buffer.from(`${APP_HIERARCHY}\nUI hierchary dumped to: /dev/tty\n`, "utf8")
          : Buffer.alloc(0),
      spawnPinch: () => {
        seen.push("PID:6161");
        for (const l of listeners) l("PID:6161");
        fgText = "  mCurrentFocus=Window{2 u0 com.android.settings/.Settings}\n";
        return slowStopProc;
      },
    };

    const phone = new AndroidPhoneDevice({
      serial: PHYSICAL_SERIAL,
      io,
      apps: ["com.acme.app"],
      appId: "com.acme.app",
      schemes: [],
      limits: new AndroidDeviceRateLimiter({
        input: 10,
        inputsPerSecond: 10,
        launch: 10,
        install: 10,
        deepLink: 10,
      }),
      sleep: async () => {},
      pinchPollIntervalMs: 15,
      pinchTermGraceMs: 0,
    });

    await expect(
      phone.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        steps: 12,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-device-foreground-not-allowed/);
    expect(termObservedBeforeLocalExit).toBe(true);
  });

  it("aborts mid-gesture on G3 foreground switch with PID-verified TERM -> KILL and zero serial leak", async () => {
    const dexPath = makeValidOverrideDex();
    let fgText = "  mCurrentFocus=Window{1 u0 com.acme.app/.Main}\n";
    const ctrl = makeControllableProcess();

    const { phone, calls } = makePhone({
      foreground: () => fgText,
      spawnPinch: () => {
        ctrl.emitLine("PID:8282");
        // Flip focus off-list as soon as helper launches so G3 poller catches it.
        fgText = "  mCurrentFocus=Window{2 u0 com.android.settings/.Settings}\n";
        return ctrl.proc;
      },
    });

    let errMsg = "";
    try {
      await phone.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        steps: 12,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }

    expect(errMsg).toContain("android-device-foreground-not-allowed");
    expect(errMsg).not.toContain(PHYSICAL_SERIAL);
    expect(ctrl.stopped.count).toBe(1);

    const joined = calls.map((c) => c.join(" "));
    expect(joined.some((l) => l.includes("kill -TERM") && l.endsWith("8282"))).toBe(true);
    expect(joined.some((l) => l.includes("kill -9") && l.endsWith("8282"))).toBe(true);
  });

  it("shares G5 input rate limit and maps post-dispatch transport drop to android-device-input-unconfirmed", async () => {
    const dexPath = makeValidOverrideDex();
    const { phone: cappedPhone } = makePhone({ maxInputs: 0 });
    await expect(
      cappedPhone.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      }),
    ).rejects.toThrow(/android-device-rate-limit/);

    const { phone: dropPhone } = makePhone({
      spawnPinch: () => {
        const ctrl = makeControllableProcess();
        ctrl.finish({
          code: 1,
          signal: null,
          stdout: "",
          stderr: `error: device '${PHYSICAL_SERIAL}' offline\nsecond line`,
        });
        return ctrl.proc;
      },
    });
    let dropErr = "";
    try {
      await dropPhone.pinch({
        coords: { x: 540, y: 1100 },
        scale: 2,
        env: { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath },
      });
    } catch (err) {
      dropErr = err instanceof Error ? err.message : String(err);
    }
    expect(dropErr).toContain("android-device-input-unconfirmed");
    expect(dropErr).not.toContain(PHYSICAL_SERIAL);
  });
});
