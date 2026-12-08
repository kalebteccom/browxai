import { describe, expect, it, vi } from "vitest";
import { MACOS_APP_BUNDLE_ID, type CommandRunner } from "./macos-app.js";
import {
  detectDeviceKind,
  findInstalledMacosApp,
  isBrewAvailable,
  isTemporaryRun,
  verifySignedMacosApp,
} from "./setup-detect.js";

function signedCodesignRunner(opts: {
  appPath: string;
  bundleId?: string;
  identifier?: string;
  team?: string;
  adhoc?: boolean;
  runtime?: boolean;
  verifyStatus?: number;
  dvStatus?: number;
}): CommandRunner {
  const bundleId = opts.bundleId ?? MACOS_APP_BUNDLE_ID;
  const identifier = opts.identifier ?? MACOS_APP_BUNDLE_ID;
  const team = opts.team ?? "ABCDE12345";
  const flags = opts.adhoc
    ? "flags=0x2(adhoc)"
    : opts.runtime === false
      ? "flags=0x0(none)"
      : "flags=0x10000(runtime)";
  const dvOutput = [
    `Identifier=${identifier}`,
    `CodeDirectory v=20500 size=1234 ${flags}`,
    ...(opts.adhoc ? ["Signature=adhoc", "TeamIdentifier=not set"] : [`TeamIdentifier=${team}`]),
  ].join("\n");

  return (file, args) => {
    if (file === "/usr/bin/plutil" && args.includes(`${opts.appPath}/Contents/Info.plist`)) {
      if (args.includes("CFBundleIdentifier")) {
        return { status: 0, stdout: `${bundleId}\n`, stderr: "" };
      }
      if (args.includes("CFBundleExecutable")) {
        return { status: 0, stdout: "Browxai\n", stderr: "" };
      }
    }
    if (file === "/usr/bin/codesign" && args.includes("-dv") && args.includes(opts.appPath)) {
      if (opts.dvStatus && opts.dvStatus !== 0) {
        return {
          status: opts.dvStatus,
          stdout: "",
          stderr: `${opts.appPath}: code object is not signed at all\n`,
        };
      }
      return { status: 0, stdout: "", stderr: `${dvOutput}\n` };
    }
    if (file === "/usr/bin/codesign" && args.includes("--verify") && args.includes(opts.appPath)) {
      return { status: opts.verifyStatus ?? 0, stdout: "", stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}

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

describe("findInstalledMacosApp & verifySignedMacosApp", () => {
  it("returns undefined off macOS", () => {
    expect(findInstalledMacosApp({ platform: "linux", home: "/home/u" })).toBeUndefined();
    expect(findInstalledMacosApp({ platform: "win32", home: "C:\\u" })).toBeUndefined();
  });

  it("accepts a strictly signed Browxai.app in /Applications and never calls mdfind", () => {
    const base = signedCodesignRunner({ appPath: "/Applications/Browxai.app", team: "ABCDE12345" });
    const run = vi.fn<CommandRunner>((file, args) => base(file, args));
    const found = findInstalledMacosApp({
      platform: "darwin",
      home: "/tmp/home",
      execPath: "/usr/local/bin/node",
      expectedTeam: "ABCDE12345",
      exists: (p) => p === "/Applications/Browxai.app",
      run,
    });
    expect(found).toBe("/Applications/Browxai.app");
    expect(run.mock.calls.some(([f]) => f.includes("mdfind"))).toBe(false);
  });

  it("rejects unsigned, ad-hoc, unverified, wrong-identifier, and wrong-team fake bundles", () => {
    const app = "/Applications/Browxai.app";
    const cases = [
      signedCodesignRunner({ appPath: app, dvStatus: 1 }), // unsigned
      signedCodesignRunner({ appPath: app, adhoc: true }), // ad-hoc (no team)
      signedCodesignRunner({ appPath: app, runtime: false }), // missing hardened runtime
      signedCodesignRunner({ appPath: app, verifyStatus: 1 }), // codesign --verify failed
      signedCodesignRunner({ appPath: app, identifier: "com.evil.spoof" }), // wrong signing id
      signedCodesignRunner({ appPath: app, team: "WRONG99999" }), // wrong team vs expectedTeam
    ];
    for (const run of cases) {
      expect(verifySignedMacosApp(app, { run, expectedTeam: "ABCDE12345" })).toBe(false);
      expect(
        findInstalledMacosApp({
          platform: "darwin",
          home: "/tmp/home",
          execPath: "/usr/local/bin/node",
          expectedTeam: "ABCDE12345",
          exists: (p) => p === app,
          run,
        }),
      ).toBeUndefined();
    }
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
