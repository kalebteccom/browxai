import { describe, expect, it } from "vitest";
import { findingsFrom, type DoctorFacts } from "../doctor/findings-from.js";
import { loadFindingsRegistry } from "../doctor/findings-registry.js";
import { formatDoctor } from "./doctor-summary.js";
import { resolveFindings } from "./doctor-findings.js";
import {
  detectWindowsInteractiveSession,
  hasWindowsPathShim,
  isLongWindowsPath,
  isPathInsideOneDrive,
  parseLongPathsRegistryOutput,
  parsePowerShellPolicy,
  probeWindowsEnv,
  windowsProbeTimeoutMs,
  type WindowsEnvCommandRunner,
  type WindowsEnvDoctorDeps,
} from "./doctor-windows-env.js";

const REG_EXE = "C:\\Windows\\System32\\reg.exe";
const PS_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const LONG_WORKSPACE =
  "C:\\Users\\developer\\Documents\\Projects\\organization\\monorepo\\packages\\browxai-workspace-dir";
const WINDOWS_CODES = [
  "windows.long-paths-disabled",
  "windows.powershell-policy",
  "windows.path-shim-missing",
  "windows.not-interactive-session",
  "windows.onedrive-workspace",
  "windows.defender-quarantine-hint",
];

const registry = loadFindingsRegistry();

