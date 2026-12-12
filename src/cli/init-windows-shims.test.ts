import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInit } from "./init.js";
import {
  clientInstructions,
  clientsReport,
  codexToml,
  detectClients,
  shellWord,
  userConfigPath,
  type ClientSystem,
  type ServerEntry,
} from "./init-clients.js";
import { buildSmokeEnv, onInterrupt, type SignalHost } from "./init-smoke.js";
import { applyUserConfig, planUserConfig } from "./init-user-config.js";
import {
  getEnvValue,
  hasCmdMetacharacters,
  joinForPlatform,
  normalizeWindowsPath,
  parseWindowsPathDirs,
  resolveCommandOnPath,
  resolveForPlatform,
  windowsCmdExe,
  windowsPathExtensions,
} from "./init-windows.js";
import {
  cmdEnvCommand,
  cmdPercentWarning,
  cmdSetEnv,
  formatWindowsNextSteps,
  powershellDoubleQuote,
  powershellEnvCommand,
  powershellSingleQuote,
  powershellWord,
  windowsDoubleQuoteArg,
  windowsShellWord,
} from "./init-windows-shell.js";
import {
  windowsAppShimFor,
  windowsInitEntries,
  type WindowsEntryInputs,
} from "./init-windows-entries.js";
import { initEntries } from "./init-entries.js";
import { EventEmitter } from "node:events";

function winSystem(over: Partial<ClientSystem> & { present?: string[] } = {}): ClientSystem {
  const present = new Set(over.present ?? []);
  return {
    platform: "win32",
    home: over.home ?? "C:\\Users\\QA Tester",
    env: over.env ?? { Path: "C:\\Windows\\System32" },
    exists: over.exists ?? ((p) => present.has(p)),
    fsync: over.fsync,
  };
}

describe("Windows PATH, PATHEXT and env helpers", () => {
  it("reads env variables case-insensitively on win32 and preserves exact lookup on POSIX", () => {
    expect(getEnvValue({ Path: "C:\\bin", AppData: "C:\\roam" }, "PATH", "win32")).toBe("C:\\bin");
    expect(getEnvValue({ AppData: "C:\\roam" }, "APPDATA", "win32")).toBe("C:\\roam");
    expect(getEnvValue({ appdata: "C:\\roam" }, "APPDATA", "linux")).toBeUndefined();
    expect(getEnvValue({ Path: "/opt/bin" }, "PATH", "darwin")).toBe("/opt/bin");
  });

  it("splits Windows PATH on semicolons and unquotes quoted entries", () => {
    const dirs = parseWindowsPathDirs({
      Path: '"C:\\Program Files\\nodejs"; C:\\Users\\QA Tester\\AppData\\Roaming\\npm ; ;"C:\\Tools\\bin"',
    });
    expect(dirs).toEqual([
      "C:\\Program Files\\nodejs",
      "C:\\Users\\QA Tester\\AppData\\Roaming\\npm",
      "C:\\Tools\\bin",
    ]);
  });

  it("parses PATHEXT case-insensitively and falls back to standard Windows extensions", () => {
    expect(windowsPathExtensions({})).toEqual([".com", ".exe", ".bat", ".cmd"]);
    expect(windowsPathExtensions({ PathExt: ".EXE;.CMD;.exe;BAT" })).toEqual([
      ".EXE",
      ".CMD",
      ".BAT",
    ]);
  });

  it("resolves .exe and .cmd shims on ; PATH while skipping extensionless npm shims when requested", () => {
    const npmDir = "C:\\Users\\QA Tester\\AppData\\Roaming\\npm";
    const sys = winSystem({
      env: {
        Path: `"C:\\Program Files\\nodejs";${npmDir}`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      },
      present: [
        `${npmDir}\\browxai`,
        `${npmDir}\\browxai.cmd`,
        "C:\\Program Files\\nodejs\\node.exe",
      ],
    });
    expect(resolveCommandOnPath(sys, "browxai", { includeExtensionless: false })).toEqual({
      path: `${npmDir}\\browxai.cmd`,
      kind: "cmd",
    });
    expect(resolveCommandOnPath(sys, "node", { includeExtensionless: false })).toEqual({
      path: "C:\\Program Files\\nodejs\\node.exe",
      kind: "exe",
    });
  });

  it("honours PATHEXT precedence when both .exe and .cmd exist in the same directory", () => {
    const bin = "C:\\Tools\\bin";
    const sys = winSystem({
      env: { PATH: bin, PATHEXT: ".EXE;.CMD" },
      present: [`${bin}\\browxai.cmd`, `${bin}\\browxai.exe`],
    });
    expect(resolveCommandOnPath(sys, "browxai", { includeExtensionless: false })).toEqual({
      path: `${bin}\\browxai.exe`,
      kind: "exe",
    });
  });

  it("skips non-absolute PATH entries on win32 while preserving POSIX PATH lookup unchanged", () => {
    const winSys = winSystem({
      env: { Path: ".;bin;.\\bin;C:bin;\\bin;C:\\Safe\\bin" },
      present: [
        join(".", "browxai.cmd"),
        join("bin", "browxai.cmd"),
        ".\\bin\\browxai.cmd",
        "C:bin\\browxai.cmd",
        "\\bin\\browxai.cmd",
        "C:\\Safe\\bin\\browxai.cmd",
      ],
    });
    expect(resolveCommandOnPath(winSys, "browxai", { includeExtensionless: false })).toEqual({
      path: "C:\\Safe\\bin\\browxai.cmd",
      kind: "cmd",
    });

    const winRelOnly = winSystem({
      env: { Path: ".;bin;.\\bin;C:bin;\\bin" },
      present: [
        join(".", "claude.exe"),
        join("bin", "claude.exe"),
        ".\\bin\\claude.exe",
        "C:bin\\claude.exe",
        "\\bin\\claude.exe",
      ],
    });
    expect(resolveCommandOnPath(winRelOnly, "claude")).toBeUndefined();

    // POSIX PATH lookup stays unchanged from main.
    const posixSys: ClientSystem = {
      platform: "linux",
      home: "/home/dev",
      env: { PATH: "rel:/usr/bin" },
      exists: (p) => p === "rel/claude" || p === "/usr/bin/claude",
    };
    expect(resolveCommandOnPath(posixSys, "claude")).toEqual({
      path: "rel/claude",
      kind: "other",
    });
  });

  it("normalizes drive-letter casing, mixed slashes, UNC paths, and relative/drive-relative Windows paths", () => {
    expect(normalizeWindowsPath("c:/Users/QA Tester/My Workspace/../App")).toBe(
      "C:\\Users\\QA Tester\\App",
    );
    expect(normalizeWindowsPath("\\\\fileserver\\share\\My Workspace\\sub\\..")).toBe(
      "\\\\fileserver\\share\\My Workspace",
    );
    expect(joinForPlatform("win32", "\\\\fileserver\\share\\My Workspace", ".browxai")).toBe(
      "\\\\fileserver\\share\\My Workspace\\.browxai",
    );
    expect(resolveForPlatform("win32", ".\\proj", "C:\\Users\\QA Tester\\Work")).toBe(
      "C:\\Users\\QA Tester\\Work\\proj",
    );
    expect(resolveForPlatform("win32", "C:proj", "C:\\Users\\QA Tester\\Work")).toBe(
      "C:\\Users\\QA Tester\\Work\\proj",
    );
    expect(resolveForPlatform("win32", "D:proj", "C:\\Users\\QA Tester\\Work")).toBe("D:\\proj");
  });
});

