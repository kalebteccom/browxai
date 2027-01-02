// The five desktop operations over a session opened against the fake helper:
// allowlist and high-reach decisions, the confirm hook, the limits, and what
// reaches the helper.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopSessionHandle } from "../engine/index.js";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { DesktopLeaseTable } from "../engine/adapters/desktop/desktop-lease.js";
import { parseIdentity } from "../engine/adapters/desktop/desktop-identity.js";
import { DesktopPolicyRuntime } from "../engine/adapters/desktop/desktop-prompt-cooldown.js";
import { launchDesktopSession } from "../engine/adapters/desktop/desktop-launch.js";
import {
  defaultDesktop,
  fakeHelper,
  type FakeDesktopHelper,
} from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import {
  focusDesktopWindow,
  launchDesktopApp,
  listDesktopApps,
  listDesktopWindows,
  quitDesktopApp,
} from "./desktop-ops.js";
import { log } from "../util/logging.js";

let handle: DesktopSessionHandle;
let helper: FakeDesktopHelper;

async function open(env: NodeJS.ProcessEnv): Promise<void> {
  const desktop = defaultDesktop();
  desktop.apps.push({ identity: "exe:/usr/bin/other", pid: 200, name: "Other", frontmost: false });
  desktop.windows.push({
    windowId: "w2",
    pid: 100,
    title: "Preferences",
    frame: { x: 0, y: 0, width: 300, height: 200 },
    onScreen: true,
    focused: false,
    minimized: false,
  });
  const made = fakeHelper(desktop);
  helper = made.helper;
  handle = await launchDesktopSession(
    "linux-app",
    { sessionId: "s" },
    {
      env,
      hostPlatform: "linux",
      leases: new DesktopLeaseTable(),
      connect: async () => new DesktopHelperClient(made.transport),
    },
  );
}

const approve = vi.fn(async () => ({ ok: true, reason: "human-approved", asked: true }));
const decline = vi.fn(async () => ({ ok: false, reason: "human-declined", asked: true }));

beforeEach(async () => {
  approve.mockClear();
  decline.mockClear();
  await open({
    BROWX_DESKTOP_APPS: "exe:/usr/bin/fixture-app,exe:/usr/bin/konsole",
    BROWX_DESKTOP_APP: "exe:/usr/bin/fixture-app",
    BROWX_DESKTOP_MAX_LAUNCHES: "2",
    BROWX_DESKTOP_MAX_FOCUS: "1",
  });
});

describe("desktop_app_list", () => {
  it("names listed apps only and counts the others", async () => {
    const r = await listDesktopApps(handle);
    expect(r.apps.map((a) => a.identity)).toEqual(["exe:/usr/bin/fixture-app"]);
    expect(r.notAllowed).toBe(1);
    expect(JSON.stringify(r)).not.toContain("other");
  });
});

describe("desktop_app_launch", () => {
  it("launches a listed app without asking", async () => {
    const app = await launchDesktopApp(handle, "exe:/usr/bin/fixture-app", approve);
    expect(app.identity).toBe("exe:/usr/bin/fixture-app");
    expect(approve).not.toHaveBeenCalled();
    expect(helper.calls.at(-1)).toEqual({
      method: "launch",
      params: { identity: "exe:/usr/bin/fixture-app" },
    });
  });

  it("asks a person for an off-list app, and a decline launches nothing", async () => {
    await expect(launchDesktopApp(handle, "exe:/usr/bin/notes", decline)).rejects.toThrow(
      /^desktop-app-needs-person: human-declined/,
    );
    expect(decline).toHaveBeenCalledWith("exe:/usr/bin/notes", "not on BROWX_DESKTOP_APPS", {});
    expect(helper.methods()).not.toContain("launch");
    await launchDesktopApp(handle, "exe:/usr/bin/notes", approve);
    expect(helper.methods()).toContain("launch");
  });

  it("asks a person for a listed high-reach app every time", async () => {
    await launchDesktopApp(handle, "exe:/usr/bin/konsole", approve);
    await launchDesktopApp(handle, "exe:/usr/bin/konsole", approve);
    expect(approve).toHaveBeenCalledTimes(2);
  });

  it("refuses a high-reach app off the list without asking", async () => {
    await expect(launchDesktopApp(handle, "exe:/usr/bin/xterm", approve)).rejects.toMatchObject({
      code: "desktop-app-high-reach",
    });
    expect(approve).not.toHaveBeenCalled();
  });

  it("refuses an identity in another OS's form", async () => {
    await expect(launchDesktopApp(handle, "com.example.mail", approve)).rejects.toMatchObject({
      code: "desktop-app-id-invalid",
    });
  });

  it("launches and quits share the launch limit", async () => {
    await launchDesktopApp(handle, "exe:/usr/bin/fixture-app", approve);
    await quitDesktopApp(handle, "exe:/usr/bin/fixture-app");
    await expect(
      launchDesktopApp(handle, "exe:/usr/bin/fixture-app", approve),
    ).rejects.toMatchObject({ code: "desktop-rate-limit" });
  });
});

