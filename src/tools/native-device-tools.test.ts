// `app_install` reads its bundle from under $BROWX_WORKSPACE only.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AndroidEmulatorAdapter } from "../engine/adapters/android-app/emulator.js";
import { NativeDeviceError } from "../engine/adapters/android-app/device-error.js";
import type { ToolResponse } from "./host.js";
import { registerNativeDeviceTools, resolveAppBundlePath } from "./native-device-tools.js";

vi.mock("../engine/adapters/ios/simulator.js", () => ({
  listSimulators: vi.fn(async () => []),
}));
vi.mock("../engine/adapters/ios/device-discovery.js", () => ({
  listIosDevices: vi.fn(async () => ({ iosDevices: [], iosDevicesNotAllowed: 0 })),
}));

let tmp: string;
let ws: string;
let outside: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browxai-app-install-"));
  ws = join(tmp, "ws");
  outside = join(tmp, "outside");
  mkdirSync(ws);
  mkdirSync(outside);
  writeFileSync(join(outside, "real.apk"), "x");
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** The refusal with the caller's input swapped out, so two refusals compare. */
const refusal = (p: string): string => {
  try {
    resolveAppBundlePath(ws, p);
  } catch (err) {
    return (err as Error).message.replace(`"${p}"`, '"<p>"');
  }
  throw new Error(`expected "${p}" to be refused`);
};

describe("resolveAppBundlePath", () => {
  it("resolves a workspace-relative bundle to its absolute path", () => {
    mkdirSync(join(ws, "apps"));
    writeFileSync(join(ws, "apps", "a.apk"), "x");
    expect(resolveAppBundlePath(ws, "apps/a.apk")).toBe(join(ws, "apps", "a.apk"));
  });

  it("refuses a path that starts with a dash", () => {
    expect(() => resolveAppBundlePath(ws, "-r")).toThrow(/inside \$BROWX_WORKSPACE/);
    expect(() => resolveAppBundlePath(ws, "--user=0")).toThrow(/inside \$BROWX_WORKSPACE/);
  });

  it("refuses an absolute path and a ../ path outside the workspace", () => {
    expect(() => resolveAppBundlePath(ws, join(outside, "real.apk"))).toThrow(
      /inside \$BROWX_WORKSPACE/,
    );
    expect(() => resolveAppBundlePath(ws, "../outside/real.apk")).toThrow(
      /inside \$BROWX_WORKSPACE/,
    );
  });

  it("refuses a symlink inside the workspace that leads out of it", () => {
    symlinkSync(outside, join(ws, "link"));
    expect(() => resolveAppBundlePath(ws, "link/real.apk")).toThrow(/inside \$BROWX_WORKSPACE/);
  });

  it("words the refusal the same whether the outside path exists or not", () => {
    expect(refusal(join(outside, "real.apk"))).toBe(refusal(join(outside, "missing.apk")));
    expect(refusal("../outside/real.apk")).toBe(refusal("../outside/missing.apk"));
    symlinkSync(outside, join(ws, "link"));
    expect(refusal("link/real.apk")).toBe(refusal("link/missing.apk"));
  });

  it("refuses a path containing a NUL byte", () => {
    expect(() => resolveAppBundlePath(ws, "apps/a.apk\0.png")).toThrow(/inside \$BROWX_WORKSPACE/);
    expect(() => resolveAppBundlePath(ws, "\0")).toThrow(/inside \$BROWX_WORKSPACE/);
    expect(refusal("apps/a.apk\0.png")).toBe(refusal("../outside/missing.apk"));
  });
});

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function deviceListHandler(): Handler {
  const handlers: Record<string, Handler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => null,
    entryFor: async () => {
      throw new Error("unexpected entryFor");
    },
    targetFor: () => {
      throw new Error("unexpected targetFor");
    },
    workspace: { root: ws },
  };
  registerNativeDeviceTools(host as never);
  const fn = handlers.device_list;
  if (!fn) throw new Error("device_list was not registered");
  return fn;
}

describe("device_list", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("falls back to an empty Android device list when adb is missing", async () => {
    vi.spyOn(AndroidEmulatorAdapter.prototype, "listDevices").mockRejectedValue(
      new NativeDeviceError("adb-missing", "adb not found on PATH"),
    );
    vi.spyOn(AndroidEmulatorAdapter.prototype, "avds").mockResolvedValue([]);

    const res = await deviceListHandler()({});
    const item = res.content[0];
    expect(item?.type).toBe("text");
    const body = JSON.parse((item as { text: string }).text) as Record<string, unknown>;
    expect(body).toMatchObject({
      ok: true,
      devices: [],
      androidDevicesNotAllowed: 0,
      ready: 0,
    });
  });

  it("re-throws unrelated errors from listDevices", async () => {
    vi.spyOn(AndroidEmulatorAdapter.prototype, "listDevices").mockRejectedValue(
      new NativeDeviceError("invalid-config", "bad android allowlist"),
    );
    vi.spyOn(AndroidEmulatorAdapter.prototype, "avds").mockResolvedValue([]);

    const res = await deviceListHandler()({});
    const item = res.content[0];
    expect(item?.type).toBe("text");
    const body = JSON.parse((item as { text: string }).text) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(String(body.error)).toMatch(/bad android allowlist/);
  });
});