describe("windowsInitEntries", () => {
  const NODE_EXE = "C:\\Program Files\\nodejs\\node.exe";
  const GLOBAL_NPM_DIR = "C:\\Users\\QA Tester\\AppData\\Roaming\\npm";
  const GLOBAL_CLI = `${GLOBAL_NPM_DIR}\\node_modules\\browxai\\dist\\cli.js`;
  const LOCAL_CLI = "C:\\Users\\QA Tester\\Projects\\browxai\\dist\\cli.js";
  const NPX_CLI_CACHE =
    "C:\\Users\\QA Tester\\AppData\\Local\\npm-cache\\_npx\\abc123\\node_modules\\browxai\\dist\\cli.js";
  const ENV = { BROWX_WORKSPACE: "C:\\w\\.browxai", BROWX_TEST_ATTRIBUTES: "data-testid" };

  function entries(over: Partial<WindowsEntryInputs> & { system: ClientSystem }) {
    return windowsInitEntries({ distCli: GLOBAL_CLI, execPath: NODE_EXE, env: ENV, ...over });
  }

  it("prefers direct node.exe + cli.js for a global npm install even when browxai.cmd is on PATH", () => {
    const sys = winSystem({
      env: { Path: `"C:\\Program Files\\nodejs";${GLOBAL_NPM_DIR}` },
      present: [`${GLOBAL_NPM_DIR}\\browxai`, `${GLOBAL_NPM_DIR}\\browxai.cmd`],
    });
    const res = entries({ system: sys });
    expect(res.form).toBe("node");
    expect(res.project).toEqual({ command: NODE_EXE, args: [GLOBAL_CLI] });
    for (const id of ["claude-code", "cursor", "codex", "claude-desktop"] as const) {
      expect(res.forClient(id)).toEqual({ command: NODE_EXE, args: [GLOBAL_CLI], env: ENV });
    }
    expect(res.shimNote).toContain(`${GLOBAL_NPM_DIR}\\browxai.cmd`);
    expect(res.appShim).toBeUndefined();
  });

  it("resolves a local source checkout on Windows to direct node.exe + local dist/cli.js", () => {
    const res = entries({
      distCli: LOCAL_CLI,
      system: winSystem({ env: { Path: "C:\\Program Files\\nodejs" } }),
    });
    expect(res.project).toEqual({ command: NODE_EXE, args: [LOCAL_CLI] });
    expect(res.forClient("cursor")).toEqual({ command: NODE_EXE, args: [LOCAL_CLI], env: ENV });
    expect(res.shimNote).toBeUndefined();
  });

  it("uses node.exe + npx-cli.js for user config when running from the Windows npx cache", () => {
    const npxCli = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js";
    const direct = entries({ distCli: NPX_CLI_CACHE, system: winSystem({ present: [npxCli] }) });
    expect(direct.project).toEqual({ command: NODE_EXE, args: [NPX_CLI_CACHE] });
    expect(direct.forClient("cursor")).toEqual({
      command: NODE_EXE,
      args: [npxCli, "-y", "browxai"],
      env: ENV,
    });

    expect(direct.portable).toBe(
      JSON.stringify({ command: NODE_EXE, args: [npxCli, "-y", "browxai"] }),
    );
    expect(direct.noUserEntry).toBeUndefined();
  });

  it("wraps npx.cmd beside node in System32 cmd.exe /d by absolute path, never a bare name", () => {
    const nodeDir = "C:\\nodejs";
    const sys = winSystem({
      env: { Path: nodeDir, SystemRoot: "D:\\Win" },
      present: [`${nodeDir}\\npx.cmd`],
    });
    const res = entries({ distCli: NPX_CLI_CACHE, execPath: `${nodeDir}\\node.exe`, system: sys });
    expect(res.forClient("codex")).toEqual({
      command: "D:\\Win\\System32\\cmd.exe",
      args: ["/d", "/c", `${nodeDir}\\npx.cmd`, "-y", "browxai"],
      env: ENV,
    });
    expect(res.portable).toContain("D:\\\\Win\\\\System32\\\\cmd.exe");
  });

  it("writes no user-level entry from the npx cache when no safe npx sits beside node", () => {
    // npx.cmd under a path with a space cannot go through cmd.exe safely.
    const spaced = entries({
      distCli: NPX_CLI_CACHE,
      system: winSystem({ present: ["C:\\Program Files\\nodejs\\npx.cmd"] }),
    });
    for (const res of [spaced, entries({ distCli: NPX_CLI_CACHE, system: winSystem() })]) {
      expect(res.noUserEntry).toContain("npx-cli.js");
      expect(res.portable).toBeUndefined();
    }
  });

  it("resolves cmd.exe under SystemRoot, falling back to C:\\Windows", () => {
    expect(windowsCmdExe({ SYSTEMROOT: "E:\\WINNT" })).toBe("E:\\WINNT\\System32\\cmd.exe");
    for (const bad of [undefined, "", "Windows", "\\\\srv\\share", "C:\\x\\..\\y", "%TEMP%"]) {
      expect(windowsCmdExe(bad === undefined ? {} : { SystemRoot: bad })).toBe(
        "C:\\Windows\\System32\\cmd.exe",
      );
    }
  });

  it("handles Windows runtime launchers (.exe, .cmd with sibling .mjs, and bare .cmd)", () => {
    const rtBin = "C:\\Users\\QA Tester\\.browxai-runtime\\bin";
    const exeRes = entries({ launcher: `${rtBin}\\browxai.exe`, system: winSystem() });
    expect(exeRes.form).toBe("launcher");
    expect(exeRes.project).toEqual({ command: `${rtBin}\\browxai.exe`, args: [] });

    const mjsRes = entries({
      launcher: `${rtBin}\\browxai.cmd`,
      system: winSystem({ present: [`${rtBin}\\browxai-launcher.mjs`] }),
    });
    expect(mjsRes.project).toEqual({ command: NODE_EXE, args: [`${rtBin}\\browxai-launcher.mjs`] });
    expect(mjsRes.forClient("cursor")).toEqual({ ...mjsRes.project, env: ENV });

    const plainBin = "C:\\browxai-rt\\bin";
    const cmdOnlyRes = entries({ launcher: `${plainBin}\\browxai.cmd`, system: winSystem() });
    expect(cmdOnlyRes.project).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/c", `${plainBin}\\browxai.cmd`],
    });
  });

  it("refuses cmd.exe wrapping for batch launchers with spaces or cmd metacharacters unless browxai-launcher.mjs sits beside them", () => {
    const rdBin = "C:\\Users\\R&D\\.browxai-runtime\\bin";
    for (const tricky of [
      `${rdBin}\\browxai.cmd`,
      "C:\\Users\\100%QA\\browxai.cmd",
      "C:\\Users\\a^b\\browxai.cmd",
      "C:\\Users\\a(b)\\browxai.cmd",
      "C:\\Users\\Smith,J\\browxai.cmd",
      "C:\\Users\\a;b\\browxai.cmd",
      "C:\\Users\\a=b\\browxai.cmd",
    ]) {
      expect(hasCmdMetacharacters(tricky)).toBe(true);
      expect(() => entries({ launcher: tricky, system: winSystem() })).toThrow(/metacharacters/);
    }

    expect(() =>
      entries({
        launcher: "C:\\Users\\QA Tester\\.browxai-runtime\\bin\\browxai.cmd",
        system: winSystem(),
      }),
    ).toThrow(/spaces or cmd\.exe metacharacters/);

    const safeRes = entries({
      launcher: `${rdBin}\\browxai.cmd`,
      system: winSystem({ present: [`${rdBin}\\browxai-launcher.mjs`] }),
    });
    expect(safeRes.project).toEqual({
      command: NODE_EXE,
      args: [`${rdBin}\\browxai-launcher.mjs`],
    });
  });

  it("writes the app's own bridge entry when init runs from the packaged Browxai app", () => {
    // Matches McpClientsWindowsModel.TransformMcpJsonConfig: the app's CLI shim
    // `Resources\bin\browxai.exe` by absolute path, args ["bridge"].
    const pkg = "C:\\Program Files\\WindowsApps\\Kalebtec.Browxai_1.0.0.0_x64__abc";
    const appCli = `${pkg}\\Resources\\app\\dist\\cli.js`;
    const appNode = `${pkg}\\Resources\\node\\node.exe`;
    const shim = `${pkg}\\Resources\\bin\\browxai.exe`;
    const sys = winSystem({ present: [shim, `${pkg}\\Browxai.exe`] });
    const res = entries({ distCli: appCli, execPath: appNode, system: sys });
    expect(res.appShim).toBe(shim);
    expect(res.project).toEqual({ command: appNode, args: [appCli] });
    for (const id of ["claude-code", "cursor", "codex", "claude-desktop"] as const) {
      expect(res.forClient(id)).toEqual({ command: shim, args: ["bridge"], env: {} });
    }
  });

  it("does not take a look-alike layout for the app", () => {
    const root = "C:\\Tools\\browxai";
    const cli = `${root}\\Resources\\app\\dist\\cli.js`;
    const shim = `${root}\\Resources\\bin\\browxai.exe`;
    // No Browxai.exe at the root: not the app.
    expect(windowsAppShimFor(cli, (p) => p === shim)).toBeUndefined();
    // A UNC root is never the app: the app refuses non-drive launcher paths.
    const unc = "\\\\server\\share\\pkg";
    const present = new Set([`${unc}\\Resources\\bin\\browxai.exe`, `${unc}\\Browxai.exe`]);
    expect(
      windowsAppShimFor(`${unc}\\Resources\\app\\dist\\cli.js`, (p) => present.has(p)),
    ).toBeUndefined();
    // A plain npm layout is not the app either.
    expect(windowsAppShimFor(GLOBAL_CLI, () => true)).toBeUndefined();
  });

  it("leaves the macOS and Linux entries to initEntries", () => {
    const posix = initEntries({
      distCli: "/opt/browxai/dist/cli.js",
      execPath: "/usr/bin/node",
      onPath: false,
      env: ENV,
    });
    expect(posix.project).toEqual({ command: "node", args: ["/opt/browxai/dist/cli.js"] });
    expect(posix.forClient("cursor")).toEqual({
      command: "/usr/bin/node",
      args: ["/opt/browxai/dist/cli.js"],
      env: ENV,
    });
  });
});

