import { describe, expect, it, vi } from "vitest";
import {
  detectDeviceKind,
  findInstalledMacosApp,
  isBrewAvailable,
  isTemporaryRun,
} from "./setup-detect.js";
import { MACOS_APP_BUNDLE_ID, type CommandRunner } from "./macos-app.js";

describe("detectDeviceKind", () => {
  it("returns server whenever SSH_CONNECTION is set on any platform", () => {
    const env = { SSH_CONNECTION: "10.0.0.1 12345 10.0.0.2 22", DISPLAY: ":0" };
    expect(detectDeviceKind({ platform: "linux", env })).toBe("server");
    expect(detectDeviceKind({ platform: "darwin", env })).toBe("server");
    expect(detectDeviceKind({ platform: "win32", env })).toBe("server");
  });

  it("returns personal on macOS Aqua session and server otherwise", () => {
    const aqua: CommandRunner = () => ({ status: 0, stdout: "Aqua\n", stderr: "" });
    const bg: CommandRunner = () => ({ status: 0, stdout: "Background\n", stderr: "" });
    const err: CommandRunner = () => ({ status: 1, stdout: "", stderr: "fail" });
    expect(detectDeviceKind({ platform: "darwin", env: {}, run: aqua })).toBe("personal");
    expect(detectDeviceKind({ platform: "darwin", env: {}, run: bg })).toBe("server");
    expect(detectDeviceKind({ platform: "darwin", env: {}, run: err })).toBe("server");
  });

  it("checks DISPLAY and WAYLAND_DISPLAY on Linux", () => {
    expect(detectDeviceKind({ platform: "linux", env: {} })).toBe("server");
    expect(detectDeviceKind({ platform: "linux", env: { DISPLAY: ":0" } })).toBe("personal");
    expect(detectDeviceKind({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } })).toBe(
      "personal",
    );
  });

  it("returns personal on local Windows", () => {
    expect(detectDeviceKind({ platform: "win32", env: {} })).toBe("personal");
  });
});

describe("findInstalledMacosApp", () => {
  it("returns undefined off macOS", () => {
    expect(findInstalledMacosApp({ platform: "linux", home: "/home/u" })).toBeUndefined();
    expect(findInstalledMacosApp({ platform: "win32", home: "C:\\u" })).toBeUndefined();
  });

  it("finds Browxai.app in /Applications via plist bundle id", () => {
    const run: CommandRunner = (file, args) => {
      if (
        file === "/usr/bin/plutil" &&
        args.includes("/Applications/Browxai.app/Contents/Info.plist")
      ) {
        return { status: 0, stdout: `${MACOS_APP_BUNDLE_ID}\n`, stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const found = findInstalledMacosApp({
      platform: "darwin",
      home: "/tmp/home",
      execPath: "/usr/local/bin/node",
      exists: (p) => p === "/Applications/Browxai.app",
      run,
    });
    expect(found).toBe("/Applications/Browxai.app");
  });

  it("falls back to Launch Services mdfind lookup", () => {
    const customApp = "/opt/Apps/Browxai.app";
    const run: CommandRunner = (file, args) => {
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: `${customApp}\n`, stderr: "" };
      }
      if (file === "/usr/bin/plutil" && args.includes(`${customApp}/Contents/Info.plist`)) {
        return { status: 0, stdout: `${MACOS_APP_BUNDLE_ID}\n`, stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const found = findInstalledMacosApp({
      platform: "darwin",
      home: "/tmp/home",
      execPath: "/usr/local/bin/node",
      exists: (p) => p === customApp,
      run,
    });
    expect(found).toBe(customApp);
  });

  it("ignores bundles with a different CFBundleIdentifier", () => {
    const run = vi.fn<CommandRunner>(() => ({
      status: 0,
      stdout: "com.example.other\n",
      stderr: "",
    }));
    const found = findInstalledMacosApp({
      platform: "darwin",
      home: "/tmp/home",
      execPath: "/usr/local/bin/node",
      exists: () => true,
      run,
    });
    expect(found).toBeUndefined();
  });
});

describe("isBrewAvailable & isTemporaryRun", () => {
  it("checks brew on PATH only on macOS", () => {
    const lookup = (p: string) => (p === "/opt/homebrew/bin/brew" ? p : undefined);
    expect(
      isBrewAvailable({ platform: "darwin", env: { PATH: "/opt/homebrew/bin:/usr/bin" }, lookup }),
    ).toBe(true);
    expect(
      isBrewAvailable({ platform: "linux", env: { PATH: "/opt/homebrew/bin:/usr/bin" }, lookup }),
    ).toBe(false);
    expect(isBrewAvailable({ platform: "darwin", env: { PATH: "/usr/bin" }, lookup })).toBe(false);
  });

  it("identifies npx cache paths as temporary runs", () => {
    expect(isTemporaryRun("/tmp/.npm/_npx/abc123/node_modules/browxai/dist/cli.js")).toBe(true);
    expect(isTemporaryRun("/usr/local/lib/node_modules/browxai/dist/cli.js")).toBe(false);
  });
});