describe("desktop_app_quit", () => {
  it("quits a listed app, politely", async () => {
    expect(await quitDesktopApp(handle, "exe:/usr/bin/fixture-app")).toBe(
      "exe:/usr/bin/fixture-app",
    );
    expect(helper.calls.at(-1)?.method).toBe("quit");
  });

  it("refuses an app off the list", async () => {
    await expect(quitDesktopApp(handle, "exe:/usr/bin/other")).rejects.toMatchObject({
      code: "desktop-app-not-allowlisted",
    });
    expect(helper.methods()).not.toContain("quit");
  });
});

describe("the built-in block list", () => {
  const POLKIT = "exe:/usr/bin/lxpolkit";

  beforeEach(async () => {
    await open({
      BROWX_DESKTOP_APPS: `exe:/usr/bin/fixture-app,${POLKIT}`,
      BROWX_DESKTOP_APP: "exe:/usr/bin/fixture-app",
    });
  });

  it("refuses to launch or quit a listed blocked app, with no prompt", async () => {
    await expect(launchDesktopApp(handle, POLKIT, approve)).rejects.toMatchObject({
      code: "desktop-app-permabanned",
      detail: { identity: POLKIT, list: "built-in", listed: true },
    });
    await expect(quitDesktopApp(handle, POLKIT)).rejects.toMatchObject({
      code: "desktop-app-permabanned",
    });
    expect(approve).not.toHaveBeenCalled();
    expect(helper.methods()).not.toContain("launch");
    expect(helper.methods()).not.toContain("quit");
  });

  it("refuses to launch Browxai's own helper as desktop-app-self", async () => {
    await expect(
      launchDesktopApp(handle, "exe:/opt/b/browxai-desktop-helper", approve),
    ).rejects.toMatchObject({ code: "desktop-app-self" });
    expect(approve).not.toHaveBeenCalled();
  });
});