describe("Windows shell quoting and client instructions", () => {
  const ENTRY: ServerEntry = {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["C:\\Users\\QA Tester\\AppData\\Roaming\\npm\\node_modules\\browxai\\dist\\cli.js"],
    env: {
      BROWX_WORKSPACE: "C:\\Users\\QA Tester\\My Workspace\\.browxai",
      BROWX_TEST_ATTRIBUTES: "data-testid",
    },
  };

  it("quotes Windows arguments with spaces, delimiters (,, =, ;, (, )), and trailing backslashes safely", () => {
    expect(windowsShellWord("data-testid")).toBe("data-testid");
    expect(windowsShellWord("C:\\Program Files\\nodejs\\node.exe")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
    expect(windowsShellWord("C:\\Users\\Smith,J\\node.exe")).toBe('"C:\\Users\\Smith,J\\node.exe"');
    expect(windowsShellWord("KEY=VALUE")).toBe('"KEY=VALUE"');
    expect(windowsShellWord("C:\\a(b);c\\cli.js")).toBe('"C:\\a(b);c\\cli.js"');
    expect(windowsShellWord("")).toBe('""');
    expect(windowsDoubleQuoteArg('{"dir":"C:\\\\"}')).toBe('"{\\"dir\\":\\"C:\\\\\\\\\\"}"');
    expect(shellWord("C:\\Program Files\\nodejs\\node.exe", "win32")).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
    expect(shellWord("/path with spaces/cli.js", "darwin")).toBe("'/path with spaces/cli.js'");
  });

  it("escapes PowerShell Unicode smart quotes, comma arrays, @ splatting, and formats single-quoted env hints", () => {
    expect(powershellSingleQuote("a'b\u2018c\u2019d\u201Ae\u201Bf")).toBe(
      "'a''b\u2018\u2018c\u2019\u2019d\u201A\u201Ae\u201B\u201Bf'",
    );
    expect(powershellDoubleQuote("C:\\Users\\dev$1\\`work\u201Ca\u201Db\u201Ec")).toBe(
      '"C:\\Users\\dev`$1\\``work`\u201Ca`\u201Db`\u201Ec"',
    );
    expect(powershellWord("C:\\Users\\Smith,J\\node.exe")).toBe("'C:\\Users\\Smith,J\\node.exe'");
    expect(powershellWord("@foo")).toBe("'@foo'");
    expect(powershellWord("user@host")).toBe("'user@host'");
    expect(powershellWord("BROWX_TEST_ATTRIBUTES=data-testid")).toBe(
      "BROWX_TEST_ATTRIBUTES=data-testid",
    );
    expect(
      powershellEnvCommand(
        "BROWX_WORKSPACE",
        "C:\\Users\\QA Tester\\My Workspace\\.browxai",
        "browxai chrome login",
      ),
    ).toBe(
      "$env:BROWX_WORKSPACE='C:\\Users\\QA Tester\\My Workspace\\.browxai'; browxai chrome login",
    );
    expect(cmdSetEnv("BROWX_WORKSPACE", "C:\\Users\\QA Tester\\My Workspace\\.browxai")).toBe(
      'set "BROWX_WORKSPACE=C:\\Users\\QA Tester\\My Workspace\\.browxai"',
    );
    expect(
      cmdEnvCommand(
        "BROWX_WORKSPACE",
        "C:\\Users\\QA Tester\\My Workspace\\.browxai",
        "browxai chrome start",
      ),
    ).toBe(
      'set "BROWX_WORKSPACE=C:\\Users\\QA Tester\\My Workspace\\.browxai" && browxai chrome start',
    );
  });

  it("prints PowerShell and cmd.exe Claude Code add-json commands and double-quoted Codex args on Windows", () => {
    const sys = winSystem({
      env: {
        Path: "C:\\Users\\QA Tester\\AppData\\Roaming\\npm",
        AppData: "C:\\Users\\QA Tester\\AppData\\Roaming",
        LocalAppData: "C:\\Users\\QA Tester\\AppData\\Local",
      },
      present: [
        "C:\\Users\\QA Tester\\AppData\\Roaming\\npm\\claude.cmd",
        "C:\\Users\\QA Tester\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
        "C:\\Users\\QA Tester\\.codex",
        "C:\\Users\\QA Tester\\AppData\\Roaming\\Claude",
      ],
    });
    expect(detectClients(sys)).toEqual(["claude-code", "cursor", "codex", "claude-desktop"]);
    expect(userConfigPath("cursor", sys)).toBe("C:\\Users\\QA Tester\\.cursor\\mcp.json");
    expect(userConfigPath("claude-desktop", sys)).toBe(
      "C:\\Users\\QA Tester\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
    );

    const claudeOut = clientInstructions("claude-code", ENTRY, sys);
    expect(claudeOut).toContain(
      "PowerShell (5.1 and 7+): claude mcp add --transport stdio --scope user -e 'BROWX_WORKSPACE=C:\\Users\\QA Tester\\My Workspace\\.browxai' -e BROWX_TEST_ATTRIBUTES=data-testid browxai -- 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\QA Tester\\AppData\\Roaming\\npm\\node_modules\\browxai\\dist\\cli.js'",
    );
    expect(claudeOut).toContain("PowerShell 7.3+ (JSON):  claude mcp add-json browxai '{");
    expect(claudeOut).toContain("requires PowerShell 7.3+");
    expect(claudeOut).not.toContain('cmd.exe:    claude mcp add-json browxai "{\\"type\\"');

    const codexOut = clientInstructions("codex", ENTRY, sys);
    expect(codexOut).toContain(
      '--env "BROWX_WORKSPACE=C:\\Users\\QA Tester\\My Workspace\\.browxai"',
    );
    expect(codexOut).toContain(
      '-- "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\QA Tester\\AppData\\Roaming\\npm\\node_modules\\browxai\\dist\\cli.js"',
    );
    expect(codexOut).not.toContain("'BROWX_WORKSPACE=");

    const toml = codexToml(ENTRY);
    expect(toml).toContain('command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    expect(toml).toContain(
      'BROWX_WORKSPACE = "C:\\\\Users\\\\QA Tester\\\\My Workspace\\\\.browxai"',
    );
  });

  it("handles cmd.exe metacharacters (&, %, ^) safely in Claude Code, Codex, and cmdSetEnv warnings", () => {
    const metaEntry: ServerEntry = {
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Users\\R&D\\100%QA^1\\browxai\\dist\\cli.js"],
      env: { BROWX_WORKSPACE: "C:\\Users\\R&D\\100%QA\\My Workspace\\.browxai" },
    };
    const sys = winSystem();

    const claudeOut = clientInstructions("claude-code", metaEntry, sys);
    expect(claudeOut).toContain(
      "claude mcp add --transport stdio --scope user -e 'BROWX_WORKSPACE=C:\\Users\\R&D\\100%QA\\My Workspace\\.browxai' browxai -- 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\R&D\\100%QA^1\\browxai\\dist\\cli.js'",
    );

    const codexOut = clientInstructions("codex", metaEntry, sys);
    expect(codexOut).toContain(
      "PowerShell: codex mcp add browxai --env 'BROWX_WORKSPACE=C:\\Users\\R&D\\100%QA\\My Workspace\\.browxai' -- 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\R&D\\100%QA^1\\browxai\\dist\\cli.js'",
    );
    expect(codexOut).toContain("Windows shell metacharacters");

    expect(cmdPercentWarning("C:\\Users\\QA Tester\\My Workspace\\.browxai")).toBeUndefined();
    expect(cmdPercentWarning("C:\\Users\\100%QA\\My Workspace\\.browxai")).toContain(
      "cmd.exe expands",
    );
  });

  it("recognizes absolute Windows CODEX_HOME paths with spaces and UNC roots", () => {
    const driveSys = winSystem({
      env: { codex_home: "C:\\Users\\QA Tester\\Codex Config" },
      present: ["C:\\Users\\QA Tester\\Codex Config"],
    });
    expect(userConfigPath("codex", driveSys)).toBe(
      "C:\\Users\\QA Tester\\Codex Config\\config.toml",
    );
    expect(detectClients(driveSys)).toEqual(["codex"]);

    const uncSys = winSystem({
      env: { CODEX_HOME: "\\\\fileserver\\profiles\\qa\\codex" },
    });
    expect(userConfigPath("codex", uncSys)).toBe(
      "\\\\fileserver\\profiles\\qa\\codex\\config.toml",
    );

    const relSys = winSystem({ env: { codex_home: "relative\\codex" } });
    expect(userConfigPath("codex", relSys)).toBeUndefined();
    const refused = planUserConfig("codex", ENTRY, relSys);
    expect(refused).toEqual({
      kind: "refuse",
      message:
        "CODEX_HOME is a relative path (relative\\codex). Set it to an absolute path, or add the entry by hand.",
    });
  });

  it("prints a full-path hint, never a bare cmd or npx, when no MCP clients are detected", () => {
    const out = clientsReport([], ENTRY, winSystem());
    expect(out).toContain("full path of node.exe");
    expect(out).toContain("npx-cli.js");
    expect(out).not.toContain("command `cmd`");
    expect(out).not.toContain("command `npx`");
  });

  it("switches the Codex line to the PowerShell form for a backtick in a value", () => {
    const tick: ServerEntry = {
      command: "C:\\nodejs\\node.exe",
      args: ["C:\\tools\\a`b\\dist\\cli.js"],
      env: {},
    };
    const codexOut = clientInstructions("codex", tick, winSystem());
    expect(codexOut).toContain(
      "PowerShell: codex mcp add browxai -- C:\\nodejs\\node.exe 'C:\\tools\\a`b\\dist\\cli.js'",
    );
    expect(codexOut).toContain("Windows shell metacharacters");
  });

  it("drops the cmd.exe lines from the next steps when the path holds a %", () => {
    const plain = formatWindowsNextSteps({
      workspace: "C:\\w",
      browxDir: "C:\\w\\.browxai",
      capabilitiesLine: "BROWX_CAPABILITIES=x",
    });
    expect(plain).toContain(
      'cmd.exe:    set "BROWX_WORKSPACE=C:\\w\\.browxai" && browxai chrome login',
    );
    const pct = formatWindowsNextSteps({
      workspace: "C:\\100%\\w",
      browxDir: "C:\\100%\\w\\.browxai",
      capabilitiesLine: "BROWX_CAPABILITIES=x",
    });
    expect(pct).not.toContain("cmd.exe:");
    expect(pct).not.toContain('set "BROWX_WORKSPACE=C:');
    expect(pct).toContain(
      "PowerShell: $env:BROWX_WORKSPACE='C:\\100%\\w\\.browxai'; browxai chrome login",
    );
    expect(pct).toContain("contains '%'");
  });
});

describe("runInit end-to-end with injected platform: win32", () => {
  let out = "";
  let tempDir: string;

  beforeEach(() => {
    out = "";
    tempDir = mkdtempSync(join(tmpdir(), "browxai-win-init-"));
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("emits valid JSON with escaped Windows paths with spaces and PowerShell/cmd.exe next steps", async () => {
    const npmDir = "C:\\Users\\QA Tester\\AppData\\Roaming\\npm";
    const sys = winSystem({
      env: {
        Path: `"C:\\Program Files\\nodejs";${npmDir}`,
        AppData: "C:\\Users\\QA Tester\\AppData\\Roaming",
      },
      present: [
        `${npmDir}\\browxai.cmd`,
        `${npmDir}\\claude.cmd`,
        "C:\\Users\\QA Tester\\AppData\\Roaming\\Claude",
      ],
    });
    const code = await runInit(
      ["C:\\Users\\QA Tester\\My Workspace", "--no-write", "--test-attrs", "data-testid"],
      {
        system: sys,
        distCli: `${npmDir}\\node_modules\\browxai\\dist\\cli.js`,
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        appBundle: () => undefined,
        runtimeLauncher: () => undefined,
        readConfig: () => undefined,
      },
    );
    expect(code).toBe(0);

    // Extract the printed .mcp.json block and confirm it parses cleanly with exact Windows paths.
    const match = out.match(/\{\n\s+"mcpServers":[\s\S]*?\n\}/);
    expect(match).not.toBeNull();
    const parsed = JSON.parse(match![0]);
    expect(parsed.mcpServers.browxai).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [`${npmDir}\\node_modules\\browxai\\dist\\cli.js`],
      env: {
        BROWX_WORKSPACE: "C:\\Users\\QA Tester\\My Workspace\\.browxai",
        BROWX_TEST_ATTRIBUTES: "data-testid",
      },
    });
    expect(parsed.mcpServers["browxai-attached"].command).toBe(
      "C:\\Program Files\\nodejs\\node.exe",
    );
    expect(out).toContain("run node.exe with cli.js and skip");
    expect(out).toContain(
      "PowerShell: $env:BROWX_WORKSPACE='C:\\Users\\QA Tester\\My Workspace\\.browxai'; browxai chrome login",
    );
    expect(out).toContain(
      'cmd.exe:    set "BROWX_WORKSPACE=C:\\Users\\QA Tester\\My Workspace\\.browxai" && browxai chrome login',
    );
    expect(out).toContain(
      "PowerShell: $env:BROWX_WORKSPACE='C:\\Users\\QA Tester\\My Workspace\\.browxai'; browxai chrome start",
    );
    expect(out).toContain(
      'cmd.exe:    set "BROWX_WORKSPACE=C:\\Users\\QA Tester\\My Workspace\\.browxai" && browxai chrome start',
    );
    expect(out).toContain("%USERPROFILE%\\.browxai\\profile");
    expect(out).not.toContain("`BROWX_WORKSPACE='");
  });

  it("normalizes UNC workspace paths cleanly in .mcp.json and shell hints", async () => {
    const code = await runInit(
      ["\\\\fileserver\\workspaces\\My App", "--no-write", "--test-attrs", "data-testid"],
      {
        system: winSystem(),
        distCli: "C:\\Users\\QA Tester\\Projects\\browxai\\dist\\cli.js",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        appBundle: () => undefined,
        runtimeLauncher: () => undefined,
      },
    );
    expect(code).toBe(0);
    const match = out.match(/\{\n\s+"mcpServers":[\s\S]*?\n\}/);
    const parsed = JSON.parse(match![0]);
    expect(parsed.mcpServers.browxai.env.BROWX_WORKSPACE).toBe(
      "\\\\fileserver\\workspaces\\My App\\.browxai",
    );
    expect(out).toContain(
      "$env:BROWX_WORKSPACE='\\\\fileserver\\workspaces\\My App\\.browxai'; browxai chrome login",
    );
  });

  it("names the app's bridge in user-level entries when run from the packaged app", async () => {
    const pkg = "C:\\Program Files\\WindowsApps\\Kalebtec.Browxai_1.0.0.0_x64__abc";
    const shim = `${pkg}\\Resources\\bin\\browxai.exe`;
    const appData = "C:\\Users\\QA Tester\\AppData\\Roaming";
    const code = await runInit(["C:\\w", "--no-write", "--test-attrs", "data-testid"], {
      system: winSystem({
        env: { Path: "C:\\Windows\\System32", APPDATA: appData },
        present: [shim, `${pkg}\\Browxai.exe`, `${appData}\\Claude`],
      }),
      distCli: `${pkg}\\Resources\\app\\dist\\cli.js`,
      execPath: `${pkg}\\Resources\\node\\node.exe`,
      appBundle: () => undefined,
      runtimeLauncher: () => undefined,
      readConfig: () => undefined,
    });
    expect(code).toBe(0);
    expect(out).toContain("use `browxai bridge`");
    expect(out).toContain(JSON.stringify(shim));
    expect(out).toContain('"bridge"');
  });

  it("resolves relative .\\proj and drive-relative C:proj workspaces to absolute Windows paths", async () => {
    for (const [arg, expectedWs] of [
      [".\\proj", "C:\\Users\\QA Tester\\Work\\proj"],
      ["C:proj", "C:\\Users\\QA Tester\\Work\\proj"],
    ] as const) {
      out = "";
      const code = await runInit([arg, "--no-write", "--test-attrs", "data-testid"], {
        system: winSystem(),
        cwd: "C:\\Users\\QA Tester\\Work",
        distCli: "C:\\Users\\QA Tester\\Projects\\browxai\\dist\\cli.js",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        appBundle: () => undefined,
        runtimeLauncher: () => undefined,
      });
      expect(code).toBe(0);
      const match = out.match(/\{\n\s+"mcpServers":[\s\S]*?\n\}/);
      const parsed = JSON.parse(match![0]);
      expect(parsed.mcpServers.browxai.env.BROWX_WORKSPACE).toBe(`${expectedWs}\\.browxai`);
    }
  });

  it("emits a cmd.exe % expansion warning, handles case-insensitive _NPX cache warning, and refuses unsafe batch launchers", async () => {
    const code = await runInit(
      ["C:\\Users\\100%QA\\My Workspace", "--no-write", "--test-attrs", "data-testid"],
      {
        system: winSystem(),
        distCli:
          "C:\\Users\\100%QA\\AppData\\Local\\npm-cache\\_NPX\\abc\\node_modules\\browxai\\dist\\cli.js",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        appBundle: () => undefined,
        runtimeLauncher: () => undefined,
      },
    );
    expect(code).toBe(0);
    expect(out).toContain("inside the npx cache");
    expect(out).toContain("contains '%', which cmd.exe expands");
    // With a `%` in the path, only the PowerShell forms are printed.
    expect(out).toContain(
      "PowerShell: $env:BROWX_WORKSPACE='C:\\Users\\100%QA\\My Workspace\\.browxai'",
    );
    expect(out).not.toContain("cmd.exe:    ");
    expect(out).not.toContain('set "BROWX_WORKSPACE=C:');
    // No npm beside node: no client block, no bare `cmd` or `npx`, a manual hint.
    expect(out).toContain("No npm was found beside node.exe");
    expect(out).not.toContain('"command": "cmd"');
    expect(out).not.toContain("MCP clients found on this machine");

    let err = "";
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
    const failCode = await runInit(
      ["C:\\Users\\R&D\\My Workspace", "--no-write", "--test-attrs", "data-testid"],
      {
        system: winSystem(),
        distCli: "C:\\Users\\R&D\\Projects\\browxai\\dist\\cli.js",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        appBundle: () => undefined,
        runtimeLauncher: () => "C:\\Users\\R&D\\.browxai-runtime\\bin\\browxai.cmd",
      },
    );
    expect(failCode).toBe(1);
    expect(err).toContain("metacharacters");
  });

  it("writes valid JSON user config and retries transient Windows EPERM/EBUSY renames", () => {
    const appData = join(tempDir, "AppData Roaming");
    const claudeDir = join(appData, "Claude");
    mkdirSync(claudeDir, { recursive: true });
    const cfgPath = join(claudeDir, "claude_desktop_config.json");
    writeFileSync(cfgPath, '{"mcpServers":{"other":{"command":"x"}}}\n');

    const sys = winSystem({
      home: tempDir,
      env: { APPDATA: appData },
      exists: existsSync,
    });
    const entry: ServerEntry = {
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Users\\QA Tester\\Projects\\browxai\\dist\\cli.js"],
      env: { BROWX_WORKSPACE: "C:\\Users\\QA Tester\\My Workspace\\.browxai" },
    };
    const plan = planUserConfig("claude-desktop", entry, sys);
    expect(plan.kind).toBe("add");
    if (plan.kind !== "add") return;

    let transientFailures = 2;
    const sleeps: number[] = [];
    applyUserConfig(plan, {
      platform: "win32",
      sync: () => {},
      sleep: (ms) => void sleeps.push(ms),
      rename: (from, to) => {
        if (transientFailures > 0 && String(to).endsWith("claude_desktop_config.json")) {
          transientFailures--;
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        }
        renameSync(from, to);
      },
    });
    expect(sleeps).toEqual([25, 50]);
    const written = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(written.mcpServers.browxai).toEqual(entry);
    expect(written.mcpServers.other).toEqual({ command: "x" });
  });
});

describe("init-smoke Windows env and SIGBREAK support", () => {
  it("forwards extra Windows system env vars on win32 and leaves POSIX minimal", () => {
    const winEnv = buildSmokeEnv(
      "C:\\Temp\\smoke",
      {
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        windir: "C:\\Windows",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        tmp: "C:\\Temp",
        PathExt: ".COM;.EXE;.BAT;.CMD",
        UNRELATED_SECRET: "nope",
      },
      "win32",
    );
    expect(winEnv).toEqual({
      BROWX_WORKSPACE: "C:\\Temp\\smoke",
      BROWX_HEADLESS: "1",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      WINDIR: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      TMP: "C:\\Temp",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    });

    expect(
      buildSmokeEnv("/tmp/smoke", { WINDIR: "C:\\Windows", COMSPEC: "cmd.exe" }, "linux"),
    ).toEqual({
      BROWX_WORKSPACE: "/tmp/smoke",
      BROWX_HEADLESS: "1",
    });
  });

  it("cleans up and exits 130 on SIGBREAK when platform is win32", () => {
    const emitter = new EventEmitter();
    const exits: number[] = [];
    const host: SignalHost = {
      on: (event, listener) => emitter.on(event, listener),
      off: (event, listener) => emitter.off(event, listener),
      exit: (code) => void exits.push(code),
    };
    let cleaned = 0;
    onInterrupt(() => void cleaned++, host, "win32");
    emitter.emit("SIGBREAK", "SIGBREAK");
    expect(cleaned).toBe(1);
    expect(exits).toEqual([130]);
    expect(emitter.listenerCount("SIGBREAK")).toBe(0);
  });
});
