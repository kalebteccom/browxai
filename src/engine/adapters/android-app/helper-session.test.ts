import { describe, it, expect, vi } from "vitest";
import type { AndroidDeviceIO } from "./device.js";
import { NativeDeviceError } from "./device-error.js";
import type { VerifiedPinchDex } from "./pinch-helper-pins.js";
import type { AndroidPinchProcess } from "./pinch-process.js";
import {
  assertNotClosed,
  disposeAndroidPinchSession,
  ensureDexStaged,
  leaseStagedHelper,
  removeStagedDirBestEffort,
  stateFor,
  triggerAbort,
} from "./helper-session.js";

const DEX: VerifiedPinchDex = {
  path: "/tmp/pinch.dex",
  sha256: "a".repeat(64),
  bytes: 128,
};

function makeProc(): {
  proc: AndroidPinchProcess;
  stop: ReturnType<typeof vi.fn>;
  emitLine: (line: string) => void;
} {
  let onLine: ((line: string) => void) | undefined;
  const stop = vi.fn(async () => ({ code: 143, signal: "SIGTERM", stdout: "", stderr: "" }));
  const proc: AndroidPinchProcess = {
    done: false,
    exited: new Promise(() => undefined),
    onStdoutLine: (listener) => {
      onLine = listener;
    },
    stop,
  };
  return {
    proc,
    stop,
    emitLine: (line) => onLine?.(line),
  };
}

describe("helper-session hardening", () => {
  it("assertNotClosed defaults to gesture_pinch and accepts custom operation", () => {
    const device = { serial: "emulator-5554" };
    const state = stateFor(device);
    state.closed = true;

    expect(() => assertNotClosed(state)).toThrow(/gesture_pinch/);
    expect(() => assertNotClosed(state, "secret_type")).toThrow(/secret_type/);
  });

  it("leaseStagedHelper reports secret_type when session is closed", async () => {
    const device = { serial: "emulator-5554" };
    const state = stateFor(device);
    state.closed = true;
    const io: AndroidDeviceIO = {
      text: vi.fn(async () => ""),
      binary: vi.fn(async () => Buffer.alloc(0)),
    };

    let caught: unknown;
    try {
      await leaseStagedHelper(device, io, DEX, "native-secret-helper-busy");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NativeDeviceError);
    expect((caught as NativeDeviceError).code).toBe("android-pinch-session-closed");
    expect((caught as NativeDeviceError).message).toContain("secret_type");
  });

  it("track(proc) after close stops late proc + remote PID and chains abortPromise without clobbering abortReason", async () => {
    const device = { serial: "emulator-5554" };
    const events: string[] = [];
    const io: AndroidDeviceIO = {
      text: vi.fn(async (args: readonly string[]) => {
        if (args.some((a) => a.includes("rm -rf"))) {
          events.push("rm-rf");
        } else if (args.some((a) => a.includes("4321"))) {
          events.push("kill-4321");
        }
        return "";
      }),
      binary: vi.fn(async () => Buffer.alloc(0)),
    };
    const lease = await leaseStagedHelper(device, io, DEX, "native-secret-helper-busy");
    const state = stateFor(device);

    const existingReason = { code: "orig-code", message: "orig-message" };
    state.closed = true;
    state.abortReason = existingReason;
    let releasePrior!: () => void;
    const existingPromise = new Promise<void>((resolve) => {
      releasePrior = resolve;
    });
    state.abortPromise = existingPromise;

    const { proc, stop, emitLine } = makeProc();
    let resolveStop!: () => void;
    stop.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStop = () => {
            events.push("stop-late");
            resolve({ code: 143, signal: "SIGTERM", stdout: "", stderr: "" });
          };
        }),
    );
    lease.track(proc);
    emitLine("PID:4321");
    expect(state.abortReason).toBe(existingReason);
    expect(stop).toHaveBeenCalledTimes(1);

    // disposeAndroidPinchSession must await the chained abortPromise before rm -rf.
    lease.release();
    const disposing = disposeAndroidPinchSession(device, io, {
      remoteTermGraceMs: 1,
      sleep: async () => undefined,
    });
    await Promise.resolve();
    expect(events).not.toContain("rm-rf");

    releasePrior();
    resolveStop();
    await disposing;
    expect(events.indexOf("stop-late")).toBeLessThan(events.indexOf("rm-rf"));
    expect(events.indexOf("kill-4321")).toBeLessThan(events.indexOf("rm-rf"));

    // When closed with no prior abortPromise, track(proc) triggers a fresh abort.
    state.abortReason = null;
    state.abortPromise = null;
    const second = makeProc();
    lease.track(second.proc);
    await vi.waitFor(() => expect(second.stop).toHaveBeenCalledTimes(1));
    expect(stateFor(device).abortReason?.code).toBe("android-pinch-session-closed");
    expect(stateFor(device).abortPromise).not.toBeNull();
  });

  it("keeps state.staged + cleanupPending=true on rm failure and retries on close", async () => {
    const device = { serial: "emulator-5554" };
    const state = stateFor(device);
    let rmAttempts = 0;
    const io: AndroidDeviceIO = {
      text: vi.fn(async (args: readonly string[]) => {
        if (args.some((a) => a.includes("rm -rf"))) {
          rmAttempts += 1;
          if (rmAttempts === 1) throw new Error("device offline");
        }
        return "";
      }),
      binary: vi.fn(async () => Buffer.alloc(0)),
    };

    await ensureDexStaged(state, io, device.serial, DEX);
    expect(state.staged).toBe(true);
    expect(state.cleanupPending).toBe(false);

    // First cleanup fails -> state remains dirty so close retries.
    await removeStagedDirBestEffort(state, io, device.serial);
    expect(state.staged).toBe(true);
    expect(state.cleanupPending).toBe(true);

    // ensureDexStaged must not skip cleanup/re-stage while cleanupPending is true.
    await ensureDexStaged(state, io, device.serial, DEX);
    expect(rmAttempts).toBe(2);
    expect(state.staged).toBe(true);
    expect(state.cleanupPending).toBe(false);

    // Fail once more, then verify disposeAndroidPinchSession retries and clears state.
    const failOnceIo: AndroidDeviceIO = {
      text: vi.fn(async () => {
        throw new Error("transient drop");
      }),
      binary: vi.fn(async () => Buffer.alloc(0)),
    };
    await removeStagedDirBestEffort(state, failOnceIo, device.serial);
    expect(state.cleanupPending).toBe(true);

    await disposeAndroidPinchSession(device, io);
    expect(rmAttempts).toBe(3);
    expect(state.staged).toBe(false);
    expect(state.stagedSha256).toBeNull();
    expect(state.stagedBytes).toBe(0);
    expect(state.cleanupPending).toBe(false);
  });

  it("triggerAbort preserves the first abortReason and promise", async () => {
    const device = { serial: "emulator-5554" };
    const state = stateFor(device);
    const { proc, stop } = makeProc();
    state.activeProcess = proc;
    const io: AndroidDeviceIO = {
      text: vi.fn(async () => ""),
      binary: vi.fn(async () => Buffer.alloc(0)),
    };
    const p1 = triggerAbort(
      state,
      io,
      device.serial,
      { code: "first", message: "first reason" },
      { graceMs: 1, sleep: async () => undefined },
    );
    const p2 = triggerAbort(
      state,
      io,
      device.serial,
      { code: "second", message: "second reason" },
      { graceMs: 1, sleep: async () => undefined },
    );
    expect(p1).toBe(p2);
    await p1;
    expect(state.abortReason).toEqual({ code: "first", message: "first reason" });
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