describe("desktop_window_list and desktop_window_focus", () => {
  it("lists the target app's windows only", async () => {
    const windows = await listDesktopWindows(handle);
    expect(windows.map((w) => w.windowId)).toEqual(["w1", "w2"]);
    expect(helper.calls.at(-1)).toEqual({ method: "windows", params: { pid: 100 } });
  });

  it("focuses a window by exact title, and the focus limit holds", async () => {
    const w = await focusDesktopWindow(handle, { title: "Preferences" });
    expect(w).toMatchObject({ windowId: "w2", focused: true });
    expect(helper.calls).toContainEqual({ method: "focusWindow", params: { windowId: "w2" } });
    // The focus is confirmed against a fresh frontmost read after the raise.
    const after = helper.methods().slice(helper.methods().indexOf("focusWindow"));
    expect(after).toContain("frontmost");
    expect(handle.windowLock.windowId).toBe("w2");
    await expect(focusDesktopWindow(handle)).rejects.toMatchObject({ code: "desktop-rate-limit" });
  });

  it("refuses with desktop-window-focus-failed when the key focus did not move", async () => {
    helper.desktop.focusMoves = false;
    await expect(focusDesktopWindow(handle, { title: "Preferences" })).rejects.toMatchObject({
      code: "desktop-window-focus-failed",
    });
    // The grant moved anyway, so input aims at no window but the one asked for.
    expect(handle.windowLock.windowId).toBe("w2");
  });

  it("refuses a selector that matches nothing, without spending the limit", async () => {
    await expect(focusDesktopWindow(handle, { title: "Nope" })).rejects.toMatchObject({
      code: "desktop-window-not-found",
    });
    await expect(focusDesktopWindow(handle, { index: 0 })).resolves.toMatchObject({
      windowId: "w1",
    });
  });

  it("refuses while the person is active: nothing raised, lock and limit untouched", async () => {
    // BROWX_DESKTOP_MAX_FOCUS is 1 here, so a spent limit would refuse the retry.
    const lockBefore = handle.windowLock.windowId;
    helper.desktop.idleMs = 200;
    await expect(
      focusDesktopWindow(handle, { title: "Preferences" }, { BROWX_DESKTOP_HUMAN_IDLE_MS: "1500" }),
    ).rejects.toMatchObject({ code: "desktop-human-active" });
    expect(helper.methods()).not.toContain("focusWindow");
    expect(handle.windowLock.windowId).toBe(lockBefore);

    // Once the person stops, the same call raises the window and moves the lock.
    helper.desktop.idleMs = 60_000;
    await expect(
      focusDesktopWindow(handle, { title: "Preferences" }, { BROWX_DESKTOP_HUMAN_IDLE_MS: "1500" }),
    ).resolves.toMatchObject({ windowId: "w2" });
    expect(handle.windowLock.windowId).toBe("w2");
  });

  it("a pause of 0 turns the check off, as for input", async () => {
    // A Linux display with no idle source refuses the read, so it must not happen.
    helper.refuse("humanIdleMs", "linux-app-x11-idle-unavailable", "no idle time");
    await expect(
      focusDesktopWindow(handle, { title: "Preferences" }, { BROWX_DESKTOP_HUMAN_IDLE_MS: "0" }),
    ).resolves.toMatchObject({ windowId: "w2" });
  });

  it("passes the helper's own refusal through with its code", async () => {
    helper.refuse("focusWindow", "windows-app-focus-denied", "the OS kept the foreground");
    await expect(focusDesktopWindow(handle)).rejects.toMatchObject({
      code: "windows-app-focus-denied",
    });
  });
});

