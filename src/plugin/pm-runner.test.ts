import { describe, expect, it } from "vitest";
import { checkPmTarget, resolvePmCommand, sanitizedPmEnv } from "./pm-runner.js";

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
    ).toThrow(/shell metacharacter/);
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

  it("ignores non-drive-absolute npm_execpath and prefers nodeDir/pathDirs for pnpm (SC-06)", () => {
    const existing = new Set([
      "C:\\nodejs\\node_modules\\pnpm\\bin\\pnpm.cjs",
      "\\\\evil\\share\\pnpm.cjs",
    ]);
    expect(
      resolvePmCommand("pnpm", ["add", "--ignore-scripts"], {
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { Path: "C:\\empty", npm_execpath: "\\\\evil\\share\\pnpm.cjs" },
        exists: (p) => existing.has(p),
      }),
    ).toEqual({
      command: "C:\\nodejs\\node.exe",
      args: ["C:\\nodejs\\node_modules\\pnpm\\bin\\pnpm.cjs", "add", "--ignore-scripts"],
    });
  });

  it("unwraps standard npm/pnpm .cmd shims directly to node.exe without cmd.exe (SC-16)", () => {
    const existing = new Set([
      "C:\\tools\\pnpm.cmd",
      "C:\\tools\\node_modules\\pnpm\\bin\\pnpm.cjs",
    ]);
    const shim = '"%_prog%" "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*\r\n';
    expect(
      resolvePmCommand("pnpm", ["add", "--ignore-scripts"], {
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { Path: "C:\\tools", SystemRoot: "C:\\Windows" },
        exists: (p) => existing.has(p),
        readFile: () => shim,
      }),
    ).toEqual({
      command: "C:\\nodejs\\node.exe",
      args: ["C:\\tools\\node_modules\\pnpm\\bin\\pnpm.cjs", "add", "--ignore-scripts"],
    });
  });
});

describe("sanitizedPmEnv (SC-05)", () => {
  it("makes pnpm delete the copy of a removed package, and sets nothing for npm", () => {
    const base = { NPM_CONFIG_MODULES_CACHE_MAX_AGE: "10080" };
    const keys = ["npm_config_modules_cache_max_age", "pnpm_config_modules_cache_max_age"];
    const pnpm = sanitizedPmEnv(base, "pnpm");
    expect(keys.map((k) => pnpm[k])).toEqual(["0", "0"]);
    expect(pnpm.NPM_CONFIG_MODULES_CACHE_MAX_AGE).toBeUndefined();
    const npm = sanitizedPmEnv({}, "npm");
    expect(keys.some((k) => k in npm)).toBe(false);
  });

  it("strips ignore_scripts case variants and NODE_OPTIONS and forces ignore_scripts=true", () => {
    const env = sanitizedPmEnv({
      PATH: "/usr/bin",
      NPM_CONFIG_IGNORE_SCRIPTS: "false",
      npm_config_ignore_scripts: "false",
      PNPM_CONFIG_IGNORE_SCRIPTS: "false",
      NODE_OPTIONS: "--require=/tmp/evil.js",
      node_options: "--eval=1",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.npm_config_ignore_scripts).toBe("true");
    expect(env.pnpm_config_ignore_scripts).toBe("true");
    expect(env.NPM_CONFIG_IGNORE_SCRIPTS).toBeUndefined();
    expect(env.PNPM_CONFIG_IGNORE_SCRIPTS).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.node_options).toBeUndefined();
  });
});

describe("checkPmTarget (SC-16)", () => {
  it.each(["", "   ", "pkg\n--global", "pkg\x00x", " --global", "-g"])(
    "rejects unsafe target %j",
    (target) => {
      expect(() => checkPmTarget(target)).toThrow(/not a package spec/);
    },
  );
});
