import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildWindowsDaemonHandoffEnv,
  buildWindowsDaemonSpawnSpec,
  isInheritedWindowsValueEqualOrStricterThanDefault,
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

interface GoldenHandoffCase {
  readonly name: string;
  readonly keychain: { readonly lastGoodPermaban?: readonly string[] };
  readonly inheritedEnv: Record<string, string>;
  readonly expectedOutcome: string;
  readonly expectedSeal?: string;
  readonly expectedEnv: Record<string, string>;
}

function loadHandoffGoldenCases(): GoldenHandoffCase[] {
  const fixturePath = resolve(
    process.cwd(),
    "test",
    "fixtures",
    "app-settings",
    "settings-v2-handoff.json",
  );
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    handoffCases: GoldenHandoffCase[];
  };
  return fixture.handoffCases;
}

describe("windows-env-handoff scrubbing, fail-closed widening parity, and R7", () => {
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
  });

  it("preserves inherited BROWX_CAPABILITIES when sealed file is valid without capabilities override (macOS parity)", () => {
    const env = buildWindowsDaemonHandoffEnv({
      inheritedEnv: {
        SYSTEMROOT: "C:\\Windows",
        BROWX_CAPABILITIES: "read,navigation",
        BROWX_ALLOWED_ORIGINS: "https://strict.example.com",
      },
      daemonPipe: DAEMON_PIPE,
      sealedFileValid: true,
    });
    expect(env.BROWX_CAPABILITIES).toBe("read,navigation");
    expect(env.BROWX_ALLOWED_ORIGINS).toBe("https://strict.example.com");

    // When the sealed file specifies capabilities, file wins over inherited.
    const overridden = buildWindowsDaemonHandoffEnv({
      inheritedEnv: {
        BROWX_CAPABILITIES: "read,navigation",
      },
      daemonPipe: DAEMON_PIPE,
      sealedFileValid: true,
      fileCapabilities: ["read", "navigation", "action", "human"],
    });
    expect(overridden.BROWX_CAPABILITIES).toBe("read,navigation,action,human");

    // On fail-closed, BROWX_CAPABILITIES resets to default capabilities.
    const failed = buildWindowsDaemonHandoffEnv({
      inheritedEnv: {
        BROWX_CAPABILITIES: "read,navigation,eval",
      },
      daemonPipe: DAEMON_PIPE,
      sealedFileValid: false,
    });
    expect(failed.BROWX_CAPABILITIES).toBe("read,navigation,action,human");
  });

  it("matches all shared macOS whole-file fail-closed golden cases from settings-v2-handoff.json", () => {
    const cases = loadHandoffGoldenCases().filter((c) =>
      c.expectedOutcome.startsWith("failClosed:"),
    );
    expect(cases.length).toBeGreaterThanOrEqual(4);

    for (const golden of cases) {
      const env = buildWindowsDaemonHandoffEnv({
        inheritedEnv: golden.inheritedEnv,
        daemonPipe: DAEMON_PIPE,
        sealedFileValid: false,
        mirroredPermaban: golden.keychain.lastGoodPermaban ?? [],
      });
      const { BROWX_SOCKET: socketVal, ...rest } = env;
      expect(socketVal).toBe(DAEMON_PIPE);
      expect(rest, golden.name).toEqual(golden.expectedEnv);
    }
  });

  it("matches verified v2 handoff cases including empty-list clears and inherited pass-through", () => {
    const env = buildWindowsDaemonHandoffEnv({
      inheritedEnv: {
        PATH: "C:\\Windows\\System32",
        BROWX_ALLOWED_ORIGINS: "https://old.example.com",
        BROWX_ENGINE: "firefox",
        BROWX_CAPABILITIES: "read",
      },
      daemonPipe: DAEMON_PIPE,
      sealedFileValid: true,
      fileSettingsEnv: {
        BROWX_ALLOWED_ORIGINS: "",
        BROWX_HEADLESS: "1",
      },
    });
    expect(env.BROWX_ALLOWED_ORIGINS).toBeUndefined();
    expect(env.BROWX_HEADLESS).toBe("1");
    expect(env.BROWX_ENGINE).toBe("firefox");
    expect(env.BROWX_CAPABILITIES).toBe("read");
  });

  it("enforces equal-or-stricter checks on widening vars and clears wider or unparseable values", () => {
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_ALLOWED_ORIGINS", "https://a.test/"),
    ).toBe(true);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_ALLOWED_ORIGINS", "  ,  "),
    ).toBe(false);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault(
        "BROWX_CONFIRM_REQUIRED",
        "navigate_off_allowlist,byob_action,file_download",
      ),
    ).toBe(true);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_CONFIRM_REQUIRED", "byob_action"),
    ).toBe(false);
    expect(isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_CHROMIUM_SANDBOX", "on")).toBe(
      true,
    );
    expect(isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_CHROMIUM_SANDBOX", "off")).toBe(
      false,
    );
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DESKTOP_HUMAN_IDLE_MS", "3000"),
    ).toBe(true);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DESKTOP_HUMAN_IDLE_MS", "500"),
    ).toBe(false);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DESKTOP_MAX_INPUTS", "500"),
    ).toBe(true);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DESKTOP_MAX_INPUTS", "9999"),
    ).toBe(false);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DESKTOP_MAX_INPUTS", "bogus"),
    ).toBe(false);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DISABLE_WEB_SECURITY", "1"),
    ).toBe(false);
    expect(
      isInheritedWindowsValueEqualOrStricterThanDefault("BROWX_DISABLE_WEB_SECURITY", "0"),
    ).toBe(true);
  });

  it("keeps inherited R7 high-reach allows out of BROWX_DESKTOP_APPS_SOURCE and replaces operator secrets", () => {
    const spec = buildWindowsDaemonSpawnSpec({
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

    expect(spec.args).toEqual(["serve", "--socket", DAEMON_PIPE]);
    const env = spec.env;
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.BROWX_DESKTOP_APPS_TEAMS).toBeUndefined();
    expect(env.BROWX_SOCKET).toBe(DAEMON_PIPE);
    expect(env.BROWX_OPERATOR_SOCKET).toBe(OPERATOR_PIPE);
    expect(env.BROWX_OPERATOR_TOKEN).toBe("a".repeat(64));

    expect(env.BROWX_DESKTOP_APPS).toBe(
      "aumid:Example.Notes_123!App,path:c:\\migrated-terminal.exe,path:c:\\program files\\chrome\\chrome.exe",
    );
    expect(env.BROWX_DESKTOP_APPS_SOURCE).toBe("aumid:Example.Notes_123!App");
    expect(env.BROWX_DESKTOP_PERMABAN).toBe("path:c:\\mirrored-ban.exe,path:c:\\blocked.exe");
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