describe("RFC 0025 P8: R5 high-reach launch audit line, passive notice, and signer re-check", () => {
  it("emits R5 audit line, passive notice, and allowHighReach signer checks on verified high-reach launch, and omits audit line on R4", async () => {
    const TERMINAL = "com.apple.Terminal";
    const NOTES = "com.example.notes";
    const notices: Array<{ app: string; via: string }> = [];
    const verifyCalls: Array<{
      bundleId: string;
      expectedTeamId: string;
      pid?: number;
      allowHighReach?: boolean;
    }> = [];
    const desktop = defaultDesktop();
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: true, screenRecording: true };
    desktop.apps = [{ identity: NOTES, pid: 100, name: "Notes", frontmost: true }];
    const made = fakeHelper(desktop);
    const macHandle = await launchDesktopSession(
      "macos-app",
      { sessionId: "p8", desktopApp: { id: NOTES } },
      {
        env: {
          BROWX_DESKTOP_APPS: `${NOTES},${TERMINAL}`,
          BROWX_DESKTOP_APPS_SOURCE: `${NOTES},${TERMINAL}`,
          BROWX_DESKTOP_APPS_TEAMS: `${NOTES}=apple,${TERMINAL}=apple`,
        },
        hostPlatform: "darwin",
        leases: new DesktopLeaseTable(),
        connect: async () => new DesktopHelperClient(made.transport),
        operator: {
          ask: vi.fn(async () => ({ decision: "deny" as const })),
          connected: () => true,
          desktopPromptV2: () => true,
          sendDesktopOpenNotice: (notice) => notices.push(notice),
          close: () => undefined,
        },
        verifySigner: async (req) => {
          verifyCalls.push({
            bundleId: req.bundleId,
            expectedTeamId: req.expectedTeamId,
            pid: req.pid,
            allowHighReach: req.allowHighReach,
          });
          return { ok: true };
        },
      },
    );
    const infoSpy = vi.spyOn(log, "info");
    try {
      notices.length = 0;
      verifyCalls.length = 0;
      infoSpy.mockClear();

      // R5 high-reach launch: no prompt, allowHighReach=true on pre+post checks, audit line + R5 notice.
      const launched = await launchDesktopApp(macHandle, TERMINAL, approve);
      expect(launched.identity).toBe(TERMINAL);
      expect(approve).not.toHaveBeenCalled();
      expect(verifyCalls).toEqual([
        { bundleId: TERMINAL, expectedTeamId: "apple", pid: undefined, allowHighReach: true },
        { bundleId: TERMINAL, expectedTeamId: "apple", pid: launched.pid, allowHighReach: true },
      ]);
      expect(infoSpy).toHaveBeenCalledWith(`desktop open ${TERMINAL} via always-allow (terminal)`);
      expect(notices).toEqual([{ app: TERMINAL, via: "always-allow-high-reach" }]);

      // R4 normal launch: allowHighReach=false, NO high-reach audit line, R4 notice.
      notices.length = 0;
      verifyCalls.length = 0;
      infoSpy.mockClear();
      const notesLaunched = await launchDesktopApp(macHandle, NOTES, approve);
      expect(notesLaunched.identity).toBe(NOTES);
      expect(verifyCalls).toEqual([
        { bundleId: NOTES, expectedTeamId: "apple", pid: undefined, allowHighReach: false },
        { bundleId: NOTES, expectedTeamId: "apple", pid: notesLaunched.pid, allowHighReach: false },
      ]);
      expect(
        infoSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("via always-allow"),
        ),
      ).toBe(false);
      expect(notices).toEqual([{ app: NOTES, via: "always-allow" }]);
    } finally {
      infoSpy.mockRestore();
      await macHandle.close();
    }
  });

  it("downgrades R5 launch to non-rememberable prompt on signer failure with no audit line and no passive notice", async () => {
    const TERMINAL = "com.apple.Terminal";
    const NOTES = "com.example.notes";
    const notices: Array<{ app: string; via: string }> = [];
    const desktop = defaultDesktop();
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: true, screenRecording: true };
    desktop.apps = [{ identity: NOTES, pid: 100, name: "Notes", frontmost: true }];
    const made = fakeHelper(desktop);
    const macHandle = await launchDesktopSession(
      "macos-app",
      { sessionId: "p8-fail", desktopApp: { id: NOTES } },
      {
        env: {
          BROWX_DESKTOP_APPS: `${NOTES},${TERMINAL}`,
          BROWX_DESKTOP_APPS_SOURCE: `${NOTES},${TERMINAL}`,
          BROWX_DESKTOP_APPS_TEAMS: `${NOTES}=apple,${TERMINAL}=apple`,
        },
        hostPlatform: "darwin",
        leases: new DesktopLeaseTable(),
        connect: async () => new DesktopHelperClient(made.transport),
        operator: {
          ask: vi.fn(async () => ({ decision: "deny" as const })),
          connected: () => true,
          desktopPromptV2: () => true,
          sendDesktopOpenNotice: (notice) => notices.push(notice),
          close: () => undefined,
        },
        verifySigner: async (req) =>
          req.bundleId === NOTES ? { ok: true } : { ok: false, reason: "signer-mismatch" },
      },
    );
    const infoSpy = vi.spyOn(log, "info");
    try {
      notices.length = 0;
      infoSpy.mockClear();
      await expect(launchDesktopApp(macHandle, TERMINAL, decline)).rejects.toMatchObject({
        code: "desktop-app-needs-person",
      });
      expect(decline).toHaveBeenCalledWith(
        TERMINAL,
        "saved signer verification failed, so every launch asks a person",
        { category: "terminal" },
      );
      expect(notices).toEqual([]);
      expect(
        infoSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("via always-allow"),
        ),
      ).toBe(false);
    } finally {
      infoSpy.mockRestore();
      await macHandle.close();
    }
  });

  it("emits verification-failed audit line when post-launch PID signer check rejects after driver.launch ran", async () => {
    const TERMINAL = "com.apple.Terminal";
    const NOTES = "com.example.notes";
    const notices: Array<{ app: string; via: string }> = [];
    const desktop = defaultDesktop();
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: true, screenRecording: true };
    desktop.apps = [{ identity: NOTES, pid: 100, name: "Notes", frontmost: true }];
    const made = fakeHelper(desktop);
    const macHandle = await launchDesktopSession(
      "macos-app",
      { sessionId: "p8-post-launch-fail", desktopApp: { id: NOTES } },
      {
        env: {
          BROWX_DESKTOP_APPS: `${NOTES},${TERMINAL}`,
          BROWX_DESKTOP_APPS_SOURCE: `${NOTES},${TERMINAL}`,
          BROWX_DESKTOP_APPS_TEAMS: `${NOTES}=apple,${TERMINAL}=apple`,
        },
        hostPlatform: "darwin",
        leases: new DesktopLeaseTable(),
        connect: async () => new DesktopHelperClient(made.transport),
        operator: {
          ask: vi.fn(async () => ({ decision: "deny" as const })),
          connected: () => true,
          desktopPromptV2: () => true,
          sendDesktopOpenNotice: (notice) => notices.push(notice),
          close: () => undefined,
        },
        verifySigner: async (req) => {
          // Pre-launch check (pid === undefined) passes; post-launch PID check fails!
          if (req.bundleId === TERMINAL && req.pid !== undefined) {
            return { ok: false, reason: "signer-mismatch" };
          }
          return { ok: true };
        },
      },
    );
    const infoSpy = vi.spyOn(log, "info");
    try {
      notices.length = 0;
      infoSpy.mockClear();
      await expect(launchDesktopApp(macHandle, TERMINAL, decline)).rejects.toMatchObject({
        code: "desktop-app-needs-person",
      });
      expect(made.helper.methods()).toContain("launch");
      expect(infoSpy).toHaveBeenCalledWith(
        `desktop launch ${TERMINAL} via always-allow (terminal): verification failed`,
      );
      expect(notices).toEqual([]);
    } finally {
      infoSpy.mockRestore();
      await macHandle.close();
    }
  });
});

