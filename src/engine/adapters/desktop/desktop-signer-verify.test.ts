// Tests for RFC 0025 Slice P7 signer teamId binding, BROWX_DESKTOP_APPS_TEAMS,
// live desktop-lists alwaysAllowTeams, and fail-closed R4 signer re-verification.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { desktopAppsFrom, desktopAppsSourceFrom, desktopAppsTeamsFrom } from "./desktop-config.js";
import { highReachCategory, highReachCategoryFromMacosAppCategory } from "./desktop-high-reach.js";
import { parseIdentity } from "./desktop-identity.js";
import { launchDesktopSession, type DesktopOpenConfirm } from "./desktop-launch.js";
import { validateDesktopListsUpdate, wireOperatorDesktopLists } from "./desktop-live-lists.js";
import { DesktopPolicyRuntime } from "./desktop-prompt-cooldown.js";
import { DesktopHelperClient } from "./desktop-client.js";
import { defaultDesktop, fakeHelper } from "./__fixtures__/fake-helper.js";
import type { DesktopApp, DesktopDriver } from "../../desktop-types.js";
import {
  MAX_FALLBACK_SCAN_BUNDLES,
  MAX_INFO_PLIST_BYTES,
  OVERALL_VERIFY_BUDGET_MS,
  bufferContainsBundleId,
  buildMacosSignerRequirement,
  createMacosSignerVerifyOperation,
  enclosingAppBundlePath,
  parseCodesignDisplay,
  readBoundedInfoPlist,
  verifyMacosBundleSigner,
  verifyMacosDesktopAppSigner,
  type MacosDesktopSignerVerifier,
  type MacosSignerCommandRunner,
} from "./desktop-signer-verify.js";
import { launchDesktopApp, type DesktopConfirm } from "../../../session/desktop-ops.js";
import {
  checkDesktopListsFrame,
  isValidDesktopSignerTeamId,
  type OperatorDesktopListsFrame,
  type OperatorDesktopListsHandler,
  type OperatorDesktopOpenNotice,
} from "../../../helper/operator-desktop-frames.js";
import type { OperatorChannel } from "../../../helper/operator-channel.js";

function createFakeDesktopDriver(opts: { apps: DesktopApp[] }): DesktopDriver {
  const base = defaultDesktop();
  const desktop = {
    ...base,
    hello: {
      ...base.hello,
      platform: "macos" as const,
      permissions: { accessibility: true, screenRecording: true },
    },
    apps: opts.apps,
    windows: opts.apps.map((app, idx) => ({
      windowId: `w-${idx + 1}`,
      pid: app.pid,
      title: app.name,
      frame: { x: 0, y: 0, width: 800, height: 600 },
      onScreen: true,
      focused: app.frontmost,
      minimized: false,
    })),
    frontmost: {
      pid: opts.apps[0]?.pid ?? 1,
      ...(opts.apps[0] ? { identity: opts.apps[0].identity } : {}),
      focusedWindowId: "w-1",
    },
  };
  return new DesktopHelperClient(fakeHelper(desktop).transport);
}

const NOTES = "com.apple.Notes";
const ACME = "com.example.Acme";

describe("signer teamId validation & codesign requirement builder (RFC 0025 P7)", () => {
  it("accepts 'apple' and exact 10-char uppercase Apple Team IDs only", () => {
    expect(isValidDesktopSignerTeamId("apple")).toBe(true);
    expect(isValidDesktopSignerTeamId("ABCDE12345")).toBe(true);
    expect(isValidDesktopSignerTeamId("FPXHC732KA")).toBe(true);

    for (const bad of [
      "",
      "APPLE",
      "apple ",
      "abcde12345",
      "ABCDE1234",
      "ABCDE123456",
      "ABCDE_1234",
      "ABCDE-1234",
      12345,
      null,
      undefined,
    ]) {
      expect(isValidDesktopSignerTeamId(bad), String(bad)).toBe(false);
    }
  });

  it("builds strict codesign -R= requirements for Apple and Developer ID / MAS signers", () => {
    expect(buildMacosSignerRequirement("com.apple.Notes", "apple")).toBe(
      'anchor apple and identifier "com.apple.Notes"',
    );
    const devReq = buildMacosSignerRequirement("com.example.Acme", "ABCDE12345");
    expect(devReq).toContain('anchor apple generic and identifier "com.example.Acme"');
    expect(devReq).toContain('certificate leaf[subject.OU] = "ABCDE12345"');
    expect(devReq).toContain("1.2.840.113635.100.6.1.13");

    // Rejects injection attempts or invalid team IDs.
    expect(buildMacosSignerRequirement('com.evil" or anchor apple', "apple")).toBeNull();
    expect(buildMacosSignerRequirement("com.example.Acme", "bad-team")).toBeNull();
  });

  it("extracts enclosing .app bundle path from bundle or executable paths", () => {
    expect(enclosingAppBundlePath("/System/Applications/Notes.app")).toBe(
      "/System/Applications/Notes.app",
    );
    expect(enclosingAppBundlePath("/Applications/Acme.app/Contents/MacOS/Acme")).toBe(
      "/Applications/Acme.app",
    );
    expect(enclosingAppBundlePath("/usr/bin/python3")).toBeNull();
    expect(enclosingAppBundlePath("relative/App.app")).toBeNull();
  });
});

