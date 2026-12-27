import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseWindowsBuild,
  WINDOWS_CAPTURE_MIN_BUILD,
  windowsDesktopHelperRows,
} from "./doctor-desktop-windows.js";
import type { WindowsAclDeps } from "../engine/adapters/desktop/helper-windows-acl.js";

const DEFAULT_PS_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const DEFAULT_WHOAMI_EXE = "C:\\Windows\\System32\\whoami.exe";
const TEST_WIN_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const safeWindowsAcl: WindowsAclDeps = {
  currentUserSid: TEST_WIN_SID,
  execTool: (_file, args) =>
    `${args[0]!} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\r\n    BUILTIN\\Administrators:(OI)(CI)(F)\r\n    ${TEST_WIN_SID}:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
};

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("windowsDesktopHelperRows", () => {
  it("parses Windows build numbers cleanly", () => {
    expect(parseWindowsBuild("10.0.22631")).toBe(22631);
    expect(parseWindowsBuild("10.0.17763")).toBe(17763);
    expect(parseWindowsBuild("bad")).toBeUndefined();
  });

  it("passes on interactive medium-integrity session with valid Authenticode and build >= 18362", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browxai-win-doc-"));
    dirs.push(dir);
    const bin = join(dir, "browxai-desktop-helper.exe");
    writeFileSync(bin, "stub");

    let capturedPsCmd = "";
    let capturedWhoamiCmd = "";
    let capturedPsArgs: readonly string[] = [];
    let capturedPsEnv: NodeJS.ProcessEnv | undefined;
    const rows = await windowsDesktopHelperRows({
      ctx: {
        env: { BROWX_DESKTOP_HELPER_PATH: bin, SESSIONNAME: "Console" },
        home: dir,
        platform: "win32",
        uid: undefined,
        windowsAcl: safeWindowsAcl,
      },
      arch: "x64",
      osRelease: `10.0.${WINDOWS_CAPTURE_MIN_BUILD}`,
      run: (cmd, args, opts) => {
        if (cmd === DEFAULT_PS_EXE) {
          capturedPsCmd = cmd;
          capturedPsArgs = args;
          capturedPsEnv = opts?.env;
          return "Valid|CN=Example Publisher\n";
        }
        if (cmd === DEFAULT_WHOAMI_EXE) {
          capturedWhoamiCmd = cmd;
          return '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""\n';
        }
        return "";
      },
    });
    expect(capturedPsCmd).toBe(DEFAULT_PS_EXE);
    expect(capturedWhoamiCmd).toBe(DEFAULT_WHOAMI_EXE);
    expect(capturedPsArgs).toHaveLength(4);
    expect(capturedPsArgs.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(capturedPsArgs[3]).toContain("$env:BROWX_DOCTOR_TARGET_PATH");
    expect(capturedPsArgs.some((a) => a.includes(bin))).toBe(false);
    expect(capturedPsEnv?.BROWX_DOCTOR_TARGET_PATH).toBe(bin);
    expect(rows.every((r) => r.ok && !r.warn)).toBe(true);
    expect(rows.some((r) => r.detail.includes("Authenticode signer: valid"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("interactive console"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("not elevated"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("Windows.Graphics.Capture"))).toBe(true);
  });

  it("warns on unsigned binary, non-interactive session, elevated token, and old build without failing doctor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browxai-win-doc-"));
    dirs.push(dir);
    const bin = join(dir, "browxai-desktop-helper.exe");
    writeFileSync(bin, "stub");

    const rows = await windowsDesktopHelperRows({
      ctx: {
        env: { BROWX_DESKTOP_HELPER_PATH: bin },
        home: dir,
        platform: "win32",
        uid: undefined,
        windowsAcl: safeWindowsAcl,
      },
      arch: "x64",
      osRelease: "10.0.17763",
      run: (cmd) => {
        if (cmd === DEFAULT_PS_EXE) return "NotSigned|\n";
        if (cmd === DEFAULT_WHOAMI_EXE)
          return '"Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""\n';
        return "";
      },
    });
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("NotSigned"))).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("SESSIONNAME is unset"))).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("running elevated"))).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("below Windows 10 1903"))).toBe(true);
  });

  it("resolves SystemRoot for PowerShell and whoami and falls back to C:\\Windows when unsafe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browxai-win-doc-"));
    dirs.push(dir);
    const bin = join(dir, "browxai-desktop-helper.exe");
    writeFileSync(bin, "stub");

    const customCmds: string[] = [];
    await windowsDesktopHelperRows({
      ctx: {
        env: {
          BROWX_DESKTOP_HELPER_PATH: bin,
          SESSIONNAME: "Console",
          SystemRoot: "D:\\Windows",
        },
        home: dir,
        platform: "win32",
        uid: undefined,
        windowsAcl: safeWindowsAcl,
      },
      arch: "x64",
      osRelease: `10.0.${WINDOWS_CAPTURE_MIN_BUILD}`,
      run: (cmd) => {
        customCmds.push(cmd);
        return "";
      },
    });
    expect(customCmds).toEqual([
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "D:\\Windows\\System32\\whoami.exe",
    ]);

    const fallbackCmds: string[] = [];
    await windowsDesktopHelperRows({
      ctx: {
        env: {
          BROWX_DESKTOP_HELPER_PATH: bin,
          SESSIONNAME: "Console",
          SystemRoot: "C:\\Windows\\..\\evil",
        },
        home: dir,
        platform: "win32",
        uid: undefined,
        windowsAcl: safeWindowsAcl,
      },
      arch: "x64",
      osRelease: `10.0.${WINDOWS_CAPTURE_MIN_BUILD}`,
      run: (cmd) => {
        fallbackCmds.push(cmd);
        return "";
      },
    });
    expect(fallbackCmds).toEqual([DEFAULT_PS_EXE, DEFAULT_WHOAMI_EXE]);
  });

  it("warns over SSH and accepts Windows Terminal with SESSIONNAME unset", async () => {
    const sessionRow = async (env: NodeJS.ProcessEnv) => {
      const rows = await windowsDesktopHelperRows({
        ctx: { env, home: tmpdir(), platform: "win32", uid: undefined },
        arch: "x64",
        osRelease: `10.0.${WINDOWS_CAPTURE_MIN_BUILD}`,
        run: () => "",
      });
      return rows.find((r) => r.detail.startsWith("Windows session:"))!;
    };
    const ssh = await sessionRow({
      SESSIONNAME: "Console",
      SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22",
    });
    expect(ssh.warn).toBe(true);
    expect(ssh.detail).toContain("SSH session");
    const terminal = await sessionRow({ WT_SESSION: "guid-123" });
    expect(terminal.warn).toBeUndefined();
    expect(terminal.info).toBe(true);
  });
});
