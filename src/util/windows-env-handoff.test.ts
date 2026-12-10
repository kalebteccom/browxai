import { describe, expect, it } from "vitest";
import {
  buildWindowsDaemonHandoffEnv,
  redactEnvKeysForLog,
  scrubWindowsChildEnv,
} from "./windows-env-handoff.js";
import { formatHardenedWindowsPipeName } from "./windows-pipe.js";

const SAMPLE_SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const DAEMON_PIPE = formatHardenedWindowsPipeName(
  "daemon",
  SAMPLE_SID,
  "0123456789abcdef0123456789abcdef",
);
const OPERATOR_PIPE = formatHardenedWindowsPipeName(
  "operator",
  SAMPLE_SID,
  "fedcba9876543210fedcba9876543210",
);

describe("windows-env-handoff scrubbing and R7 parity", () => {
  it("strips NODE_OPTIONS, inherited operator credentials, spoofed source/teams, and secrets", () => {
    const scrubbed = scrubWindowsChildEnv({
      PATH: "C:\\Windows\\System32",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      NODE_OPTIONS: "--require C:\\evil.js",
      BROWX_OPERATOR_SOCKET: "\\\\.\\pipe\\spoofed",
      BROWX_OPERATOR_TOKEN: "stolen-token-value-1234567890",
      BROWX_DESKTOP_APPS_SOURCE: "path:c:\\windows\\system32\\cmd.exe",
      BROWX_DESKTOP_APPS_TEAMS: "path:c:\\evil.exe=SPOOFED",
      BROWX_CAPTCHA_API_KEY: "secret-captcha-key",
      BROWX_OATHTOOL_SEEDS: "secret-seed",
      AWS_SECRET_ACCESS_KEY: "secret-aws",
      GITHUB_TOKEN: "secret-gh",
    });

    expect(scrubbed).toEqual({
      PATH: "C:\\Windows\\System32",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    });
    expect(scrubbed.NODE_OPTIONS).toBeUndefined();
    expect(scrubbed.BROWX_OPERATOR_SOCKET).toBeUndefined();
    expect(scrubbed.BROWX_OPERATOR_TOKEN).toBeUndefined();
    expect(scrubbed.BROWX_DESKTOP_APPS_SOURCE).toBeUndefined();
    expect(scrubbed.BROWX_DESKTOP_APPS_TEAMS).toBeUndefined();
    expect(scrubbed.BROWX_CAPTCHA_API_KEY).toBeUndefined();
    expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it("keeps inherited R7 high-reach allows out of BROWX_DESKTOP_APPS_SOURCE and replaces operator secrets", () => {
    const env = buildWindowsDaemonHandoffEnv({
      inheritedEnv: {
        SYSTEMROOT: "C:\\Windows",
        NODE_OPTIONS: "--import evil.mjs",
        BROWX_OPERATOR_SOCKET: "\\\\.\\pipe\\inherited-spoof",
        BROWX_OPERATOR_TOKEN: "inherited-token",
        BROWX_DESKTOP_APPS: "path:c:\\program files\\chrome\\chrome.exe",
        BROWX_DESKTOP_APPS_SOURCE: "path:c:\\program files\\chrome\\chrome.exe",
        BROWX_DESKTOP_APPS_TEAMS: "path:c:\\evil.exe=TEAM",
        BROWX_DESKTOP_PERMABAN: "path:c:\\blocked.exe",
      },
      daemonPipe: DAEMON_PIPE,
      operatorChannel: { pipe: OPERATOR_PIPE, token: "a".repeat(64) },
      sealedFileValid: true,
      fileDesktopAllows: [
        { id: "aumid:Example.Notes_123!App", eligibleForSource: true },
        { id: "path:c:\\migrated-terminal.exe", eligibleForSource: false },
        { id: "path:c:\\blocked.exe", eligibleForSource: true },
      ],
      mirroredPermaban: ["path:c:\\mirrored-ban.exe"],
    });

    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.BROWX_DESKTOP_APPS_TEAMS).toBeUndefined();
    expect(env.BROWX_SOCKET).toBe(DAEMON_PIPE);
    expect(env.BROWX_OPERATOR_SOCKET).toBe(OPERATOR_PIPE);
    expect(env.BROWX_OPERATOR_TOKEN).toBe("a".repeat(64));

    // Inherited R7 high-reach allow (chrome) and migrated high-reach allow remain in
    // BROWX_DESKTOP_APPS but are EXCLUDED from BROWX_DESKTOP_APPS_SOURCE so they still prompt.
    expect(env.BROWX_DESKTOP_APPS).toBe(
      "aumid:Example.Notes_123!App,path:c:\\migrated-terminal.exe,path:c:\\program files\\chrome\\chrome.exe",
    );
    expect(env.BROWX_DESKTOP_APPS_SOURCE).toBe("aumid:Example.Notes_123!App");
    expect(env.BROWX_DESKTOP_PERMABAN).toBe("path:c:\\mirrored-ban.exe,path:c:\\blocked.exe");
  });

  it("drops all file allows on fail-closed while preserving permabans, readonly, and stricter ceilings", () => {
    const env = buildWindowsDaemonHandoffEnv({
      inheritedEnv: {
        SYSTEMROOT: "C:\\Windows",
        NODE_OPTIONS: "--require evil.js",
        BROWX_CONFIG_READONLY: "1",
        BROWX_DESKTOP_APPS: "path:c:\\inherited-allow.exe",
        BROWX_DESKTOP_APPS_SOURCE: "path:c:\\inherited-allow.exe",
        BROWX_DESKTOP_PERMABAN: "path:c:\\env-ban.exe",
      },
      daemonPipe: DAEMON_PIPE,
      sealedFileValid: false,
      fileDesktopAllows: [{ id: "aumid:Example.Notes_123!App", eligibleForSource: true }],
      fileDesktopPermaban: ["path:c:\\file-ban.exe"],
      mirroredPermaban: ["path:c:\\mirrored-ban.exe"],
      stricterInheritedVars: {
        BROWX_CAPABILITIES: "read",
        BROWX_OPERATOR_TOKEN: "must-never-pass-through",
      },
    });

    expect(env.BROWX_DESKTOP_APPS).toBeUndefined();
    expect(env.BROWX_DESKTOP_APPS_SOURCE).toBeUndefined();
    expect(env.BROWX_OPERATOR_TOKEN).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.BROWX_CONFIG_READONLY).toBe("1");
    expect(env.BROWX_CAPABILITIES).toBe("read");
    expect(env.BROWX_DESKTOP_PERMABAN).toBe(
      "path:c:\\file-ban.exe,path:c:\\mirrored-ban.exe,path:c:\\env-ban.exe",
    );
  });

  it("redacts environment logs to key names only with zero values", () => {
    const keys = redactEnvKeysForLog({
      BROWX_OPERATOR_TOKEN: "super-secret-value",
      BROWX_SOCKET: DAEMON_PIPE,
      EMPTY: undefined,
    });
    expect(keys).toEqual(["BROWX_OPERATOR_TOKEN", "BROWX_SOCKET"]);
    expect(JSON.stringify(keys)).not.toContain("super-secret-value");
  });
});