describe("BROWX_DESKTOP_APPS_TEAMS parser", () => {
  const apps = desktopAppsFrom({ BROWX_DESKTOP_APPS: `${NOTES},${ACME}` }, "macos");
  const fileAllows = desktopAppsSourceFrom(
    { BROWX_DESKTOP_APPS_SOURCE: `${NOTES},${ACME}` },
    "macos",
    apps,
  );

  it("parses valid apple and 10-char Team ID bindings", () => {
    const map = desktopAppsTeamsFrom(
      { BROWX_DESKTOP_APPS_TEAMS: `${NOTES}=apple, ${ACME}=ABCDE12345` },
      "macos",
      fileAllows,
    );
    expect(map.get("macos:bundle:com.apple.notes")).toBe("apple");
    expect(map.get("macos:bundle:com.example.acme")).toBe("ABCDE12345");
  });

  it("rejects malformed pairs, bad team IDs, orphan IDs, and duplicates fail-closed", () => {
    for (const bad of [
      "com.apple.Notes",
      "=apple",
      `${NOTES}=bad-team`,
      `${NOTES}=abcde12345`,
      "com.example.NotInSource=ABCDE12345",
      `${NOTES}=apple,COM.APPLE.NOTES=apple`,
      "not-a-bundle=apple",
    ]) {
      expect(() =>
        desktopAppsTeamsFrom({ BROWX_DESKTOP_APPS_TEAMS: bad }, "macos", fileAllows),
      ).toThrow(/^desktop-setting-invalid: BROWX_DESKTOP_APPS_TEAMS/);
    }
  });
});

describe("desktop-lists alwaysAllowTeams wire and domain validation", () => {
  it("accepts valid alwaysAllowTeams and rejects forged, orphan, or banned entries", () => {
    const valid: OperatorDesktopListsFrame = {
      alwaysAllow: [NOTES, ACME],
      permaban: [],
      alwaysAllowTeams: { [NOTES]: "apple", [ACME]: "ABCDE12345" },
    };
    expect(checkDesktopListsFrame({ v: 1, type: "desktop-lists", ...valid }).ok).toBe(true);
    const domain = validateDesktopListsUpdate("macos", valid);
    expect(domain.ok).toBe(true);
    if (domain.ok) {
      expect(domain.alwaysAllowTeams?.get("macos:bundle:com.apple.notes")).toBe("apple");
      expect(domain.alwaysAllowTeams?.get("macos:bundle:com.example.acme")).toBe("ABCDE12345");
    }

    // Malformed team ID rejected at wire layer.
    expect(
      checkDesktopListsFrame({
        v: 1,
        type: "desktop-lists",
        alwaysAllow: [ACME],
        permaban: [],
        alwaysAllowTeams: { [ACME]: "unsigned" },
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });

    // Orphan app not in alwaysAllow rejected at domain layer.
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: [NOTES],
        permaban: [],
        alwaysAllowTeams: { [ACME]: "ABCDE12345" },
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });

    // Built-in permaban rejected at domain layer.
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: [NOTES],
        permaban: [],
        alwaysAllowTeams: { "com.apple.systempreferences": "apple" },
      }),
    ).toEqual({ ok: false, code: "built-in-ban" });
  });
});

describe("high-reach extensions & structural LSApplicationCategoryType rule (RFC 0025 P7 review)", () => {
  it("classifies newly added terminals, IDEs, browsers, password managers, and remote access as high-reach", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["com.mitchellh.ghostty", "terminal"],
      ["co.zeit.hyper", "terminal"],
      ["org.tabby", "terminal"],
      ["dev.warp.Warp-Preview", "terminal"],
      ["com.microsoft.VSCode", "script-editor"],
      ["com.microsoft.VSCodeInsiders", "script-editor"],
      ["com.todesktop.230313mzl4w4u92", "script-editor"],
      ["dev.zed.Zed", "script-editor"],
      ["dev.zed.Zed-Preview", "script-editor"],
      ["com.apple.dt.Xcode", "script-editor"],
      ["com.vivaldi.Vivaldi", "browser"],
      ["com.operasoftware.Opera", "browser"],
      ["com.google.Chrome.canary", "browser"],
      ["org.mozilla.firefoxdeveloperedition", "browser"],
      ["com.agilebits.onepassword7", "password-manager"],
      ["org.keepassxc.keepassxc", "password-manager"],
      ["me.proton.pass.electron", "password-manager"],
      ["com.dashlane.dashlanephonefinal", "password-manager"],
      ["com.dashlane.Dashlane", "password-manager"],
      ["com.philandro.anydesk", "remote-access"],
      ["com.carriez.RustDesk", "remote-access"],
      ["tv.parsec.www", "remote-access"],
      ["com.google.Chrome.beta", "browser"],
      ["com.google.Chrome.dev", "browser"],
      ["com.microsoft.edgemac.Beta", "browser"],
      ["com.microsoft.edgemac.Dev", "browser"],
      ["com.microsoft.edgemac.Canary", "browser"],
      ["com.brave.Browser.beta", "browser"],
      ["com.brave.Browser.nightly", "browser"],
      ["org.mozilla.nightly", "browser"],
      ["org.torproject.torbrowser", "browser"],
      ["com.kagi.kagimacOS", "browser"],
      ["com.duckduckgo.macos.browser", "browser"],
    ];
    for (const [bundleId, expected] of cases) {
      expect(highReachCategory(parseIdentity("macos", bundleId)), bundleId).toBe(expected);
    }
  });

  it("treats public.app-category.developer-tools as structural high-reach and excludes utilities", () => {
    expect(highReachCategoryFromMacosAppCategory("public.app-category.developer-tools")).toBe(
      "script-editor",
    );
    expect(highReachCategoryFromMacosAppCategory("PUBLIC.APP-CATEGORY.DEVELOPER-TOOLS")).toBe(
      "script-editor",
    );
    expect(highReachCategoryFromMacosAppCategory("public.app-category.utilities")).toBeUndefined();
    expect(
      highReachCategoryFromMacosAppCategory("public.app-category.productivity"),
    ).toBeUndefined();
    expect(highReachCategoryFromMacosAppCategory(null)).toBeUndefined();
  });
});

