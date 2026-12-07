// The five desktop operations over a session opened against the fake helper:
// allowlist and high-reach decisions, the confirm hook, the limits, and what
// reaches the helper.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopSessionHandle } from "../engine/index.js";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { DesktopLeaseTable } from "../engine/adapters/desktop/desktop-lease.js";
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
    helper.desktop.idleMs = 0;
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