function healthyWindowsDeps(overrides: Partial<WindowsEnvDoctorDeps> = {}): WindowsEnvDoctorDeps {
  const npmBin = "C:\\Users\\dev\\AppData\\Roaming\\npm";
  const run: WindowsEnvCommandRunner = (cmd, args) => {
    if (cmd === REG_EXE) {
      return { status: 0, stdout: "    LongPathsEnabled    REG_DWORD    0x1\r\n", stderr: "" };
    }
    if (cmd === PS_EXE && args.includes("Get-ExecutionPolicy")) {
      return { status: 0, stdout: "RemoteSigned\r\n", stderr: "" };
    }
    if (cmd === PS_EXE) {
      return { status: 0, stdout: "Valid|CN=Example Publisher\r\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return {
    platform: "win32",
    home: "C:\\Users\\dev",
    workspaceRoot: "C:\\Users\\dev\\.browxai",
    desktopActive: false,
    env: {
      USERPROFILE: "C:\\Users\\dev",
      APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
      Path: `C:\\Windows\\System32;${npmBin}`,
      SESSIONNAME: "Console",
      USERNAME: "dev",
      USERDOMAIN: "WORKSTATION",
    },
    run,
    exists: (p) => p.toLowerCase() === `${npmBin}\\browxai.cmd`.toLowerCase(),
    ...overrides,
  };
}

/** The `windows.*` codes the registry raises for a probe, with or without desktop apps on. */
function windowsCodes(deps: WindowsEnvDoctorDeps, desktopOn = false): string[] {
  const probe = probeWindowsEnv(deps);
  if (!probe) return [];
  const facts: DoctorFacts = {
    platform: "windows",
    "capabilities.effective": desktopOn ? ["read", "native-desktop"] : ["read"],
    ...probe.facts,
  };
  return findingsFrom(registry, facts, "cli").map((f) => f.code);
}

describe("doctor-windows-env pure helpers", () => {
  it("gives PowerShell a longer timeout than other System32 tools", () => {
    expect(windowsProbeTimeoutMs(PS_EXE)).toBe(10_000);
    expect(windowsProbeTimeoutMs(REG_EXE)).toBe(3_000);
  });

  it("parses LongPathsEnabled registry output", () => {
    const out = (stdout: string, status = 0, stderr = "") => ({ status, stdout, stderr });
    expect(parseLongPathsRegistryOutput(out("    LongPathsEnabled    REG_DWORD    0x1\r\n"))).toBe(
      true,
    );
    expect(parseLongPathsRegistryOutput(out("    LongPathsEnabled    REG_DWORD    0x0\r\n"))).toBe(
      false,
    );
    expect(
      parseLongPathsRegistryOutput(
        out("", 1, "ERROR: The system was unable to find the specified registry key or value.\r\n"),
      ),
    ).toBe(false);
    expect(parseLongPathsRegistryOutput({ status: null, stdout: "", stderr: "" })).toBeUndefined();
  });

  it("parses Get-ExecutionPolicy output", () => {
    expect(parsePowerShellPolicy({ status: 0, stdout: "Restricted\r\n", stderr: "" })).toBe(
      "Restricted",
    );
    expect(parsePowerShellPolicy({ status: 0, stdout: "RemoteSigned\n", stderr: "" })).toBe(
      "RemoteSigned",
    );
    expect(parsePowerShellPolicy({ status: 1, stdout: "", stderr: "failed" })).toBeUndefined();
  });

  it("detects long or deeply nested Windows paths", () => {
    expect(isLongWindowsPath("C:\\Users\\dev\\.browxai")).toBe(false);
    expect(isLongWindowsPath(LONG_WORKSPACE)).toBe(true);
    expect(isLongWindowsPath(`C:\\a\\${"x".repeat(100)}`)).toBe(true);
  });

  it("detects OneDrive paths by env root or path segment", () => {
    const env = {
      OneDrive: "C:\\Users\\dev\\OneDrive",
      OneDriveCommercial: "C:\\Users\\dev\\OneDrive - Contoso",
    };
    expect(isPathInsideOneDrive("C:\\Users\\dev\\OneDrive\\.browxai", env)).toBe(true);
    expect(isPathInsideOneDrive("c:/users/dev/onedrive - contoso/work", env)).toBe(true);
    expect(isPathInsideOneDrive("D:\\Sync\\OneDrive - Personal\\browxai", {})).toBe(true);
    expect(isPathInsideOneDrive("C:\\Users\\dev\\.browxai", env)).toBe(false);
  });

  it("reads Path case-insensitively and finds browxai.cmd or browxai.exe", () => {
    const env = { Path: 'C:\\Windows\\System32;"C:\\Users\\dev\\AppData\\Roaming\\npm\\"' };
    expect(
      hasWindowsPathShim(
        env,
        (p) => p.toLowerCase() === "c:\\users\\dev\\appdata\\roaming\\npm\\browxai.cmd",
      ),
    ).toBe(true);
    expect(hasWindowsPathShim(env, () => false)).toBe(false);
  });

  it("classifies interactive, SSH, service and session 0 processes", () => {
    expect(detectWindowsInteractiveSession({ SESSIONNAME: "Console" }).interactive).toBe(true);
    expect(detectWindowsInteractiveSession({ SESSIONNAME: "RDP-Tcp#2" }).interactive).toBe(true);
    expect(detectWindowsInteractiveSession({ WT_SESSION: "guid-123" }).interactive).toBe(true);
    expect(
      detectWindowsInteractiveSession({ SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" }).interactive,
    ).toBe(false);
    expect(detectWindowsInteractiveSession({ SESSIONNAME: "Services" }).interactive).toBe(false);
    expect(detectWindowsInteractiveSession({ USERNAME: "SYSTEM" }).interactive).toBe(false);
    expect(detectWindowsInteractiveSession({ SESSIONNAME: "Console" }, 0).interactive).toBe(false);
  });
});

describe("probeWindowsEnv", () => {
  it("probes nothing on macOS and Linux", () => {
    let ran = false;
    const run: WindowsEnvCommandRunner = () => {
      ran = true;
      return { status: 0, stdout: "", stderr: "" };
    };
    expect(probeWindowsEnv({ platform: "darwin", env: {}, run })).toBeUndefined();
    expect(probeWindowsEnv({ platform: "linux", env: {}, run })).toBeUndefined();
    expect(ran).toBe(false);
  });

  it("raises nothing on a healthy Windows host", () => {
    expect(windowsCodes(healthyWindowsDeps(), true)).toEqual([]);
  });

  it("spawns reg.exe and PowerShell by absolute System32 path, never by bare name", () => {
    const cmds: string[] = [];
    const record: WindowsEnvCommandRunner = (cmd) => {
      cmds.push(cmd);
      return { status: 0, stdout: "", stderr: "" };
    };
    probeWindowsEnv(
      healthyWindowsDeps({
        workspaceRoot: LONG_WORKSPACE,
        env: { ...healthyWindowsDeps().env, SystemRoot: "D:\\CustomWin" },
        run: record,
      }),
    );
    expect(cmds).toEqual([
      "D:\\CustomWin\\System32\\reg.exe",
      "D:\\CustomWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ]);

    cmds.length = 0;
    probeWindowsEnv(
      healthyWindowsDeps({
        workspaceRoot: LONG_WORKSPACE,
        env: { ...healthyWindowsDeps().env, SystemRoot: "C:\\Windows\\..\\attacker" },
        run: record,
      }),
    );
    expect(cmds).toEqual([REG_EXE, PS_EXE]);
  });

  it("raises windows.long-paths-disabled for a long workspace with LongPathsEnabled off", () => {
    const deps = healthyWindowsDeps({
      workspaceRoot: LONG_WORKSPACE,
      run: (cmd, args) => {
        if (cmd === REG_EXE) {
          return { status: 0, stdout: "    LongPathsEnabled    REG_DWORD    0x0\r\n", stderr: "" };
        }
        if (cmd === PS_EXE && args.includes("Get-ExecutionPolicy")) {
          return { status: 0, stdout: "RemoteSigned\r\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(windowsCodes(deps)).toEqual(["windows.long-paths-disabled"]);
    expect(probeWindowsEnv(deps)!.detailsByCode["windows.long-paths-disabled"]![0]).toContain(
      `(${LONG_WORKSPACE.length} chars)`,
    );
  });

  it("skips the registry query for a short workspace", () => {
    const cmds: string[] = [];
    const probe = probeWindowsEnv(
      healthyWindowsDeps({
        run: (cmd) => {
          cmds.push(cmd);
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    );
    expect(cmds).not.toContain(REG_EXE);
    expect(probe!.facts["windows.longPathsEnabled"]).toBeUndefined();
  });

  it("raises windows.powershell-policy for Restricted and AllSigned only", () => {
    const policy = (name: string) =>
      healthyWindowsDeps({
        run: (cmd, args) =>
          cmd === PS_EXE && args.includes("Get-ExecutionPolicy")
            ? { status: 0, stdout: `${name}\r\n`, stderr: "" }
            : { status: 0, stdout: "", stderr: "" },
      });
    expect(windowsCodes(policy("Restricted"))).toEqual(["windows.powershell-policy"]);
    expect(windowsCodes(policy("AllSigned"))).toEqual(["windows.powershell-policy"]);
    expect(windowsCodes(policy("Bypass"))).toEqual([]);
    expect(
      probeWindowsEnv(policy("Restricted"))!.detailsByCode["windows.powershell-policy"],
    ).toEqual(["policy=Restricted"]);
  });

  it("leaves the PowerShell fact unprobed when Get-ExecutionPolicy fails", () => {
    const probe = probeWindowsEnv(
      healthyWindowsDeps({ run: () => ({ status: null, stdout: "", stderr: "" }) }),
    );
    expect(probe!.facts["windows.powershellBlocksScripts"]).toBeUndefined();
  });

  it("raises windows.path-shim-missing when no PATH entry holds browxai.cmd", () => {
    const deps = healthyWindowsDeps({ exists: () => false });
    expect(windowsCodes(deps)).toEqual(["windows.path-shim-missing"]);
    expect(probeWindowsEnv(deps)!.detailsByCode["windows.path-shim-missing"]).toEqual([
      "expected C:\\Users\\dev\\AppData\\Roaming\\npm",
    ]);
  });

  it("raises windows.not-interactive-session over SSH or in session 0, only with desktop apps on", () => {
    const ssh = healthyWindowsDeps({
      env: { ...healthyWindowsDeps().env, SSH_CONNECTION: "192.168.1.5 50123 192.168.1.10 22" },
    });
    expect(windowsCodes(ssh, true)).toEqual(["windows.not-interactive-session"]);
    expect(windowsCodes(ssh, false)).toEqual([]);
    expect(probeWindowsEnv(ssh)!.detailsByCode["windows.not-interactive-session"]).toEqual([
      "SSH session",
    ]);
    expect(windowsCodes(healthyWindowsDeps({ sessionId: 0 }), true)).toEqual([
      "windows.not-interactive-session",
    ]);
  });

  it("raises windows.onedrive-workspace for a workspace or profile inside OneDrive", () => {
    expect(
      windowsCodes(
        healthyWindowsDeps({
          workspaceRoot: "C:\\Users\\dev\\OneDrive\\.browxai",
          env: { ...healthyWindowsDeps().env, OneDrive: "C:\\Users\\dev\\OneDrive" },
        }),
      ),
    ).toEqual(["windows.onedrive-workspace"]);
    expect(
      windowsCodes(
        healthyWindowsDeps({ profileRoot: "C:\\Users\\dev\\OneDrive - Contoso\\browxai-profile" }),
      ),
    ).toEqual(["windows.onedrive-workspace"]);
  });

  it("raises windows.defender-quarantine-hint for an unsigned override or a missing helper", () => {
    const overrideBin = "C:\\dev\\browxai-desktop-helper.exe";
    let psArgs: readonly string[] = [];
    let psEnv: NodeJS.ProcessEnv | undefined;
    const unsigned = healthyWindowsDeps({
      env: { ...healthyWindowsDeps().env, BROWX_DESKTOP_HELPER_PATH: overrideBin },
      exists: (p) =>
        p.toLowerCase() === "c:\\users\\dev\\appdata\\roaming\\npm\\browxai.cmd" ||
        p.toLowerCase() === overrideBin.toLowerCase(),
      run: (cmd, args, opts) => {
        if (cmd === PS_EXE && args.includes("Get-ExecutionPolicy")) {
          return { status: 0, stdout: "RemoteSigned\r\n", stderr: "" };
        }
        if (cmd === PS_EXE) {
          psArgs = args;
          psEnv = opts?.env;
          return { status: 0, stdout: "NotSigned|\r\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(windowsCodes(unsigned)).toEqual(["windows.defender-quarantine-hint"]);
    expect(
      probeWindowsEnv(unsigned)!.detailsByCode["windows.defender-quarantine-hint"]![0],
    ).toContain("NotSigned");
    // The helper path reaches PowerShell through the environment, never the command line.
    expect(psArgs.some((a) => a.includes(overrideBin))).toBe(false);
    expect(psEnv?.BROWX_DOCTOR_TARGET_PATH).toBe(overrideBin);

    expect(windowsCodes(healthyWindowsDeps({ desktopActive: true }), true)).toEqual([
      "windows.defender-quarantine-hint",
    ]);
  });

  it("looks for the helper under BROWX_DESKTOP_HELPER_DIR when set", () => {
    const seen: string[] = [];
    probeWindowsEnv(
      healthyWindowsDeps({
        desktopActive: true,
        env: { ...healthyWindowsDeps().env, BROWX_DESKTOP_HELPER_DIR: "D:\\helpers" },
        exists: (p) => {
          seen.push(p);
          return false;
        },
      }),
    );
    expect(seen).toContain("D:\\helpers\\bin\\browxai-desktop-helper.exe");
  });

  it("raises all six codes together and prints them with their codes under --verbose", () => {
    const longOneDrive =
      "C:\\Users\\developer\\OneDrive - Contoso\\Documents\\Projects\\monorepo\\packages\\browxai-workspace";
    const deps = healthyWindowsDeps({
      workspaceRoot: longOneDrive,
      desktopActive: true,
      sessionId: 0,
      exists: () => false,
      env: {
        USERPROFILE: "C:\\Users\\developer",
        APPDATA: "C:\\Users\\developer\\AppData\\Roaming",
        Path: "C:\\Windows\\System32",
        OneDriveCommercial: "C:\\Users\\developer\\OneDrive - Contoso",
      },
      run: (cmd, args) => {
        if (cmd === REG_EXE) {
          return { status: 0, stdout: "    LongPathsEnabled    REG_DWORD    0x0\r\n", stderr: "" };
        }
        if (cmd === PS_EXE && args.includes("Get-ExecutionPolicy")) {
          return { status: 0, stdout: "Restricted\r\n", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(windowsCodes(deps, true)).toEqual(WINDOWS_CODES);

    const probe = probeWindowsEnv(deps)!;
    const facts: DoctorFacts = {
      platform: "windows",
      "capabilities.effective": ["read", "native-desktop"],
      ...probe.facts,
    };
    const specs = findingsFrom(registry, facts, "cli");
    const resolved = resolveFindings(specs, "en", { detailsByCode: probe.detailsByCode });
    const verbose = formatDoctor([{ name: "node", ok: true, detail: "v22.14.0" }], {
      verbose: true,
      version: "0.31.0",
      findings: resolved,
    });
    for (const code of WINDOWS_CODES) expect(verbose.text).toContain(code);
    expect(verbose.text).toContain("Set-ExecutionPolicy -Scope CurrentUser RemoteSigned");
    // Every finding is attention, so doctor still exits 0.
    expect(verbose.allOk).toBe(true);

    const spanish = resolveFindings(specs, "es");
    expect(spanish.find((f) => f.code === "windows.powershell-policy")!.title).toBe(
      "PowerShell bloquea el script de browxai",
    );
  });
});