describe("quit on close (BROWX_DESKTOP_QUIT_ON_CLOSE)", () => {
  const APP = "exe:/usr/bin/editor";
  const NOTES = "exe:/usr/bin/notes";

  async function session(started: boolean | undefined, quitOnClose = "1") {
    const desktop = defaultDesktop();
    if (started !== undefined) desktop.launchStarted = started;
    const made = fakeHelper(desktop);
    const leases = new DesktopLeaseTable();
    const opened = await launchDesktopSession(
      "linux-app",
      { sessionId: "q" },
      {
        env: {
          BROWX_DESKTOP_APPS: `exe:/usr/bin/fixture-app,${APP}`,
          BROWX_DESKTOP_APP: "exe:/usr/bin/fixture-app",
          BROWX_DESKTOP_QUIT_ON_CLOSE: quitOnClose,
        },
        hostPlatform: "linux",
        leases,
        connect: async () => new DesktopHelperClient(made.transport),
      },
    );
    return { handle: opened, helper: made.helper, desktop, leases };
  }

  const quits = (h: FakeDesktopHelper) =>
    h.calls.filter((c) => c.method === "quit").map((c) => c.params);

  it("quits the app this session started, then releases the pid", async () => {
    const s = await session(true);
    await launchDesktopApp(s.handle, APP, approve);
    await s.handle.close();
    expect(quits(s.helper)).toEqual([{ identity: APP, pid: 900 }]);
    expect(s.helper.methods().slice(-3)).toEqual(["apps", "quit", "close"]);
    expect(s.leases.holder(900)).toBeUndefined();
  });

  it.each([
    ["the helper says it did not start it", false],
    ["the helper reports nothing", undefined],
  ])("leaves the app running when %s", async (_why, started) => {
    const s = await session(started);
    await launchDesktopApp(s.handle, APP, approve);
    await s.handle.close();
    expect(quits(s.helper)).toEqual([]);
  });

  it("does nothing with the setting off", async () => {
    const s = await session(true, "0");
    await launchDesktopApp(s.handle, APP, approve);
    await s.handle.close();
    expect(quits(s.helper)).toEqual([]);
    expect(s.helper.methods().at(-2)).toBe("launch");
  });

  it("leaves the app running when another instance is up", async () => {
    const s = await session(true);
    await launchDesktopApp(s.handle, APP, approve);
    s.desktop.apps.push({ identity: APP, pid: 901, name: "Second", frontmost: false });
    await s.handle.close();
    expect(quits(s.helper)).toEqual([]);
  });

  it("leaves a new instance alone when the one it started is gone", async () => {
    const s = await session(true);
    await launchDesktopApp(s.handle, APP, approve);
    s.desktop.apps.find((a) => a.pid === 900)!.pid = 901;
    await s.handle.close();
    expect(quits(s.helper)).toEqual([]);
  });

  it("leaves an app another session is attached to", async () => {
    const s = await session(true);
    await launchDesktopApp(s.handle, APP, approve);
    s.leases.claim(900, "other", APP);
    await s.handle.close();
    expect(quits(s.helper)).toEqual([]);
    expect(s.leases.holder(900)).toBe("other");
  });

  it("leaves an app whose quit would need a person", async () => {
    const s = await session(true);
    await launchDesktopApp(s.handle, NOTES, approve);
    approve.mockClear();
    await s.handle.close();
    expect(quits(s.helper)).toEqual([]);
    expect(approve).not.toHaveBeenCalled();
  });

  it("forgets an app desktop_app_quit already asked to quit", async () => {
    const s = await session(true);
    await launchDesktopApp(s.handle, APP, approve);
    await quitDesktopApp(s.handle, APP);
    await s.handle.close();
    expect(quits(s.helper)).toHaveLength(1);
  });

  it("logs a refused quit and still closes", async () => {
    const warn = vi.spyOn(log, "warn");
    const s = await session(true);
    await launchDesktopApp(s.handle, APP, approve);
    s.helper.refuse("quit", "desktop-stopped", "stopped");
    await expect(s.handle.close()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      "desktop: quit on close skipped",
      expect.objectContaining({ app: APP, pid: 900 }),
    );
    expect(s.helper.methods().at(-1)).toBe("close");
    expect(s.leases.holder(900)).toBeUndefined();
    warn.mockRestore();
  });

  it("waits for a launch still in flight, and refuses a later one", async () => {
    const s = await session(true);
    const launching = launchDesktopApp(s.handle, APP, approve);
    const closing = s.handle.close();
    await Promise.all([launching, closing]);
    expect(quits(s.helper)).toEqual([{ identity: APP, pid: 900 }]);
    await expect(launchDesktopApp(s.handle, APP, approve)).rejects.toThrow(/session is closing/);
  });

  it("gives up on a helper that never answers the quit", async () => {
    vi.useFakeTimers();
    try {
      const s = await session(true);
      await launchDesktopApp(s.handle, APP, approve);
      s.helper.never("quit");
      const closing = s.handle.close();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(closing).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("desktop_app_launch reads the live policy again before it launches", () => {
  const NOTES = "com.example.notes";

  it.each([
    ["a standing allow that ended", [], "desktop-app-needs-person"],
    ["a new ban", [NOTES], "desktop-app-permabanned"],
  ])("refuses on %s during the signer check", async (_label, banned, code) => {
    const desktop = defaultDesktop();
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: true, screenRecording: true };
    desktop.apps = [{ identity: NOTES, pid: 100, name: "Notes", frontmost: true }];
    const made = fakeHelper(desktop);
    const runtime = new DesktopPolicyRuntime();
    let change = false;
    const macHandle = await launchDesktopSession(
      "macos-app",
      { sessionId: "live", desktopApp: { id: NOTES } },
      {
        env: {
          BROWX_DESKTOP_APPS: NOTES,
          BROWX_DESKTOP_APPS_SOURCE: NOTES,
          BROWX_DESKTOP_APPS_TEAMS: `${NOTES}=apple`,
        },
        hostPlatform: "darwin",
        leases: new DesktopLeaseTable(),
        connect: async () => new DesktopHelperClient(made.transport),
        operator: {
          ask: vi.fn(async () => ({ decision: "deny" as const })),
          connected: () => true,
          desktopPromptV2: () => true,
          sendDesktopOpenNotice: () => undefined,
          close: () => undefined,
        },
        runtime,
        verifySigner: async () => {
          if (change)
            runtime.replaceLiveLists(
              "macos",
              [],
              banned.map((id) => parseIdentity("macos", id)),
            );
          return { ok: true };
        },
      },
    );
    change = true;
    await expect(launchDesktopApp(macHandle, NOTES, approve)).rejects.toMatchObject({ code });
    expect(made.helper.methods()).not.toContain("launch");
    expect(approve).not.toHaveBeenCalled();
    await macHandle.close();
  });
});
