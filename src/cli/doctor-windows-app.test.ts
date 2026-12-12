import { describe, expect, it, vi } from "vitest";
import {
  isWindowsMsixExecPath,
  parsePackageSignatureKind,
  parseSealStatusStrength,
  parseStartupTaskStatus,
  probeWindowsMsix,
  windowsAppCheck,
  type WindowsDaemonPipeProbe,
  type WindowsMsixProbeResult,
  type WindowsSealKeyStrength,
} from "./doctor-windows-app.js";
import { formatDoctor } from "./doctor-summary.js";
import { resolveWindowsPowerShellPath } from "../util/win32-fs.js";

const MSIX_NODE =
  "C:\\Program Files\\WindowsApps\\Kalebtec.Browxai.Placeholder_0.29.1.0_x64__0000000000000\\Resources\\node\\node.exe";

describe("doctor-windows-app parsers", () => {
  it("recognizes MSIX bundled node paths and rejects non-MSIX paths", () => {
    expect(isWindowsMsixExecPath(MSIX_NODE)).toBe(true);
    expect(isWindowsMsixExecPath("C:\\Program Files\\nodejs\\node.exe")).toBe(false);
    expect(isWindowsMsixExecPath("/opt/homebrew/bin/node")).toBe(false);
  });

  it("normalizes PackageSignatureKind to a closed value-free set", () => {
    expect(parsePackageSignatureKind("Store")).toBe("Store");
    expect(parsePackageSignatureKind("developer")).toBe("Developer");
    expect(parsePackageSignatureKind("Enterprise")).toBe("Enterprise");
    expect(parsePackageSignatureKind("System")).toBe("System");
    expect(parsePackageSignatureKind("None")).toBe("unsigned");
    expect(parsePackageSignatureKind("unsigned")).toBe("unsigned");
    expect(parsePackageSignatureKind("C:\\Users\\secret\\path")).toBe("unknown");
  });

  it("normalizes StartupTask state to a closed value-free set", () => {
    expect(parseStartupTaskStatus("Enabled")).toBe("enabled");
    expect(parseStartupTaskStatus("Disabled")).toBe("disabled");
    expect(parseStartupTaskStatus("DisabledByUser")).toBe("disabled-by-user");
    expect(parseStartupTaskStatus("DisabledByPolicy")).toBe("disabled-by-policy");
    expect(parseStartupTaskStatus("EnabledByPolicy")).toBe("enabled-by-policy");
    expect(parseStartupTaskStatus("Unavailable")).toBe("unavailable");
    expect(parseStartupTaskStatus("anything-else")).toBe("unknown");
  });

  it("extracts only cng-ksp or dpapi-fallback from seal-status JSON", () => {
    expect(parseSealStatusStrength('{"version":1,"ok":true,"strength":"cng-ksp"}')).toBe("cng-ksp");
    expect(parseSealStatusStrength('{"version":1,"ok":true,"strength":"dpapi-fallback"}')).toBe(
      "dpapi-fallback",
    );
    expect(parseSealStatusStrength('{"version":1,"ok":true,"strength":"other"}')).toBe("unknown");
    expect(parseSealStatusStrength("not-json")).toBe("unknown");
    expect(parseSealStatusStrength("")).toBe("unknown");
  });

  it("resolves powershell.exe strictly by absolute SystemRoot/WINDIR path and never via PATH", () => {
    expect(resolveWindowsPowerShellPath({ SystemRoot: "D:\\WinOS" })).toBe(
      "D:\\WinOS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(resolveWindowsPowerShellPath({ WINDIR: "E:\\Windows\\" })).toBe(
      "E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(resolveWindowsPowerShellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    // Reject relative, UNC, or traversal values and fall back to canonical C:\Windows path
    for (const bad of [
      "Windows",
      "powershell.exe",
      "\\\\attacker\\share",
      "C:\\Windows\\..\\Evil",
      "C:\\Windows\\.",
    ]) {
      expect(resolveWindowsPowerShellPath({ SystemRoot: bad }), bad).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
    }

    let seenBinary = "";
    const res = probeWindowsMsix(MSIX_NODE, { SystemRoot: "C:\\Windows" }, (file) => {
      seenBinary = file;
      return "PACKAGED|Store|Enabled\n";
    });
    expect(seenBinary).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(seenBinary).not.toBe("powershell.exe");
    expect(res).toEqual({
      packaged: true,
      signatureKind: "Store",
      startupTask: "enabled",
    });
  });
});

describe("windowsAppCheck", () => {
  it("returns undefined on macOS and Linux without running any probes", async () => {
    const probeMsix = vi.fn<() => WindowsMsixProbeResult>();
    const probeSealStrength = vi.fn<() => WindowsSealKeyStrength>();
    const probeDaemonPipe = vi.fn<() => Promise<WindowsDaemonPipeProbe>>();

    for (const platform of ["darwin", "linux"] as const) {
      const row = await windowsAppCheck({
        platform,
        execPath: MSIX_NODE,
        probeMsix,
        probeSealStrength,
        probeDaemonPipe,
      });
      expect(row).toBeUndefined();
    }
    expect(probeMsix).not.toHaveBeenCalled();
    expect(probeSealStrength).not.toHaveBeenCalled();
    expect(probeDaemonPipe).not.toHaveBeenCalled();
  });

  it("emits an informational row for a healthy Store-signed MSIX install", async () => {
    const row = await windowsAppCheck({
      platform: "win32",
      execPath: MSIX_NODE,
      probeMsix: () => ({
        packaged: true,
        signatureKind: "Store",
        startupTask: "enabled",
      }),
      probeSealStrength: () => "cng-ksp",
      probeDaemonPipe: async () => ({ state: "reachable" }),
    });

    expect(row).toEqual({
      name: "windows-app",
      ok: true,
      info: true,
      detail:
        "inside the Windows app, signature Store, startup task enabled, seal key cng-ksp, daemon pipe reachable",
    });
    expect(row?.detail).not.toContain("WindowsApps");
    expect(row?.detail).not.toContain("\\\\.\\pipe\\");
  });

  it("warns without failing doctor on a Developer-signed sideloaded build", async () => {
    const row = await windowsAppCheck({
      platform: "win32",
      execPath: MSIX_NODE,
      probeMsix: () => ({
        packaged: true,
        signatureKind: "Developer",
        startupTask: "disabled",
      }),
      probeSealStrength: () => "cng-ksp",
      probeDaemonPipe: async () => ({ state: "reachable" }),
    });

    expect(row?.ok).toBe(true);
    expect(row?.warn).toBe(true);
    expect(row?.detail).toContain("signature Developer");
    expect(row?.detail).toContain("startup task disabled");
    expect(row?.fix).toContain("Microsoft Store");
  });

  it("warns when DPAPI fallback is active and when the packaged daemon is not answering", async () => {
    const row = await windowsAppCheck({
      platform: "win32",
      execPath: MSIX_NODE,
      probeMsix: () => ({
        packaged: true,
        signatureKind: "Store",
        startupTask: "enabled",
      }),
      probeSealStrength: () => "dpapi-fallback",
      probeDaemonPipe: async () => ({ state: "unreachable" }),
    });

    expect(row?.ok).toBe(true);
    expect(row?.warn).toBe(true);
    expect(row?.detail).toContain("seal key dpapi-fallback");
    expect(row?.detail).toContain("no daemon on the pipe");
    expect(row?.fix).toContain("DPAPI fallback");
    expect(row?.fix).toContain("browxai bridge");
  });

  it("reports unpackaged npm runs cleanly as informational and never fails doctor", async () => {
    const row = await windowsAppCheck({
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      probeMsix: () => ({
        packaged: false,
        signatureKind: "unsigned",
        startupTask: "unavailable",
      }),
      probeSealStrength: () => "unknown",
      probeDaemonPipe: async () => ({ state: "unverified" }),
    });

    expect(row).toEqual({
      name: "windows-app",
      ok: true,
      info: true,
      detail:
        "not running from the Windows app, seal key unknown, daemon pipe unverified (no pinned Windows helper installed)",
    });

    const out = formatDoctor([row!], { verbose: true, version: "0.29.1" });
    expect(out.allOk).toBe(true);
    expect(out.text).toContain("windows-app");
  });
});
