import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseWindowsBuild,
  WINDOWS_CAPTURE_MIN_BUILD,
  windowsDesktopHelperRows,
} from "./doctor-desktop-windows.js";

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

    let capturedPsArgs: readonly string[] = [];
    let capturedPsEnv: NodeJS.ProcessEnv | undefined;
    const rows = await windowsDesktopHelperRows({
      ctx: {
        env: { BROWX_DESKTOP_HELPER_PATH: bin, SESSIONNAME: "Console" },
        home: dir,
        platform: "win32",
        uid: undefined,
      },
      arch: "x64",
      osRelease: `10.0.${WINDOWS_CAPTURE_MIN_BUILD}`,
      run: (cmd, args, opts) => {
        if (cmd === "powershell.exe") {
          capturedPsArgs = args;
          capturedPsEnv = opts?.env;
          return "Valid|CN=Example Publisher\n";
        }
        if (cmd === "whoami")
          return '"Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""\n';
        return "";
      },
    });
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
      },
      arch: "x64",
      osRelease: "10.0.17763",
      run: (cmd) => {
        if (cmd === "powershell.exe") return "NotSigned|\n";
        if (cmd === "whoami")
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
});
