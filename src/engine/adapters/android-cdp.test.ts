import { describe, it, expect, vi } from "vitest";
import { AndroidCdpAdapter } from "./android-cdp.js";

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
});
