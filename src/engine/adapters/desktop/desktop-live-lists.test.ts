import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openOperatorChannel,
  type OperatorChannel,
  type OperatorDesktopOpenNotice,
} from "../../../helper/operator-channel.js";
import { startFakeDaemon, type FakeDaemon } from "../../../helper/__fixtures__/operator-daemon.js";
import { resolveCapabilities } from "../../../util/capabilities.js";
import "../../../tools/tool-metadata.js";
import { launchDesktopApp } from "../../../session/desktop-ops.js";
import type { DesktopDriver, DesktopEngineKind } from "../../desktop-types.js";
import { defaultDesktop, fakeHelper, type FakeDesktop } from "./__fixtures__/fake-helper.js";
import { DesktopHelperClient } from "./desktop-client.js";
import { DesktopLeaseTable } from "./desktop-lease.js";
import { launchDesktopSession, type DesktopLaunchDeps } from "./desktop-launch.js";
import { validateDesktopListsUpdate, wireOperatorDesktopLists } from "./desktop-live-lists.js";
import { DesktopPolicyRuntime } from "./desktop-prompt-cooldown.js";

const NOTES = "com.example.notes";
const MAIL = "com.example.mail";
const BANK = "com.example.bank";
const ENV_APP = "com.example.envonly";
const ENV_BAN = "com.example.envban";
const ARC = "company.thebrowser.Browser";

const OP_CAPS = resolveCapabilities({
  BROWX_CAPABILITIES: "read,navigation,action,human,operator-channel",
});

function macState(): FakeDesktop {
  const desktop = defaultDesktop({
    apps: [
      { identity: NOTES, pid: 101, name: "Notes", frontmost: true },
      { identity: MAIL, pid: 102, name: "Mail", frontmost: false },
      { identity: BANK, pid: 103, name: "Bank", frontmost: false },
      { identity: ENV_APP, pid: 104, name: "EnvApp", frontmost: false },
      { identity: ENV_BAN, pid: 105, name: "EnvBan", frontmost: false },
      { identity: ARC, pid: 106, name: "Arc", frontmost: false },
    ],
  });
  desktop.hello.platform = "macos";
  desktop.hello.permissions = { accessibility: true, screenRecording: true };
  return desktop;
}

function makeConnector(desktop: FakeDesktop) {
  const made = fakeHelper(desktop);
  const connect = vi.fn(
    async (_kind: DesktopEngineKind): Promise<DesktopDriver> =>
      new DesktopHelperClient(made.transport),
  );
  return { connect, helper: made.helper };
}

function makeStubOperator(notices: OperatorDesktopOpenNotice[], v2 = true) {
  const asks: unknown[] = [];
  const op: OperatorChannel = {
    ask: async (req) => {
      asks.push(req);
      return { decision: "deny" };
    },
    connected: () => true,
    desktopPromptV2: () => v2,
    sendDesktopOpenNotice: (n) => notices.push(n),
    close: () => undefined,
  };
  return { op, asks };
}