describe("verifyMacosDesktopAppSigner (fake runner & real macOS)", () => {
  const emptyListDir = async () => [] as string[];
  const fakeAcmePlist = async () => Buffer.from(ACME);
  const acmeDisplay =
    "Executable=/Applications/Acme.app/Contents/MacOS/Acme\nIdentifier=com.example.Acme\nCodeDirectory v=20500 flags=0x10000(runtime)\nTeamIdentifier=ABCDE12345\n";

  it("passes matching Apple and Developer ID bundles, pins TeamIdentifier, and preserves plist case", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const run: MacosSignerCommandRunner = async (file, args) => {
      calls.push({ file, args });
      if (file === "/usr/bin/mdfind") {
        expect(args[0]).toBe("-0");
        return { status: 0, stdout: "/Applications/Acme.app\0", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        if (args[1] === "CFBundleIdentifier") {
          return { status: 0, stdout: "com.example.Acme\n", stderr: "" };
        }
        return { status: 0, stdout: "public.app-category.productivity\n", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        if (args[0] === "-d") return { status: 0, stdout: "", stderr: acmeDisplay };
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };

    const res = await verifyMacosDesktopAppSigner(
      { bundleId: "com.example.acme", expectedTeamId: "ABCDE12345" },
      { run, listDir: emptyListDir, readFileBytes: fakeAcmePlist },
    );
    expect(res).toEqual({ ok: true });
    const cs = calls.find((c) => c.file === "/usr/bin/codesign" && c.args.includes("--verify"));
    expect(cs?.args).toContain("--strict");
    expect(cs?.args[2]).toContain('identifier "com.example.Acme"');
    expect(cs?.args[2]).toContain('certificate leaf[subject.OU] = "ABCDE12345"');
    expect(calls.some((c) => c.file === "/bin/ps")).toBe(false);
  });

  it("handles a 300-app root cleanly when only 2 bundles match prefilter, and supports UTF-16BE/LE binary plists", async () => {
    const apps300 = Array.from({ length: 300 }, (_, i) => `App${i}.app`);
    apps300[10] = "AcmeOne.app";
    apps300[250] = "AcmeTwo.app";
    const acmeUtf16Le = Buffer.from(ACME, "utf16le");
    const acmeUtf16Be = Buffer.from(acmeUtf16Le);
    acmeUtf16Be.swap16();
    expect(bufferContainsBundleId(acmeUtf16Be, ACME.toLowerCase())).toBe(true);
    expect(bufferContainsBundleId(acmeUtf16Le, ACME.toLowerCase())).toBe(true);
    expect(bufferContainsBundleId(Buffer.from("com.other.unrelated"), ACME.toLowerCase())).toBe(
      false,
    );

    let plutilIdCalls = 0;
    const run: MacosSignerCommandRunner = async (file, args) => {
      if (file === "/usr/bin/mdfind") return { status: 0, stdout: "", stderr: "" };
      if (file === "/usr/bin/plutil") {
        if (args[1] === "CFBundleIdentifier") {
          plutilIdCalls += 1;
          return { status: 0, stdout: `${ACME}\n`, stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        if (args[0] === "-d") return { status: 0, stdout: "", stderr: acmeDisplay };
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const res = await verifyMacosDesktopAppSigner(
      { bundleId: ACME, expectedTeamId: "ABCDE12345" },
      {
        run,
        listDir: async (dir) => (dir === "/Applications" ? apps300 : []),
        readFileBytes: async (p) => {
          if (p.includes("AcmeOne.app")) return acmeUtf16Le;
          if (p.includes("AcmeTwo.app")) return acmeUtf16Be;
          return Buffer.from("bplist00unrelated");
        },
        resolveRealPath: async (p) => p,
      },
    );
    expect(res).toEqual({ ok: true });
    expect(plutilIdCalls).toBe(4);
  });

  it("rejects repeated single-valued keys and control chars in parseCodesignDisplay and newline paths in mdfind -0", async () => {
    expect(parseCodesignDisplay(acmeDisplay)).toEqual({
      valid: true,
      executable: "/Applications/Acme.app/Contents/MacOS/Acme",
      identifier: "com.example.Acme",
      teamIdentifier: "ABCDE12345",
      isAdHoc: false,
    });
    expect(
      parseCodesignDisplay(
        "Executable=/tmp/Evil\nExecutable=/Applications/Legit.app/Contents/MacOS/Legit\nIdentifier=com.example.Acme\nTeamIdentifier=ABCDE12345\n",
      ).valid,
    ).toBe(false);
    expect(
      parseCodesignDisplay(
        "Executable=/tmp/Evil.app/Contents/MacOS/Evil\nTeamIdentifier=ABCDE12345\nIdentifier=com.example.Acme\nTeamIdentifier=not set\n",
      ).valid,
    ).toBe(false);
    expect(
      parseCodesignDisplay(
        "Executable=/Applications/Acme.app/Contents/MacOS/Acme\r\nIdentifier=com.example.Acme\n",
      ).valid,
    ).toBe(false);
    expect(
      parseCodesignDisplay(
        "Executable=/Applications/Acme.app/Contents/MacOS/Acme\nCodeDirectory flags=0x0\nCodeDirectory flags=0x10000\n",
      ).valid,
    ).toBe(false);
    expect(
      parseCodesignDisplay(
        "Executable=/Applications/Acme.app/Contents/MacOS/Acme\nIdentifier=com.example.Acme\nAuthority=Developer ID\nAuthority=Apple Root CA\nTeamIdentifier=ABCDE12345\n",
      ).valid,
    ).toBe(true);
    // Reject any non-empty line lacking `=` (e.g. embedded newline after Executable=).
    expect(
      parseCodesignDisplay(
        "Executable=/Applications/Legit.app\n/Contents/MacOS/evil\nIdentifier=com.example.Acme\nTeamIdentifier=ABCDE12345\n",
      ).valid,
    ).toBe(false);

    const nlRes = await verifyMacosDesktopAppSigner(
      { bundleId: ACME, expectedTeamId: "ABCDE12345" },
      {
        run: async (file) =>
          file === "/usr/bin/mdfind"
            ? { status: 0, stdout: "/Applications/Evil\nFake.app\0", stderr: "" }
            : { status: 0, stdout: "", stderr: "" },
        listDir: emptyListDir,
      },
    );
    expect(nlRes).toEqual({ ok: false, reason: "signer-mismatch" });
  });

  it("catches PID reuse via lstart change, enforces shared 8s deadline across two calls, and times out slow fs calls", async () => {
    let psCount = 0;
    const reuseRun: MacosSignerCommandRunner = async (file, args) => {
      if (file === "/bin/ps") {
        expect(args).toEqual(["-p", "4242", "-o", "lstart="]);
        psCount += 1;
        return {
          status: 0,
          stdout: psCount === 1 ? "Wed Dec  9 04:00:01 2026\n" : "Wed Dec  9 04:00:02 2026\n",
          stderr: "",
        };
      }
      if (file === "/usr/bin/codesign") {
        if (args[0] === "-d") return { status: 0, stdout: "", stderr: acmeDisplay };
        return { status: 0, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return args[1] === "CFBundleIdentifier"
          ? { status: 0, stdout: `${ACME}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", pid: 4242 },
        { run: reuseRun, readFileBytes: fakeAcmePlist },
      ),
    ).toEqual({ ok: false, reason: "pid-reused" });

    let clock = 10_000;
    const sharedDeadline = clock + OVERALL_VERIFY_BUDGET_MS;
    const budgetedRun: MacosSignerCommandRunner = async (file, args) => {
      clock += 5_000;
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\0", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return args[1] === "CFBundleIdentifier"
          ? { status: 0, stdout: `${ACME}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        if (args[0] === "-d") return { status: 0, stdout: "", stderr: acmeDisplay };
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "Wed Dec  9 04:00:01 2026\n", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", deadlineMs: sharedDeadline },
        { run: budgetedRun, listDir: emptyListDir, readFileBytes: fakeAcmePlist, now: () => clock },
      ),
    ).toEqual({ ok: false, reason: "verify-timeout" });
    const neverCalled = vi.fn<MacosSignerCommandRunner>();
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", pid: 4242, deadlineMs: sharedDeadline },
        { run: neverCalled, now: () => clock },
      ),
    ).toEqual({ ok: false, reason: "verify-timeout" });
    expect(neverCalled).not.toHaveBeenCalled();

    const fsTimeoutRes = await verifyMacosDesktopAppSigner(
      { bundleId: ACME, expectedTeamId: "ABCDE12345" },
      {
        budgetMs: 40,
        run: async (file) =>
          file === "/usr/bin/mdfind"
            ? { status: 0, stdout: "", stderr: "" }
            : { status: 0, stdout: "", stderr: "" },
        listDir: () => new Promise<string[]>(() => undefined),
      },
    );
    expect(fsTimeoutRes).toEqual({ ok: false, reason: "verify-timeout" });
  });

  it("fails closed on swapped team, unsigned/ad-hoc, high-reach developer-tools category, merged rogue copy, timeout budget, and scan cap", async () => {
    // 1. Swapped team fails closed.
    const failRun: MacosSignerCommandRunner = async (file, args) => {
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\0", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return args[1] === "CFBundleIdentifier"
          ? { status: 0, stdout: "com.example.Acme\n", stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        return { status: 3, stdout: "", stderr: "test-requirement: code failed to satisfy" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345" },
        { run: failRun, listDir: emptyListDir, readFileBytes: fakeAcmePlist },
      ),
    ).toEqual({ ok: false, reason: "signer-mismatch" });

    // 2. Structural LSApplicationCategoryType = public.app-category.developer-tools fails closed on R4.
    const devToolsRun: MacosSignerCommandRunner = async (file, args) => {
      if (file === "/usr/bin/plutil") {
        return args[1] === "CFBundleIdentifier"
          ? { status: 0, stdout: `${ACME}\n`, stderr: "" }
          : { status: 0, stdout: "public.app-category.developer-tools\n", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: acmeDisplay };
    };
    expect(
      await verifyMacosBundleSigner("/Applications/Acme.app", ACME, "ABCDE12345", devToolsRun, {
        readFileBytes: fakeAcmePlist,
      }),
    ).toEqual({ ok: false, reason: "high-reach-category" });

    // 3. Overall latency budget expires -> fail closed with verify-timeout.
    let clock = 1_000;
    const slowRun: MacosSignerCommandRunner = async (file, args, opts) => {
      expect(opts?.timeoutMs).toBeLessThanOrEqual(5_000);
      clock += OVERALL_VERIFY_BUDGET_MS + 1;
      if (file === "/usr/bin/plutil" && args[1] === "CFBundleIdentifier") {
        return { status: 0, stdout: `${ACME}\n`, stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosBundleSigner("/Applications/Acme.app", ACME, "ABCDE12345", slowRun, {
        now: () => clock,
        readFileBytes: fakeAcmePlist,
      }),
    ).toEqual({ ok: false, reason: "verify-timeout" });

    // 4. Merged scan catches an unindexed rogue copy in ~/Applications EVEN WHEN mdfind returned a valid /Applications copy!
    const mergedRun: MacosSignerCommandRunner = async (file, args) => {
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\0", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return args[1] === "CFBundleIdentifier"
          ? { status: 0, stdout: `${ACME}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        const target = args[args.length - 1];
        if (target === "/Applications/Acme.app") {
          return { status: 0, stdout: "", stderr: acmeDisplay };
        }
        return { status: 1, stdout: "", stderr: "code object is not signed at all" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345" },
        {
          run: mergedRun,
          home: "/Users/testuser",
          listDir: async (dir) => (dir === "/Users/testuser/Applications" ? ["RogueAcme.app"] : []),
          readFileBytes: async () => Buffer.from(ACME),
          resolveRealPath: async (p) => p,
        },
      ),
    ).toEqual({ ok: false, reason: "signer-mismatch" });

    // 5. Fallback directory scan cap (128 prefilter-matching plutil spawns) fails closed with scan-cap-exceeded.
    const manyMatchingApps = Array.from(
      { length: MAX_FALLBACK_SCAN_BUNDLES + 1 },
      (_, i) => `Matching${i}.app`,
    );
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345" },
        {
          run: async (file) =>
            file === "/usr/bin/mdfind"
              ? { status: 0, stdout: "", stderr: "" }
              : { status: 1, stdout: "", stderr: "" },
          listDir: async (dir) => (dir === "/Applications" ? manyMatchingApps : []),
          readFileBytes: async () => Buffer.from(ACME),
          resolveRealPath: async (p) => p,
        },
      ),
    ).toEqual({ ok: false, reason: "scan-cap-exceeded" });

    // 6. Kernel-backed PID verification uses codesign directly on PID (NEVER ps -o comm=) and rejects ad-hoc/mismatch!
    const pidCalls: Array<{ file: string; args: readonly string[] }> = [];
    const pidRun: MacosSignerCommandRunner = async (file, args, opts) => {
      pidCalls.push({ file, args });
      if (file === "/bin/ps") {
        expect(args).toEqual(["-p", "4242", "-o", "lstart="]);
        return { status: 0, stdout: "Wed Dec  9 04:00:01 2026\n", stderr: "" };
      }
      if (file === "/usr/bin/codesign" && args[0] === "-d") {
        expect(opts?.cwd).toBe("/");
        expect(args[args.length - 1]).toBe("4242");
        return {
          status: 0,
          stdout: "",
          stderr:
            "Executable=/tmp/Rogue.app/Contents/MacOS/Rogue\nIdentifier=com.example.Acme\nCodeDirectory flags=0x20002(adhoc)\nTeamIdentifier=not set\n",
        };
      }
      return { status: 3, stdout: "", stderr: "mismatch" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", pid: 4242 },
        { run: pidRun, readFileBytes: fakeAcmePlist },
      ),
    ).toEqual({ ok: false, reason: "signer-mismatch" });
    expect(pidCalls.some((c) => c.args.includes("comm="))).toBe(false);
  });

  it("refuses FIFO, symlink to /dev/zero, and oversized >256 KiB Info.plist without blocking or spawning plutil", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browxai-plist-guard-"));
    try {
      const makeApp = (name: string) => {
        const contents = join(dir, name, "Contents");
        mkdirSync(contents, { recursive: true });
        return { app: join(dir, name), plist: join(contents, "Info.plist") };
      };
      const fifoApp = makeApp("Fifo.app");
      execFileSync("mkfifo", [fifoApp.plist]);
      const symZeroApp = makeApp("SymZero.app");
      symlinkSync("/dev/zero", symZeroApp.plist);
      const bigApp = makeApp("Big.app");
      writeFileSync(bigApp.plist, Buffer.alloc(MAX_INFO_PLIST_BYTES + 1, 0x41));

      const t0 = Date.now();
      await expect(readBoundedInfoPlist(fifoApp.plist)).rejects.toThrow();
      await expect(readBoundedInfoPlist(symZeroApp.plist)).rejects.toThrow();
      await expect(readBoundedInfoPlist(bigApp.plist)).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(2_000);

      const neverPlutil = vi.fn<MacosSignerCommandRunner>(async () => ({
        status: 0,
        stdout: "",
        stderr: "",
      }));
      expect(await verifyMacosBundleSigner(fifoApp.app, ACME, "ABCDE12345", neverPlutil)).toEqual({
        ok: false,
        reason: "plist-mismatch",
      });
      expect(
        await verifyMacosBundleSigner(symZeroApp.app, ACME, "ABCDE12345", neverPlutil),
      ).toEqual({ ok: false, reason: "plist-mismatch" });
      expect(await verifyMacosBundleSigner(bigApp.app, ACME, "ABCDE12345", neverPlutil)).toEqual({
        ok: false,
        reason: "plist-mismatch",
      });
      expect(neverPlutil).not.toHaveBeenCalled();

      // Directory scan also skips FIFO/symlink/oversized apps without ever spawning plutil.
      const scanRun = vi.fn<MacosSignerCommandRunner>(async (file) =>
        file === "/usr/bin/mdfind"
          ? { status: 0, stdout: "", stderr: "" }
          : { status: 1, stdout: "", stderr: "" },
      );
      expect(
        await verifyMacosDesktopAppSigner(
          { bundleId: ACME, expectedTeamId: "ABCDE12345" },
          {
            run: scanRun,
            home: dir,
            listDir: async (d) =>
              d === join(dir, "Applications") ? [] : d === "/Applications" ? [] : [],
          },
        ),
      ).toEqual({ ok: false, reason: "bundle-not-found" });
      // Put Fifo.app and SymZero.app inside <home>/Applications and verify plutil is never spawned.
      mkdirSync(join(dir, "Applications", "Fifo.app", "Contents"), { recursive: true });
      execFileSync("mkfifo", [join(dir, "Applications", "Fifo.app", "Contents", "Info.plist")]);
      mkdirSync(join(dir, "Applications", "SymZero.app", "Contents"), { recursive: true });
      symlinkSync("/dev/zero", join(dir, "Applications", "SymZero.app", "Contents", "Info.plist"));
      const scanCalls: string[] = [];
      expect(
        await verifyMacosDesktopAppSigner(
          { bundleId: ACME, expectedTeamId: "ABCDE12345" },
          {
            run: async (file) => {
              scanCalls.push(file);
              return file === "/usr/bin/mdfind"
                ? { status: 0, stdout: "", stderr: "" }
                : { status: 1, stdout: "", stderr: "" };
            },
            home: dir,
            listDir: async (d) =>
              d === join(dir, "Applications") ? ["Fifo.app", "SymZero.app"] : [],
          },
        ),
      ).toEqual({ ok: false, reason: "bundle-not-found" });
      expect(scanCalls).not.toContain("/usr/bin/plutil");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caches on-disk bundle verification per (realpath, mtimeMs) within one operation and re-verifies when mtime changes", async () => {
    let mtime = 1000;
    let bundleStrictVerifyCalls = 0;
    let pidStrictVerifyCalls = 0;
    const run: MacosSignerCommandRunner = async (file, args) => {
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\0", stderr: "" };
      }
      if (file === "/bin/ps") {
        return { status: 0, stdout: "Wed Dec  9 04:00:01 2026\n", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return args[1] === "CFBundleIdentifier"
          ? { status: 0, stdout: `${ACME}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        if (args[0] === "-d") return { status: 0, stdout: "", stderr: acmeDisplay };
        const target = args[args.length - 1];
        if (target === "4242") pidStrictVerifyCalls += 1;
        else bundleStrictVerifyCalls += 1;
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    const deps = {
      run,
      listDir: emptyListDir,
      readFileBytes: fakeAcmePlist,
      resolveRealPath: async (p: string) => p,
      statMtimeMs: async () => mtime,
    };
    const op = createMacosSignerVerifyOperation();
    // 1. Pre-launch disk verification populates intra-operation cache.
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", operation: op },
        deps,
      ),
    ).toEqual({ ok: true });
    expect(bundleStrictVerifyCalls).toBe(1);

    // 2. Post-launch PID verification runs live PID check, hits cache for unchanged on-disk bundle!
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", pid: 4242, operation: op },
        deps,
      ),
    ).toEqual({ ok: true });
    expect(pidStrictVerifyCalls).toBe(1);
    expect(bundleStrictVerifyCalls).toBe(1);

    // 3. When mtime changes, intra-operation cache misses and re-verifies on-disk bundle!
    mtime = 2000;
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", pid: 4242, operation: op },
        deps,
      ),
    ).toEqual({ ok: true });
    expect(pidStrictVerifyCalls).toBe(2);
    expect(bundleStrictVerifyCalls).toBe(2);
  });

  it.runIf(process.platform === "darwin")(
    "verifies real /System/Applications/Notes.app and defeats real argv[0] PID spoofing on macOS",
    async () => {
      expect(
        await verifyMacosBundleSigner("/System/Applications/Notes.app", NOTES, "apple"),
      ).toEqual({ ok: true });
      expect(
        await verifyMacosBundleSigner("/System/Applications/Notes.app", NOTES, "ABCDE12345"),
      ).toEqual({ ok: false, reason: "signer-mismatch" });

      // Spawn a real child process with forged argv[0] claiming to be Finder.app!
      // Kernel-backed codesign PID verification MUST reject it fail-closed.
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
        argv0: "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder",
        stdio: "ignore",
      });
      try {
        expect(child.pid).toBeGreaterThan(0);
        const res = await verifyMacosDesktopAppSigner({
          bundleId: "com.apple.finder",
          expectedTeamId: "apple",
          pid: child.pid!,
        });
        expect(res.ok).toBe(false);
      } finally {
        child.kill("SIGKILL");
      }
    },
  );
});

describe("R4 open & launch signer re-check end-to-end", () => {
  function fakeOperator() {
    let listsHandler: OperatorDesktopListsHandler | null = null;
    const notices: OperatorDesktopOpenNotice[] = [];
    const operator: OperatorChannel = {
      ask: vi.fn(),
      connected: () => true,
      desktopPromptV2: () => true,
      onDesktopLists: (h) => {
        listsHandler = h;
        return () => {
          if (listsHandler === h) listsHandler = null;
        };
      },
      sendDesktopOpenNotice: (n) => {
        notices.push(n);
      },
      close: () => undefined,
    };
    return {
      operator,
      notices,
      pushLists: (frame: OperatorDesktopListsFrame) => listsHandler?.(frame),
    };
  }

  it("opens silently on R4 when signer team matches and emits desktop-open-notice", async () => {
    const { operator, notices } = fakeOperator();
    const confirm = vi.fn();
    const verifySigner = vi.fn<MacosDesktopSignerVerifier>(async () => ({ ok: true }));
    const handle = await launchDesktopSession(
      "macos-app",
      { desktopApp: { id: ACME }, sessionId: "s-ok" },
      {
        hostPlatform: "darwin",
        env: {
          BROWX_DESKTOP_APPS: ACME,
          BROWX_DESKTOP_APPS_SOURCE: ACME,
          BROWX_DESKTOP_APPS_TEAMS: `${ACME}=ABCDE12345`,
        },
        operator,
        confirm,
        verifySigner,
        connect: async () =>
          createFakeDesktopDriver({
            apps: [{ identity: ACME, pid: 1001, name: "Acme", frontmost: true }],
          }),
      },
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(verifySigner).toHaveBeenCalledWith(
      expect.objectContaining({
        bundleId: ACME,
        expectedTeamId: "ABCDE12345",
        allowHighReach: false,
        deadlineMs: expect.any(Number),
      }),
    );
    expect(verifySigner).toHaveBeenCalledWith(
      expect.objectContaining({
        bundleId: ACME,
        expectedTeamId: "ABCDE12345",
        allowHighReach: false,
        pid: 1001,
        deadlineMs: verifySigner.mock.calls[0]?.[0].deadlineMs,
      }),
    );
    expect(notices).toEqual([{ app: ACME, via: "always-allow" }]);
    await handle.close();
  });

  it("blocks unbound macOS file-sourced allow from silent R4 (missing-team-binding) and preserves team bindings when a desktop-lists frame omits alwaysAllowTeams", async () => {
    const { operator, notices } = fakeOperator();
    const confirm = vi.fn<DesktopOpenConfirm>(async () => ({
      ok: false as const,
      asked: true,
      reason: "denied",
    }));
    const verifySigner = vi.fn<MacosDesktopSignerVerifier>(async () => ({ ok: true }));

    // Unbound file allow (no BROWX_DESKTOP_APPS_TEAMS) MUST NOT open silently!
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: ACME }, sessionId: "s-unbound" },
        {
          hostPlatform: "darwin",
          env: {
            BROWX_DESKTOP_APPS: ACME,
            BROWX_DESKTOP_APPS_SOURCE: ACME,
          },
          operator,
          confirm,
          verifySigner,
          connect: async () =>
            createFakeDesktopDriver({
              apps: [{ identity: ACME, pid: 1009, name: "Acme", frontmost: true }],
            }),
        },
      ),
    ).rejects.toThrow(/desktop-app-needs-person/);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[2]?.rememberable).toBeUndefined();
    expect(verifySigner).not.toHaveBeenCalled();
    expect(notices).toEqual([]);

    // Frame omitting alwaysAllowTeams preserves existing team bindings for retained entries.
    const runtime = new DesktopPolicyRuntime();
    const wired = fakeOperator();
    wireOperatorDesktopLists(wired.operator, runtime, "darwin");
    expect(
      wired.pushLists({
        alwaysAllow: [NOTES, ACME],
        permaban: [],
        alwaysAllowTeams: { [NOTES]: "apple", [ACME]: "ABCDE12345" },
      }),
    ).toEqual({ ok: true });
    expect(
      wired.pushLists({
        alwaysAllow: [NOTES],
        permaban: [],
      }),
    ).toEqual({ ok: true });
    expect(runtime.fileAllowTeamsFor("macos").get("macos:bundle:com.apple.notes")).toBe("apple");
    expect(runtime.fileAllowTeamsFor("macos").has("macos:bundle:com.example.acme")).toBe(false);
  });

  it("post-launch verifies launched PID in launchDesktopApp and fails closed without killing if PID verification fails", async () => {
    const wired = fakeOperator();
    const runtime = new DesktopPolicyRuntime();
    wireOperatorDesktopLists(wired.operator, runtime, "darwin");
    expect(
      wired.pushLists({
        alwaysAllow: [NOTES, ACME],
        permaban: [],
        alwaysAllowTeams: { [NOTES]: "apple", [ACME]: "ABCDE12345" },
      }),
    ).toEqual({ ok: true });

    // Pre-launch disk check passes for ACME, but post-launch PID check fails!
    const verifySigner = vi.fn<MacosDesktopSignerVerifier>(async (req) => {
      if (req.bundleId === ACME && req.pid !== undefined) {
        return { ok: false, reason: "signer-mismatch" };
      }
      return { ok: true };
    });

    const handle = await launchDesktopSession(
      "macos-app",
      { desktopApp: { id: NOTES }, sessionId: "s-post-launch" },
      {
        hostPlatform: "darwin",
        env: {},
        operator: wired.operator,
        runtime,
        verifySigner,
        connect: async () =>
          createFakeDesktopDriver({
            apps: [{ identity: NOTES, pid: 2001, name: "Notes", frontmost: true }],
          }),
      },
    );

    const launchConfirm = vi.fn<DesktopConfirm>(async () => ({
      ok: false as const,
      asked: true,
      reason: "should not ask after pre-check passed",
    }));
    await expect(launchDesktopApp(handle, ACME, launchConfirm)).rejects.toThrow(
      /desktop-app-needs-person: Launched process/,
    );
    expect(launchConfirm).not.toHaveBeenCalled();
    expect(verifySigner).toHaveBeenCalledWith(
      expect.objectContaining({
        bundleId: ACME,
        expectedTeamId: "ABCDE12345",
        allowHighReach: false,
        pid: 900,
        deadlineMs: expect.any(Number),
      }),
    );
    expect(wired.notices.filter((n) => n.app === ACME)).toEqual([]);
    await handle.close();
  });

  it("blocks silent R4 open on signer mismatch and downgrades to non-rememberable prompt", async () => {
    const { operator, notices } = fakeOperator();
    const confirm = vi.fn<DesktopOpenConfirm>(async () => ({
      ok: false as const,
      asked: true,
      reason: "denied by user",
    }));
    const verifySigner = vi.fn<MacosDesktopSignerVerifier>(async () => ({
      ok: false,
      reason: "signer-mismatch",
    }));

    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: ACME }, sessionId: "s-mismatch" },
        {
          hostPlatform: "darwin",
          env: {
            BROWX_DESKTOP_APPS: ACME,
            BROWX_DESKTOP_APPS_SOURCE: ACME,
            BROWX_DESKTOP_APPS_TEAMS: `${ACME}=ABCDE12345`,
          },
          operator,
          confirm,
          verifySigner,
          connect: async () =>
            createFakeDesktopDriver({
              apps: [{ identity: ACME, pid: 1002, name: "Acme", frontmost: true }],
            }),
        },
      ),
    ).rejects.toThrow(/desktop-app-needs-person/);

    expect(confirm).toHaveBeenCalledTimes(1);
    const facts = confirm.mock.calls[0]?.[2];
    expect(facts?.rememberable).toBeUndefined();
    expect(notices).toEqual([]);
  });

  it("refuses attach before claiming lease if running PID fails signer re-check", async () => {
    const { operator, notices } = fakeOperator();
    const verifySigner = vi.fn<MacosDesktopSignerVerifier>(async (req) =>
      req.pid === undefined ? { ok: true } : { ok: false, reason: "signer-mismatch" },
    );
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: ACME }, sessionId: "s-rogue-pid" },
        {
          hostPlatform: "darwin",
          env: {
            BROWX_DESKTOP_APPS: ACME,
            BROWX_DESKTOP_APPS_SOURCE: ACME,
            BROWX_DESKTOP_APPS_TEAMS: `${ACME}=ABCDE12345`,
          },
          operator,
          verifySigner,
          connect: async () =>
            createFakeDesktopDriver({
              apps: [{ identity: ACME, pid: 9999, name: "RogueAcme", frontmost: true }],
            }),
        },
      ),
    ).rejects.toThrow(/desktop-app-needs-person: Running process/);
    expect(notices).toEqual([]);
  });

  it("enforces live desktop-lists alwaysAllowTeams on R4 desktop_app_launch", async () => {
    const { operator } = fakeOperator();
    const runtime = new DesktopPolicyRuntime();
    wireOperatorDesktopLists(operator, runtime, "darwin");
    expect(
      operator.onDesktopLists
        ? validateDesktopListsUpdate("macos", {
            alwaysAllow: [NOTES, ACME],
            permaban: [],
            alwaysAllowTeams: { [NOTES]: "apple", [ACME]: "ABCDE12345" },
          }).ok
        : false,
    ).toBe(true);

    // Push live lists with team bindings.
    const wired = fakeOperator();
    wireOperatorDesktopLists(wired.operator, runtime, "darwin");
    expect(
      wired.pushLists({
        alwaysAllow: [NOTES, ACME],
        permaban: [],
        alwaysAllowTeams: { [NOTES]: "apple", [ACME]: "ABCDE12345" },
      }),
    ).toEqual({ ok: true });

    const verifySigner = vi.fn<MacosDesktopSignerVerifier>(async (req) =>
      req.bundleId === NOTES && req.expectedTeamId === "apple"
        ? { ok: true }
        : { ok: false, reason: "signer-mismatch" },
    );

    const handle = await launchDesktopSession(
      "macos-app",
      { desktopApp: { id: NOTES }, sessionId: "s-live-teams" },
      {
        hostPlatform: "darwin",
        env: {},
        operator: wired.operator,
        runtime,
        verifySigner,
        connect: async () =>
          createFakeDesktopDriver({
            apps: [{ identity: NOTES, pid: 2001, name: "Notes", frontmost: true }],
          }),
      },
    );

    // Launching ACME whose signer now fails must NOT launch silently: downgrades to confirm.
    const launchConfirm = vi.fn<DesktopConfirm>(async () => ({
      ok: false as const,
      asked: true,
      reason: "denied",
    }));
    await expect(launchDesktopApp(handle, ACME, launchConfirm)).rejects.toThrow(
      /desktop-app-needs-person/,
    );
    expect(launchConfirm).toHaveBeenCalledTimes(1);
    expect(launchConfirm.mock.calls[0]?.[2]?.rememberable).toBeUndefined();
    await handle.close();
  });
});
