import { EventEmitter } from "node:events";
import type { Browser } from "playwright-core";
import { describe, it, expect, vi, afterEach } from "vitest";
import { ChromeSocketUnreachableError } from "./adb.js";
import { NativeDeviceError } from "./android-app/device-error.js";
import { AndroidDeviceLeaseTable } from "./android-app/device-leases.js";
import { AndroidCdpAdapter } from "./android-cdp.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("AndroidCdpAdapter: launch refusal (attach-only)", () => {
  it("refuses managed/ephemeral launch with android-launch-not-supported", async () => {
    const adapter = new AndroidCdpAdapter();
    await expect(adapter.launch()).rejects.toThrow(/android-launch-not-supported/);
    await expect(adapter.launch()).rejects.toThrow(/attach/i);
  });
});

describe("AndroidCdpAdapter: attach orchestration (mocked adb + fetch)", () => {
  function recordingRunner(devicesOut: string, foregroundOut?: string) {
    const calls: string[][] = [];
    const runAdb = vi.fn(async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "devices" || (args[0] === "-s" && args[2] === "devices")) return devicesOut;
      if (args.includes("dumpsys") && args.includes("window")) {
        return (
          foregroundOut ??
          "  mCurrentFocus=Window{1234 u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity}\n"
        );
      }
      return "";
    });
    return { runAdb, calls };
  }

  it("forwards the Chrome socket on an emulator then removes the forward when /json/version fails", async () => {
    const { runAdb, calls } = recordingRunner("List of devices attached\nemulator-5554\tdevice\n");
    const fetchJson = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson,
      pickPort: async () => 9333,
      env: {},
    });

    await expect(adapter.attach()).rejects.toThrow(/ECONNREFUSED/);

    expect(calls).toContainEqual([
      "-s",
      "emulator-5554",
      "forward",
      "tcp:9333",
      "localabstract:chrome_devtools_remote",
    ]);
    expect(calls).toContainEqual(["-s", "emulator-5554", "forward", "--remove", "tcp:9333"]);
    expect(fetchJson).toHaveBeenCalledWith("http://127.0.0.1:9333/json/version");
  });

  it("honours an explicit emulator serial through discovery + forward", async () => {
    const { runAdb, calls } = recordingRunner(
      "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n",
    );
    const fetchJson = vi.fn(async () => {
      throw new Error("stop-before-connect");
    });
    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson,
      pickPort: async () => 9001,
      env: {},
    });
    await expect(adapter.attach({ serial: "emulator-5556" })).rejects.toThrow(
      /stop-before-connect/,
    );
    expect(calls).toContainEqual([
      "-s",
      "emulator-5556",
      "forward",
      "tcp:9001",
      "localabstract:chrome_devtools_remote",
    ]);
    expect(calls).toContainEqual(["-s", "emulator-5556", "forward", "--remove", "tcp:9001"]);
  });

  it("refuses an un-allowlisted physical phone before forwarding and never echoes its serial", async () => {
    const { runAdb, calls } = recordingRunner(
      "List of devices attached\nZY223SECRET\tdevice\n192.168.1.42:5555\tdevice\n",
    );
    const fetchJson = vi.fn();
    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson,
      pickPort: async () => 9333,
      env: {},
    });

    let errMsg = "";
    try {
      await adapter.attach();
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain("android-device-not-allowlisted");
    expect(errMsg).not.toContain("ZY223SECRET");
    expect(errMsg).not.toContain("192.168.1.42:5555");
    expect(calls.some((c) => c.includes("forward"))).toBe(false);
    expect(fetchJson).not.toHaveBeenCalled();
  });

  it("allows a physical phone on BROWX_ANDROID_DEVICE_ALLOWLIST when Chrome is frontmost and cleans up forward on failure", async () => {
    const { runAdb, calls } = recordingRunner("List of devices attached\nZY223ALLOW\tdevice\n");
    const fetchJson = vi.fn(async () => {
      throw new Error("socket closed for ZY223ALLOW at 192.168.1.42:5555");
    });
    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson,
      pickPort: async () => 9444,
      env: { BROWX_ANDROID_DEVICE_ALLOWLIST: "ZY223ALLOW" },
    });

    let errMsg = "";
    try {
      await adapter.attach();
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).not.toContain("ZY223ALLOW");
    expect(errMsg).not.toContain("192.168.1.42:5555");
    expect(calls).toContainEqual(["-s", "ZY223ALLOW", "shell", "dumpsys", "window"]);
    expect(calls).toContainEqual([
      "-s",
      "ZY223ALLOW",
      "forward",
      "tcp:9444",
      "localabstract:chrome_devtools_remote",
    ]);
    expect(calls).toContainEqual(["-s", "ZY223ALLOW", "forward", "--remove", "tcp:9444"]);
  });

  it("preserves NativeDeviceError (with .code, no double prefix) and ChromeSocketUnreachableError when masking physical errors", async () => {
    const { runAdb } = recordingRunner("List of devices attached\nZY223ALLOW\tdevice\n");
    const adapterNative = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => {
        throw new NativeDeviceError("custom-code", "boom on ZY223ALLOW at 192.168.1.42:5555");
      },
      pickPort: async () => 9445,
      env: { BROWX_ANDROID_DEVICE_ALLOWLIST: "ZY223ALLOW" },
    });
    let nativeErr: unknown;
    try {
      await adapterNative.attach();
    } catch (err) {
      nativeErr = err;
    }
    expect(nativeErr).toBeInstanceOf(NativeDeviceError);
    expect((nativeErr as NativeDeviceError).code).toBe("custom-code");
    expect((nativeErr as NativeDeviceError).message).toMatch(/^custom-code: /);
    expect((nativeErr as NativeDeviceError).message).not.toContain("custom-code: custom-code:");
    expect((nativeErr as NativeDeviceError).message).not.toContain("ZY223ALLOW");

    const adapterSocket = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => {
        throw new ChromeSocketUnreachableError("refused for ZY223ALLOW at 192.168.1.42:5555");
      },
      pickPort: async () => 9446,
      env: { BROWX_ANDROID_DEVICE_ALLOWLIST: "ZY223ALLOW" },
    });
    let socketErr: unknown;
    try {
      await adapterSocket.attach();
    } catch (err) {
      socketErr = err;
    }
    expect(socketErr).toBeInstanceOf(ChromeSocketUnreachableError);
    expect((socketErr as Error).name).toBe("ChromeSocketUnreachableError");
    expect((socketErr as Error).message).not.toContain("ZY223ALLOW");
    expect((socketErr as Error).message).not.toContain("192.168.1.42:5555");
  });

  it("uses unique default sessionId values on leaseTable.acquire", async () => {
    const { runAdb } = recordingRunner("List of devices attached\nemulator-5554\tdevice\n");
    const sessionIds: string[] = [];
    const leaseTable = {
      acquire: (req: { sessionId: string }) => {
        sessionIds.push(req.sessionId);
        return () => Promise.resolve();
      },
    } as unknown as AndroidDeviceLeaseTable;
    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => {
        throw new Error("stop");
      },
      pickPort: async () => 9447,
      env: {},
    });
    await expect(adapter.attach({ leaseTable })).rejects.toThrow(/stop/);
    await expect(adapter.attach({ leaseTable })).rejects.toThrow(/stop/);
    expect(sessionIds[0]).toMatch(/^android-cdp-[0-9a-f-]{36}$/);
    expect(sessionIds[1]).toMatch(/^android-cdp-[0-9a-f-]{36}$/);
    expect(sessionIds[0]).not.toBe(sessionIds[1]);
  });

  it("removes forward on ambiguous forwardArgs timeout and skips removal on non-ambiguous bind failure", async () => {
    const callsTimeout: string[][] = [];
    const adapterTimeout = new AndroidCdpAdapter({
      runAdb: async (args) => {
        callsTimeout.push([...args]);
        if (args[0] === "devices") return "List of devices attached\nemulator-5554\tdevice\n";
        if (args.includes("forward") && !args.includes("--remove")) {
          throw new Error("adb forward timed out after 10000ms");
        }
        return "";
      },
      fetchJson: vi.fn(),
      pickPort: async () => 9448,
      env: {},
    });
    await expect(adapterTimeout.attach()).rejects.toThrow(/timed out/);
    expect(callsTimeout).toContainEqual(["-s", "emulator-5554", "forward", "--remove", "tcp:9448"]);

    const callsClash: string[][] = [];
    const adapterClash = new AndroidCdpAdapter({
      runAdb: async (args) => {
        callsClash.push([...args]);
        if (args[0] === "devices") return "List of devices attached\nemulator-5554\tdevice\n";
        if (args.includes("forward") && !args.includes("--remove")) {
          throw new Error("cannot bind listener: Address already in use");
        }
        return "";
      },
      fetchJson: vi.fn(),
      pickPort: async () => 9449,
      env: {},
    });
    await expect(adapterClash.attach()).rejects.toThrow(/Address already in use/);
    expect(callsClash.some((c) => c.includes("--remove"))).toBe(false);
  });

  it("aborts pending connectOverCdp, closes late Browser, and cleans up forward + lease", async () => {
    const { runAdb, calls } = recordingRunner("List of devices attached\nemulator-5554\tdevice\n");
    const released = vi.fn(async () => undefined);
    const leaseTable = {
      acquire: () => released,
    } as unknown as AndroidDeviceLeaseTable;
    const closeLate = vi.fn(async () => undefined);
    let resolveConnect!: (b: Browser) => void;
    const controller = new AbortController();

    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => ({
        webSocketDebuggerUrl: "ws://127.0.0.1:9450/devtools/browser/abc",
      }),
      pickPort: async () => 9450,
      connectOverCdp: () =>
        new Promise<Browser>((resolve) => {
          resolveConnect = resolve;
        }),
      env: {},
    });

    const attaching = adapter.attach({ leaseTable, signal: controller.signal });
    await vi.waitFor(() => expect(resolveConnect).toBeDefined());
    controller.abort();

    await expect(attaching).rejects.toThrow(/android-attach-aborted/);
    expect(calls).toContainEqual(["-s", "emulator-5554", "forward", "--remove", "tcp:9450"]);
    expect(released).toHaveBeenCalledTimes(1);

    resolveConnect({ close: closeLate } as unknown as Browser);
    await vi.waitFor(() => expect(closeLate).toHaveBeenCalledTimes(1));
  });

  it("times out hung connectOverCdp and closes late Browser", async () => {
    vi.useFakeTimers();
    const { runAdb, calls } = recordingRunner("List of devices attached\nemulator-5554\tdevice\n");
    const closeLate = vi.fn(async () => undefined);
    let resolveConnect!: (b: Browser) => void;
    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => ({
        webSocketDebuggerUrl: "ws://127.0.0.1:9451/devtools/browser/abc",
      }),
      pickPort: async () => 9451,
      connectOverCdp: () =>
        new Promise<Browser>((resolve) => {
          resolveConnect = resolve;
        }),
      env: {},
    });

    const attaching = adapter.attach();
    const expectation = expect(attaching).rejects.toThrow(/android-cdp-connect/);
    await vi.advanceTimersByTimeAsync(15_001);
    await expectation;

    expect(calls).toContainEqual(["-s", "emulator-5554", "forward", "--remove", "tcp:9451"]);
    resolveConnect({ close: closeLate } as unknown as Browser);
    await Promise.resolve();
    await Promise.resolve();
    expect(closeLate).toHaveBeenCalledTimes(1);
  });

  it("runs idempotent removeForward and releaseLease on unexpected browser disconnect", async () => {
    const { runAdb, calls } = recordingRunner("List of devices attached\nemulator-5554\tdevice\n");
    const released = vi.fn(async () => undefined);
    const leaseTable = {
      acquire: () => released,
    } as unknown as AndroidDeviceLeaseTable;
    const emitter = new EventEmitter();
    const fakeBrowser = Object.assign(emitter, {
      close: vi.fn(async () => undefined),
    }) as unknown as Browser;

    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => ({
        webSocketDebuggerUrl: "ws://127.0.0.1:9452/devtools/browser/abc",
      }),
      pickPort: async () => 9452,
      connectOverCdp: async () => fakeBrowser,
      env: {},
    });

    const handles = await adapter.attach({ leaseTable });
    emitter.emit("disconnected");
    await vi.waitFor(() => expect(released).toHaveBeenCalledTimes(1));

    await handles.removeForward();
    await handles.releaseLease();
    const removes = calls.filter(
      (c) => c.includes("forward") && c.includes("--remove") && c.includes("tcp:9452"),
    );
    expect(removes).toHaveLength(1);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("removes the disconnected listener inside removeForward and tolerates sync late close throws", async () => {
    const { runAdb } = recordingRunner("List of devices attached\nemulator-5554\tdevice\n");
    const emitter = new EventEmitter();
    const offSpy = vi.spyOn(emitter, "off");
    const fakeBrowser = Object.assign(emitter, {
      close: vi.fn(async () => undefined),
    }) as unknown as Browser;

    const adapter = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => ({
        webSocketDebuggerUrl: "ws://127.0.0.1:9453/devtools/browser/abc",
      }),
      pickPort: async () => 9453,
      connectOverCdp: async () => fakeBrowser,
      env: {},
    });

    const handles = await adapter.attach();
    expect(emitter.listenerCount("disconnected")).toBe(1);
    await handles.removeForward();
    expect(offSpy).toHaveBeenCalledWith("disconnected", expect.any(Function));
    expect(emitter.listenerCount("disconnected")).toBe(0);

    let resolveLate!: (b: Browser) => void;
    const ac = new AbortController();
    const adapterSyncThrow = new AndroidCdpAdapter({
      runAdb,
      fetchJson: async () => ({
        webSocketDebuggerUrl: "ws://127.0.0.1:9454/devtools/browser/abc",
      }),
      pickPort: async () => 9454,
      connectOverCdp: () =>
        new Promise<Browser>((resolve) => {
          resolveLate = resolve;
        }),
      env: {},
    });
    const p = adapterSyncThrow.attach({ signal: ac.signal });
    await vi.waitFor(() => expect(resolveLate).toBeDefined());
    ac.abort();
    await expect(p).rejects.toThrow(/android-attach-aborted/);
    const syncClose = vi.fn(() => {
      throw new Error("sync close boom");
    });
    resolveLate({ close: syncClose } as unknown as Browser);
    await vi.waitFor(() => expect(syncClose).toHaveBeenCalledTimes(1));
  });
});
