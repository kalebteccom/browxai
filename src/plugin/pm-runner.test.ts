import { describe, expect, it } from "vitest";
import { resolvePmCommand } from "./pm-runner.js";

describe("resolvePmCommand", () => {
  it("returns the bare manager command unchanged on POSIX platforms", () => {
    expect(resolvePmCommand("pnpm", ["add", "--ignore-scripts"], { platform: "linux" })).toEqual({
      command: "pnpm",
      args: ["add", "--ignore-scripts"],
    });
    expect(resolvePmCommand("npm", ["--version"], { platform: "darwin" })).toEqual({
      command: "npm",
      args: ["--version"],
    });
  });

  it("resolves npm via node.exe + npm-cli.js on win32 without invoking cmd.exe", () => {
    const existing = new Set(["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js"]);
    const spec = resolvePmCommand("npm", ["install", "--ignore-scripts"], {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      env: { Path: "C:\\Program Files\\nodejs" },
      exists: (p) => existing.has(p),
    });
    expect(spec).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
        "install",
        "--ignore-scripts",
      ],
    });
  });

  it("prefers native pnpm.exe or pnpm.cjs over .cmd shims on win32", () => {
    const exeSet = new Set(["C:\\Users\\demo\\AppData\\Local\\pnpm\\pnpm.exe"]);
    expect(
      resolvePmCommand("pnpm", ["add", "--ignore-scripts", "--", "pkg"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        env: { Path: "C:\\Users\\demo\\AppData\\Local\\pnpm" },
        exists: (p) => exeSet.has(p),
      }),
    ).toEqual({
      command: "C:\\Users\\demo\\AppData\\Local\\pnpm\\pnpm.exe",
      args: ["add", "--ignore-scripts", "--", "pkg"],
    });

    const cjsSet = new Set(["C:\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs"]);
    expect(
      resolvePmCommand("pnpm", ["--version"], {
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { Path: "C:\\npm" },
        exists: (p) => cjsSet.has(p),
      }),
    ).toEqual({
      command: "C:\\nodejs\\node.exe",
      args: ["C:\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs", "--version"],
    });
  });

  it("falls back to validated %SystemRoot%\\System32\\cmd.exe for .cmd shims and blocks injection", () => {
    const shimSet = new Set(["C:\\tools\\pnpm.cmd"]);
    const spec = resolvePmCommand("pnpm", ["add", "--ignore-scripts", "--", "@browxai/plugin-a"], {
      platform: "win32",
      execPath: "C:\\nodejs\\node.exe",
      env: { Path: "C:\\tools", SystemRoot: "C:\\Windows" },
      exists: (p) => shimSet.has(p),
    });
    expect(spec).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\tools\\pnpm.cmd add --ignore-scripts -- @browxai/plugin-a"'],
      windowsVerbatimArguments: true,
    });

    expect(() =>
      resolvePmCommand("pnpm", ["add", "--ignore-scripts", "--", "pkg&calc.exe"], {
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { Path: "C:\\tools", SystemRoot: "C:\\Windows" },
        exists: (p) => shimSet.has(p),
      }),
    ).toThrow(/shell metacharacters/);
  });

  it("returns null on win32 when no entrypoint, exe, or shim exists", () => {
    expect(
      resolvePmCommand("pnpm", ["--version"], {
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { Path: "C:\\empty" },
        exists: () => false,
      }),
    ).toBeNull();
  });
});