describe("validateDesktopListsUpdate", () => {
  it("validates macOS, Windows, and Linux identities and rejects canonical duplicates", () => {
    const macOk = validateDesktopListsUpdate("macos", {
      alwaysAllow: [NOTES, BANK],
      permaban: ["COM.EXAMPLE.BANK"],
    });
    expect(macOk.ok).toBe(true);

    // Case-insensitive macOS duplicate within one list fails closed.
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: [NOTES, "COM.EXAMPLE.NOTES"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });

    // Windows canonical path alias duplicate fails closed.
    expect(
      validateDesktopListsUpdate("windows", {
        alwaysAllow: ["path:C:\\Apps\\mail.exe", "path:c:\\apps\\.\\\\mail.exe"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });

    // Linux canonical exe alias duplicate fails closed.
    expect(
      validateDesktopListsUpdate("linux", {
        alwaysAllow: ["exe:/usr/bin/gedit", "exe:/usr/./bin//gedit"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });
  });

  it("refuses Browxai self family and built-in Permaban seed in either list on all OSes", () => {
    expect(
      validateDesktopListsUpdate("macos", { alwaysAllow: ["com.kalebtec.browxai"], permaban: [] }),
    ).toEqual({ ok: false, code: "self-app" });
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: ["COM.KALEBTEC.BROWXAI.desktop-helper"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "self-app" });
    expect(
      validateDesktopListsUpdate("macos", { alwaysAllow: [], permaban: ["com.kalebtec.browxai"] }),
    ).toEqual({ ok: false, code: "self-app" });
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: ["com.apple.systempreferences"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "built-in-ban" });
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: ["com.apple.settings.PrivacySecurity.extension"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "built-in-ban" });
    expect(
      validateDesktopListsUpdate("macos", {
        alwaysAllow: [],
        permaban: ["com.apple.SecurityAgent"],
      }),
    ).toEqual({ ok: false, code: "built-in-ban" });
    expect(
      validateDesktopListsUpdate("windows", {
        alwaysAllow: ["path:C:\\Windows\\System32\\consent.exe"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "built-in-ban" });
    expect(
      validateDesktopListsUpdate("linux", {
        alwaysAllow: ["exe:/usr/bin/browxai-desktop-helper"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "self-app" });
  });
});

describe("live sets and desktop-open-notice end to end", () => {
  let daemon: FakeDaemon | null = null;
  let channel: OperatorChannel | null = null;

  afterEach(async () => {
    channel?.close();
    channel = null;
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
  });

  it("applies desktop-lists over the real operator socket, keeps env allows/bans intact, and emits R4/R5 open notices", async () => {
    daemon = await startFakeDaemon({ readyFeatures: ["desktop-prompt-v2"] });
    channel = openOperatorChannel(OP_CAPS, {
      BROWX_OPERATOR_SOCKET: daemon.socketPath,
      BROWX_OPERATOR_TOKEN: daemon.token,
    });
    expect(channel).not.toBeNull();
    const runtime = new DesktopPolicyRuntime();
    wireOperatorDesktopLists(channel, runtime, "darwin");
    await vi.waitFor(() => expect(channel?.desktopPromptV2?.()).toBe(true));

    const env: NodeJS.ProcessEnv = {
      BROWX_DESKTOP_APPS: `${ENV_APP},${NOTES}`,
      BROWX_DESKTOP_APPS_SOURCE: NOTES,
      BROWX_DESKTOP_PERMABAN: ENV_BAN,
      BROWX_DESKTOP_AX_TREE_APPS: NOTES,
    };
    const leases = new DesktopLeaseTable();
    const baseDeps = (): DesktopLaunchDeps => ({
      env,
      hostPlatform: "darwin",
      connect: makeConnector(macState()).connect,
      operator: channel,
      runtime,
      leases,
      highReachAlwaysAllow: true,
    });

    // 1. Before any desktop-lists frame: R4 open of NOTES succeeds with no prompt and sends R4 notice.
    const h1 = await launchDesktopSession("macos-app", { desktopApp: { id: NOTES } }, baseDeps());
    await vi.waitFor(() =>
      expect(
        daemon!.frames.some(
          (f) => f.type === "desktop-open-notice" && f.app === NOTES && f.via === "always-allow",
        ),
      ).toBe(true),
    );
    await h1.close();

    // 2. Env-only allow (ENV_APP, R6) succeeds without emitting a desktop-open-notice.
    const noticesBeforeEnv = daemon.frames.filter((f) => f.type === "desktop-open-notice").length;
    const hEnv = await launchDesktopSession(
      "macos-app",
      { desktopApp: { id: ENV_APP } },
      baseDeps(),
    );
    await hEnv.close();
    expect(daemon.frames.filter((f) => f.type === "desktop-open-notice").length).toBe(
      noticesBeforeEnv,
    );

    // 3. Push live desktop-lists: revoke NOTES, add MAIL and ARC (high-reach), permaban BANK.
    daemon.send({
      type: "desktop-lists",
      alwaysAllow: [MAIL, ARC],
      permaban: [BANK],
    });
    await vi.waitFor(() => expect(runtime.hasLiveLists("macos")).toBe(true));

    // 3a. NOTES was revoked -> next open must prompt (denied by stub below) instead of opening silently.
    const notesNotices: OperatorDesktopOpenNotice[] = [];
    const { op: denyOp, asks } = makeStubOperator(notesNotices);
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: NOTES } },
        { ...baseDeps(), operator: denyOp },
      ),
    ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
    expect(asks).toHaveLength(1);

    // 3b. MAIL was added live -> opens immediately with R4 notice (even though NOTES was in BROWX_DESKTOP_AX_TREE_APPS!).
    const hMail = await launchDesktopSession("macos-app", { desktopApp: { id: MAIL } }, baseDeps());
    await vi.waitFor(() =>
      expect(
        daemon!.frames.some(
          (f) => f.type === "desktop-open-notice" && f.app === MAIL && f.via === "always-allow",
        ),
      ).toBe(true),
    );

    // 3c. BANK was permabanned live -> refused immediately on both open_session AND desktop_app_launch on open session!
    await expect(
      launchDesktopSession("macos-app", { desktopApp: { id: BANK } }, baseDeps()),
    ).rejects.toMatchObject({ code: "desktop-app-permabanned" });
    await expect(
      launchDesktopApp(hMail, BANK, async () => ({ ok: true, reason: "approved", asked: true })),
    ).rejects.toMatchObject({
      code: "desktop-app-permabanned",
    });

    // 3d. ARC (high-reach file allow) opens via R5 and sends `always-allow-high-reach` notice on BOTH open and launch!
    const hArc = await launchDesktopSession("macos-app", { desktopApp: { id: ARC } }, baseDeps());
    await vi.waitFor(() =>
      expect(
        daemon!.frames.some(
          (f) =>
            f.type === "desktop-open-notice" &&
            f.app === ARC &&
            f.via === "always-allow-high-reach",
        ),
      ).toBe(true),
    );
    await hArc.close();

    const r5NoticesBeforeLaunch = daemon.frames.filter(
      (f) =>
        f.type === "desktop-open-notice" && f.app === ARC && f.via === "always-allow-high-reach",
    ).length;
    await launchDesktopApp(hMail, ARC, async () => ({
      ok: false,
      reason: "must not ask",
      asked: false,
    }));
    await vi.waitFor(() =>
      expect(
        daemon!.frames.filter(
          (f) =>
            f.type === "desktop-open-notice" &&
            f.app === ARC &&
            f.via === "always-allow-high-reach",
        ).length,
      ).toBe(r5NoticesBeforeLaunch + 1),
    );

    // 3e. Push empty live lists -> ENV_APP still allowed (env-only R6), ENV_BAN STILL permabanned!
    daemon.send({ type: "desktop-lists", alwaysAllow: [], permaban: [] });
    await vi.waitFor(() => expect(runtime.fileAllowsFor("macos")).toHaveLength(0));

    expect(hMail.guard.listed(ENV_APP)).toBe(true);
    expect(hMail.guard.listed(ENV_BAN)).toBe(false);
    expect(hMail.guard.listed(MAIL)).toBe(false);
    await expect(
      launchDesktopSession("macos-app", { desktopApp: { id: ENV_BAN } }, baseDeps()),
    ).rejects.toMatchObject({ code: "desktop-app-permabanned" });
    const hEnv2 = await launchDesktopSession(
      "macos-app",
      { desktopApp: { id: ENV_APP } },
      baseDeps(),
    );
    await hEnv2.close();

    // 3f. Live permaban overrides even env BROWX_DESKTOP_APPS immediately.
    daemon.send({ type: "desktop-lists", alwaysAllow: [], permaban: [ENV_APP] });
    await vi.waitFor(() => expect(runtime.permabanFor("macos")).toHaveLength(1));
    await expect(
      launchDesktopSession("macos-app", { desktopApp: { id: ENV_APP } }, baseDeps()),
    ).rejects.toMatchObject({ code: "desktop-app-permabanned" });
    expect(hMail.guard.listed(ENV_APP)).toBe(false);

    // 3g. Invalid desktop-lists frame naming built-in Permaban or Browxai self is rejected atomically; prior live sets stay intact!
    daemon.send({
      type: "desktop-lists",
      alwaysAllow: ["com.kalebtec.browxai"],
      permaban: [],
    });
    await vi.waitFor(() =>
      expect(daemon!.frames.some((f) => f.type === "error" && f.code === "self-app")).toBe(true),
    );
    // ENV_APP live ban must still be intact because the invalid frame was rejected atomically.
    expect(runtime.permabanFor("macos")).toHaveLength(1);
    expect(hMail.guard.listed(ENV_APP)).toBe(false);

    await hMail.close();
  });
});
