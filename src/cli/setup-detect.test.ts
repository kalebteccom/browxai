import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "./macos-app.js";
import {
  BROWXAI_CODESIGN_REQUIREMENT,
  detectDeviceKind,
  findInstalledMacosApp,
  isBrewAvailable,
  isTemporaryRun,
  KALEBTEC_APPLE_TEAM_ID,
  verifySignedMacosApp,
} from "./setup-detect.js";

function requirementRunner(allowedApps: ReadonlySet<string>): CommandRunner {
  return (file, args) => {
    if (
      file === "/usr/bin/codesign" &&
      args[0] === "--verify" &&
      args[1] === "--strict" &&
      args[2] === `-R=${BROWXAI_CODESIGN_REQUIREMENT}` &&
      allowedApps.has(args[3] ?? "")
    ) {
      return { status: 0, stdout: "", stderr: "" };
    }
    return {
      status: 3,
      stdout: "",
      stderr: "test-requirement: code failed to satisfy requirement",
    };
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
  it("pins KALEBTEC_APPLE_TEAM_ID and embeds it in the codesign requirement", () => {
    expect(KALEBTEC_APPLE_TEAM_ID).toBe("FPXHC732KA");
    expect(BROWXAI_CODESIGN_REQUIREMENT).toContain('identifier "com.kalebtec.browxai"');
    expect(BROWXAI_CODESIGN_REQUIREMENT).toContain('certificate leaf[subject.OU] = "FPXHC732KA"');
  });

  it("returns undefined off macOS", () => {
    expect(findInstalledMacosApp({ platform: "linux", home: "/home/u" })).toBeUndefined();
    expect(findInstalledMacosApp({ platform: "win32", home: "C:\\u" })).toBeUndefined();
  });

  it("accepts a bundle that satisfies codesign --verify --strict -R=... without running mdfind or bundle binaries", () => {
    const app = "/Applications/Browxai.app";
    const base = requirementRunner(new Set([app]));
    const run = vi.fn<CommandRunner>((file, args) => base(file, args));
    const found = findInstalledMacosApp({
      platform: "darwin",
      home: "/tmp/home",
      execPath: "/usr/local/bin/node",
      exists: (p) => p === app,
      run,
    });
    expect(found).toBe(app);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify",
      "--strict",
      `-R=${BROWXAI_CODESIGN_REQUIREMENT}`,
      app,
    ]);
    expect(run.mock.calls.some(([f]) => f.includes("mdfind"))).toBe(false);
    expect(run.mock.calls.some(([f]) => f.startsWith(app))).toBe(false);
  });

  it("rejects any unsigned, ad-hoc, wrong-id, or wrong-team bundle and never executes it", () => {
    const app = "/Applications/Browxai.app";
    const failRun = vi.fn<CommandRunner>(() => ({
      status: 3,
      stdout: "",
      stderr: "test-requirement: code failed to satisfy specified code requirement(s)",
    }));
    expect(verifySignedMacosApp(app, { run: failRun })).toBe(false);
    expect(
      findInstalledMacosApp({
        platform: "darwin",
        home: "/tmp/home",
        execPath: "/usr/local/bin/node",
        exists: (p) => p === app,
        run: failRun,
      }),
    ).toBeUndefined();
    expect(failRun.mock.calls.some(([f]) => f.startsWith(app))).toBe(false);
  });

  it("never lets BROWXAI_EXPECT_TEAM_ID or expectedTeam widen or replace FPXHC732KA", () => {
    const app = "/Applications/Browxai.app";
    const okRun = vi.fn<CommandRunner>(requirementRunner(new Set([app])));
    expect(verifySignedMacosApp(app, { run: okRun, expectedTeam: "OTHER12345" })).toBe(false);
    expect(
      findInstalledMacosApp({
        platform: "darwin",
        home: "/tmp/home",
        env: { BROWXAI_EXPECT_TEAM_ID: "OTHER12345" },
        execPath: "/usr/local/bin/node",
        exists: (p) => p === app,
        run: okRun,
      }),
    ).toBeUndefined();
    expect(okRun).not.toHaveBeenCalled();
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
