// Tests for RFC 0025 Slice P7 signer teamId binding, BROWX_DESKTOP_APPS_TEAMS,
// live desktop-lists alwaysAllowTeams, and fail-closed R4 signer re-verification.

import { describe, expect, it, vi } from "vitest";
import { desktopAppsFrom, desktopAppsSourceFrom, desktopAppsTeamsFrom } from "./desktop-config.js";
import { launchDesktopSession, type DesktopOpenConfirm } from "./desktop-launch.js";
import { validateDesktopListsUpdate, wireOperatorDesktopLists } from "./desktop-live-lists.js";
import { DesktopPolicyRuntime } from "./desktop-prompt-cooldown.js";
import { DesktopHelperClient } from "./desktop-client.js";
import { defaultDesktop, fakeHelper } from "./__fixtures__/fake-helper.js";
import type { DesktopApp, DesktopDriver } from "../../desktop-types.js";
import {
  buildMacosSignerRequirement,
  enclosingAppBundlePath,
  verifyMacosBundleSigner,
  verifyMacosDesktopAppSigner,
  type MacosDesktopSignerVerifier,
} from "./desktop-signer-verify.js";
import type { MacosCommandRunner } from "./macos-helper-bundle.js";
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
      expect(domain.alwaysAllowTeams.get("macos:bundle:com.apple.notes")).toBe("apple");
      expect(domain.alwaysAllowTeams.get("macos:bundle:com.example.acme")).toBe("ABCDE12345");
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

describe("verifyMacosDesktopAppSigner (fake runner & real macOS)", () => {
  it("passes matching Apple and Developer ID bundles and preserves plist case for codesign -R=", async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const run: MacosCommandRunner = async (file, args) => {
      calls.push({ file, args });
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\n", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return { status: 0, stdout: "com.example.Acme\n", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };

    // Lowercase bundleId resolves plist case `com.example.Acme` and passes it to codesign.
    const res = await verifyMacosDesktopAppSigner(
      { bundleId: "com.example.acme", expectedTeamId: "ABCDE12345" },
      { run },
    );
    expect(res).toEqual({ ok: true });
    const cs = calls.find((c) => c.file === "/usr/bin/codesign");
    expect(cs?.args).toContain("--verify");
    expect(cs?.args).toContain("--strict");
    expect(cs?.args[2]).toContain('identifier "com.example.Acme"');
    expect(cs?.args[2]).toContain('certificate leaf[subject.OU] = "ABCDE12345"');
  });

  it("fails closed on swapped team, unsigned/ad-hoc replacement, timeout, missing bundle, or rogue duplicate copy", async () => {
    const failRun: MacosCommandRunner = async (file) => {
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\n", stderr: "" };
      }
      if (file === "/usr/bin/plutil") {
        return { status: 0, stdout: "com.example.Acme\n", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        return { status: 3, stdout: "", stderr: "test-requirement: code failed to satisfy" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345" },
        { run: failRun },
      ),
    ).toEqual({ ok: false, reason: "signer-mismatch" });

    // Timeout (status === null) fails closed.
    const timeoutRun: MacosCommandRunner = async (file) => {
      if (file === "/usr/bin/plutil") return { status: 0, stdout: `${ACME}\n`, stderr: "" };
      return { status: null, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosBundleSigner("/Applications/Acme.app", ACME, "ABCDE12345", timeoutRun),
    ).toEqual({ ok: false, reason: "verify-failed" });

    // Multiple copies where second copy is rogue fails closed.
    const dupRun: MacosCommandRunner = async (file, args) => {
      if (file === "/usr/bin/mdfind") {
        return { status: 0, stdout: "/Applications/Acme.app\n/tmp/RogueAcme.app\n", stderr: "" };
      }
      if (file === "/usr/bin/plutil") return { status: 0, stdout: `${ACME}\n`, stderr: "" };
      if (file === "/usr/bin/codesign") {
        const target = args[args.length - 1];
        return target === "/Applications/Acme.app"
          ? { status: 0, stdout: "", stderr: "" }
          : { status: 1, stdout: "", stderr: "code object is not signed at all" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345" },
        { run: dupRun },
      ),
    ).toEqual({ ok: false, reason: "signer-mismatch" });

    // PID lookup verifies the exact running executable's bundle path.
    const pidRun: MacosCommandRunner = async (file, args) => {
      if (file === "/bin/ps") {
        return { status: 0, stdout: "/tmp/Rogue.app/Contents/MacOS/Rogue\n", stderr: "" };
      }
      if (file === "/usr/bin/plutil") return { status: 0, stdout: `${ACME}\n`, stderr: "" };
      if (file === "/usr/bin/codesign") {
        expect(args[args.length - 1]).toBe("/tmp/Rogue.app");
        return { status: 3, stdout: "", stderr: "mismatch" };
      }
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: ACME, expectedTeamId: "ABCDE12345", pid: 4242 },
        { run: pidRun },
      ),
    ).toEqual({ ok: false, reason: "signer-mismatch" });

    // Fallback directory scan works when mdfind returns nothing.
    const fallbackRun: MacosCommandRunner = async (file, args) => {
      if (file === "/usr/bin/mdfind") return { status: 1, stdout: "", stderr: "" };
      if (file === "/usr/bin/plutil") {
        return args[args.length - 1]?.includes("Notes.app")
          ? { status: 0, stdout: `${NOTES}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") return { status: 0, stdout: "", stderr: "" };
      return { status: 1, stdout: "", stderr: "" };
    };
    expect(
      await verifyMacosDesktopAppSigner(
        { bundleId: NOTES, expectedTeamId: "apple" },
        {
          run: fallbackRun,
          listDir: async (dir) => (dir === "/System/Applications" ? ["Notes.app"] : []),
        },
      ),
    ).toEqual({ ok: true });
  });

  it.runIf(process.platform === "darwin")(
    "verifies real /System/Applications/Notes.app against apple and rejects wrong team ID",
    async () => {
      expect(
        await verifyMacosBundleSigner("/System/Applications/Notes.app", NOTES, "apple"),
      ).toEqual({ ok: true });
      expect(
        await verifyMacosBundleSigner("/System/Applications/Notes.app", NOTES, "ABCDE12345"),
      ).toEqual({ ok: false, reason: "signer-mismatch" });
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
    expect(verifySigner).toHaveBeenCalledWith({ bundleId: ACME, expectedTeamId: "ABCDE12345" });
    expect(verifySigner).toHaveBeenCalledWith({
      bundleId: ACME,
      expectedTeamId: "ABCDE12345",
      pid: 1001,
    });
    expect(notices).toEqual([{ app: ACME, via: "always-allow" }]);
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
