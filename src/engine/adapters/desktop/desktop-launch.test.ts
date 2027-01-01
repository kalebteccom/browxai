// The desktop session open order (RFC 0016 sections 2 and 8), driven step by
// step against the fake helper. Each refusal is the cheapest one that applies,
// and nothing reaches the helper until policy has said yes.

import { describe, expect, it, vi } from "vitest";
import { log } from "../../../util/logging.js";
import { OPERATOR_DOWNGRADED } from "../../../helper/operator-protocol.js";
import type { DesktopDriver, DesktopEngineKind } from "../../desktop-types.js";
import { DesktopHelperClient } from "./desktop-client.js";
import { desktopIdentityKey, parseIdentity } from "./desktop-identity.js";
import { DesktopLeaseTable } from "./desktop-lease.js";
import { DesktopLaunchLedger } from "./desktop-quit-on-close.js";
import { DesktopPolicyRuntime } from "./desktop-prompt-cooldown.js";
import { launchDesktopSession, missingHelper, type DesktopLaunchDeps } from "./desktop-launch.js";
import { defaultDesktop, fakeHelper, type FakeDesktop } from "./__fixtures__/fake-helper.js";

const LINUX_ENV = { BROWX_DESKTOP_APPS: "exe:/usr/bin/fixture-app" };

/** A connector that counts its calls and hands out a client over a fresh fake. */
function connector(desktop?: FakeDesktop) {
  const made = fakeHelper(desktop);
  const connect = vi.fn(async (_kind: DesktopEngineKind): Promise<DesktopDriver> => {
    return new DesktopHelperClient(made.transport);
  });
  return { connect, helper: made.helper };
}

function deps(over: Partial<DesktopLaunchDeps> = {}): DesktopLaunchDeps {
  return { env: LINUX_ENV, hostPlatform: "linux", leases: new DesktopLeaseTable(), ...over };
}

describe("step 1: the OS", () => {
  it.each([
    ["macos-app", "linux", /^macos-app-os-unsupported: .*macOS apps.*runs on Linux/],
    ["windows-app", "darwin", /^windows-app-os-unsupported: .*runs on macOS/],
    ["linux-app", "win32", /^linux-app-os-unsupported: .*runs on Windows/],
    ["linux-app", "freebsd", /^linux-app-os-unsupported: .*runs on freebsd/],
  ] as const)("%s on %s refuses before anything else", async (kind, host, pattern) => {
    const { connect } = connector();
    await expect(
      launchDesktopSession(
        kind,
        { launchMode: "incognito" },
        deps({ env: {}, hostPlatform: host, connect }),
      ),
    ).rejects.toThrow(pattern);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("step 2: the mode", () => {
  it("incognito and attached refuse", async () => {
    await expect(
      launchDesktopSession("linux-app", { launchMode: "incognito" }, deps()),
    ).rejects.toThrow(/^linux-app-incognito-not-supported: /);
    await expect(launchDesktopSession("linux-app", { launchMode: "byob" }, deps())).rejects.toThrow(
      /^linux-app-attach-not-supported: /,
    );
  });
});

describe("steps 3 to 6: settings, allowlist, target, app policy", () => {
  it("a bad setting refuses before the allowlist is consulted", async () => {
    const { connect } = connector();
    await expect(
      launchDesktopSession(
        "linux-app",
        {},
        deps({ env: { BROWX_DESKTOP_MAX_INPUTS: "many" }, connect }),
      ),
    ).rejects.toThrow(/^desktop-setting-invalid: /);
    expect(connect).not.toHaveBeenCalled();
  });

  it("an unset allowlist refuses with desktop-app-not-allowlisted", async () => {
    const { connect } = connector();
    await expect(launchDesktopSession("linux-app", {}, deps({ env: {}, connect }))).rejects.toThrow(
      /^desktop-app-not-allowlisted: /,
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("an entry that does not parse refuses the whole list", async () => {
    await expect(
      launchDesktopSession(
        "linux-app",
        {},
        deps({ env: { BROWX_DESKTOP_APPS: "exe:/usr/bin/a,/usr/bin/b" } }),
      ),
    ).rejects.toThrow(/^desktop-app-list-invalid: /);
  });

  it("several apps and no BROWX_DESKTOP_APP refuses", async () => {
    await expect(
      launchDesktopSession(
        "linux-app",
        {},
        deps({ env: { BROWX_DESKTOP_APPS: "exe:/usr/bin/a,exe:/usr/bin/b" } }),
      ),
    ).rejects.toThrow(/^desktop-app-no-target: /);
  });

  it("a listed high-reach app asks a person, and a refusal opens nothing", async () => {
    const { connect } = connector();
    const confirm = vi.fn(async () => ({ ok: false, reason: "human-declined", asked: true }));
    await expect(
      launchDesktopSession(
        "linux-app",
        {},
        deps({ env: { BROWX_DESKTOP_APPS: "exe:/usr/bin/konsole" }, connect, confirm }),
      ),
    ).rejects.toThrow(/^desktop-app-needs-person: human-declined/);
    expect(confirm).toHaveBeenCalledWith(
      "exe:/usr/bin/konsole",
      expect.stringContaining("high-reach"),
      { sessionId: "default", category: "terminal" },
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it("with no operator channel the refusal is the same text, word for word", async () => {
    const opened = launchDesktopSession(
      "linux-app",
      { sessionId: "s1" },
      deps({ env: { BROWX_DESKTOP_APPS: "exe:/usr/bin/konsole" }, operator: null }),
    );
    const err = await opened.then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toBe(
      'desktop-app-needs-person: native_desktop_app: "exe:/usr/bin/konsole" is on the built-in ' +
        "high-reach list (terminal), so every session open asks a person, so open_session on the " +
        "desktop needs a person's approval, and this session has no human channel to ask on. " +
        'Ask the operator to list "exe:/usr/bin/konsole" in BROWX_DESKTOP_APPS if the agent ' +
        "should reach it. An app on the built-in high-reach list still asks a person at every " +
        "session open.",
    );
  });

  it("with an operator channel the open asks there, and an approval opens the session", async () => {
    const { connect } = connector(
      defaultDesktop({
        apps: [{ identity: "exe:/usr/bin/konsole", pid: 100, name: "Konsole", frontmost: true }],
      }),
    );
    const asks: unknown[] = [];
    const operator = {
      ask: vi.fn(async (req: unknown) => {
        asks.push(req);
        return { decision: "approve" as const };
      }),
      close: () => undefined,
    };
    const handle = await launchDesktopSession(
      "linux-app",
      { sessionId: "s1" },
      deps({ env: { BROWX_DESKTOP_APPS: "exe:/usr/bin/konsole" }, connect, operator }),
    );
    expect(handle.target.identity).toBe("exe:/usr/bin/konsole");
    expect(asks).toEqual([
      expect.objectContaining({
        session: "s1",
        timeoutMs: 90_000,
        prompt: expect.objectContaining({
          scope: "native_desktop_app",
          tool: "open_session",
          app: "exe:/usr/bin/konsole",
          category: "terminal",
        }),
      }),
    ]);
    await handle.close();
  });

  it("with no channel at open, the real hook decides the wording", async () => {
    const without = launchDesktopSession(
      "linux-app",
      {},
      deps({
        env: {
          BROWX_DESKTOP_APPS: "exe:/usr/bin/konsole",
          BROWX_CONFIRM_REQUIRED: "byob_action",
        },
      }),
    );
    await expect(without).rejects.toThrow(/native_desktop_app is not in BROWX_CONFIRM_REQUIRED/);
    const withHook = launchDesktopSession(
      "linux-app",
      {},
      deps({ env: { BROWX_DESKTOP_APPS: "exe:/usr/bin/konsole" } }),
    );
    await expect(withHook).rejects.toThrow(/no human channel to ask on/);
  });
});

describe("step 6: Browxai itself", () => {
  it.each(["com.kalebtec.browxai", "com.kalebtec.browxai.desktop-helper"])(
    "a listed %s refuses with desktop-app-self before the helper is reached",
    async (self) => {
      const desktop = defaultDesktop({
        apps: [{ identity: self, pid: 7, name: "Browxai", frontmost: true }],
      });
      desktop.hello.platform = "macos";
      const { connect } = connector(desktop);
      const confirm = vi.fn(async () => ({ ok: true, reason: "approved", asked: true }));
      await expect(
        launchDesktopSession(
          "macos-app",
          {},
          deps({ env: { BROWX_DESKTOP_APPS: self }, hostPlatform: "darwin", connect, confirm }),
        ),
      ).rejects.toThrow(/^desktop-app-self: /);
      expect(confirm).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    },
  );
});

describe("step 3a: the built-in block list", () => {
  it("a listed System Settings refuses before any prompt and before the helper", async () => {
    const { connect } = connector();
    const confirm = vi.fn(async () => ({ ok: true, reason: "approved", asked: true }));
    const env = { BROWX_DESKTOP_APPS: "com.apple.systempreferences" };
    const open = launchDesktopSession(
      "macos-app",
      {},
      deps({ env, hostPlatform: "darwin", connect, confirm }),
    );
    await expect(open).rejects.toMatchObject({
      code: "desktop-app-permabanned",
      detail: { identity: "com.apple.systempreferences", list: "built-in", listed: true },
    });
    await expect(open).rejects.toThrow(/System Settings\. .*BROWX_DESKTOP_APPS doesn't change/);
    expect(confirm).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("a blocked default target refuses before the empty allowlist does", async () => {
    const { connect } = connector();
    await expect(
      launchDesktopSession(
        "macos-app",
        {},
        deps({
          env: { BROWX_DESKTOP_APP: "com.apple.SecurityAgent" },
          hostPlatform: "darwin",
          connect,
        }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-permabanned", detail: { listed: false } });
    expect(connect).not.toHaveBeenCalled();
  });

  it("a blocked default target refuses even when another app is listed", async () => {
    await expect(
      launchDesktopSession(
        "linux-app",
        {},
        deps({
          env: {
            BROWX_DESKTOP_APPS: "exe:/usr/bin/fixture-app",
            BROWX_DESKTOP_APP: "exe:/usr/bin/lxpolkit",
          },
        }),
      ),
    ).rejects.toThrow(/^desktop-app-permabanned: /);
  });

  it("a listed Linux polkit agent refuses with no prompt", async () => {
    const confirm = vi.fn(async () => ({ ok: true, reason: "approved", asked: true }));
    await expect(
      launchDesktopSession(
        "linux-app",
        {},
        deps({
          env: { BROWX_DESKTOP_APPS: "exe:/usr/libexec/polkit-gnome-authentication-agent-1" },
          confirm,
        }),
      ),
    ).rejects.toThrow(/^desktop-app-permabanned: /);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("step 7: the helper", () => {
  it.each(["macos-app", "windows-app", "linux-app"] as const)(
    "%s refuses with <kind>-helper-missing in this build",
    async (kind) => {
      const host = { "macos-app": "darwin", "windows-app": "win32", "linux-app": "linux" }[kind];
      const env = {
        BROWX_DESKTOP_APPS: {
          "macos-app": "com.example.mail",
          "windows-app": "path:C:\\Apps\\mail.exe",
          "linux-app": "exe:/usr/bin/mail",
        }[kind],
      };
      await expect(
        launchDesktopSession(kind, {}, deps({ env, hostPlatform: host, connect: missingHelper })),
      ).rejects.toThrow(new RegExp(`^${kind}-helper-missing: `));
    },
  );

  it("a stopped helper refuses in second person with the helper.not-running code", async () => {
    const desktop = defaultDesktop();
    desktop.hello.stopped = true;
    const { connect } = connector(desktop);
    const err = await launchDesktopSession("linux-app", {}, deps({ connect, runningInApp: false }))
      .then(() => undefined)
      .catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/^desktop-stopped-by-operator: /);
    expect(err?.message).toContain("You stopped the desktop helper.");
    expect(err?.message).toContain("helper.not-running");
    expect(err?.message).not.toContain("the operator");
  });

  it("macOS without Accessibility refuses with macos-app-not-trusted and CLI guidance outside the app", async () => {
    const desktop = defaultDesktop({
      apps: [{ identity: "com.example.mail", pid: 7, name: "Mail", frontmost: true }],
    });
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: false, screenRecording: true };
    const { connect, helper } = connector(desktop);
    const err = await launchDesktopSession(
      "macos-app",
      {},
      deps({
        env: { BROWX_DESKTOP_APPS: "com.example.mail" },
        hostPlatform: "darwin",
        connect,
        runningInApp: false,
      }),
    )
      .then(() => undefined)
      .catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/^macos-app-not-trusted: /);
    expect(err?.message).toContain("System Settings");
    expect(err?.message).toContain("browxai desktop permissions");
    expect(err?.message).toContain("permission.accessibility-missing");
    expect(err?.message).not.toContain("the operator");
    // The connection is closed on the way out.
    expect(helper.methods()).toEqual(["hello", "close"]);
  });

  it("macOS without Accessibility points at Browxai, Permissions when running inside the app", async () => {
    const desktop = defaultDesktop({
      apps: [{ identity: "com.example.mail", pid: 7, name: "Mail", frontmost: true }],
    });
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: false, screenRecording: true };
    const { connect } = connector(desktop);
    const err = await launchDesktopSession(
      "macos-app",
      {},
      deps({
        env: { BROWX_DESKTOP_APPS: "com.example.mail" },
        hostPlatform: "darwin",
        connect,
        runningInApp: true,
      }),
    )
      .then(() => undefined)
      .catch((e: unknown) => e as Error);
    expect(err?.message).toMatch(/^macos-app-not-trusted: /);
    expect(err?.message).toContain(
      "Allow Accessibility for Browxai Desktop Helper in Browxai, Permissions.",
    );
    expect(err?.message).toContain("permission.accessibility-missing");
    expect(err?.message).not.toContain("the operator");
  });
});

describe("steps 8 and 9: the instance and the lease", () => {
  it("opens on the one running instance and binds the session to it", async () => {
    const { connect, helper } = connector();
    const handle = await launchDesktopSession("linux-app", { sessionId: "s1" }, deps({ connect }));
    expect(handle.engine).toBe("linux-app");
    expect(handle.platform).toBe("linux");
    expect(handle.target).toEqual({
      identity: "exe:/usr/bin/fixture-app",
      pid: 100,
      name: "Fixture",
    });
    expect(helper.methods()).toEqual(["hello", "apps"]);
    await handle.close();
    expect(helper.methods()).toEqual(["hello", "apps", "close"]);
  });

  it("refuses when the app is not running: a session never starts one unasked", async () => {
    const { connect, helper } = connector(defaultDesktop({ apps: [] }));
    await expect(launchDesktopSession("linux-app", {}, deps({ connect }))).rejects.toThrow(
      /^desktop-app-not-running: /,
    );
    expect(helper.methods()).not.toContain("launch");
  });

  it("refuses to pick among several instances", async () => {
    const app = { identity: "exe:/usr/bin/fixture-app", name: "Fixture", frontmost: false };
    const { connect } = connector(
      defaultDesktop({
        apps: [
          { ...app, pid: 1 },
          { ...app, pid: 2 },
        ],
      }),
    );
    await expect(launchDesktopSession("linux-app", {}, deps({ connect }))).rejects.toThrow(
      /^desktop-app-ambiguous: 2 instances/,
    );
  });

  it("a second session on the same pid refuses, naming the holder", async () => {
    const leases = new DesktopLeaseTable();
    const first = connector();
    await launchDesktopSession(
      "linux-app",
      { sessionId: "a" },
      deps({ connect: first.connect, leases }),
    );
    const second = connector();
    await expect(
      launchDesktopSession(
        "linux-app",
        { sessionId: "b" },
        deps({ connect: second.connect, leases }),
      ),
    ).rejects.toThrow(/^desktop-app-leased: .*session "a"/);
  });

  it("closing releases the lease and leaves an app it did not launch running", async () => {
    const leases = new DesktopLeaseTable();
    const { connect, helper } = connector();
    const handle = await launchDesktopSession(
      "linux-app",
      { sessionId: "a" },
      deps({ env: { ...LINUX_ENV, BROWX_DESKTOP_QUIT_ON_CLOSE: "1" }, connect, leases }),
    );
    await handle.close();
    expect(leases.holder(100)).toBeUndefined();
    expect(helper.methods()).not.toContain("quit");
  });

  it("refuses Linux accessibility=false with linux-app-no-accessibility and accepts not-applicable", async () => {
    const denied = defaultDesktop();
    denied.hello.platform = "linux";
    denied.hello.permissions = { accessibility: false, screenRecording: "not-applicable" };
    const first = connector(denied);
    await expect(
      launchDesktopSession(
        "linux-app",
        { sessionId: "linux-no-ax" },
        deps({ connect: first.connect }),
      ),
    ).rejects.toThrow(/^linux-app-no-accessibility: /);
    expect(first.helper.methods()).toEqual(["hello", "close"]);

    const na = defaultDesktop();
    na.hello.platform = "linux";
    na.hello.permissions = { accessibility: "not-applicable", screenRecording: "not-applicable" };
    const second = connector(na);
    const handle = await launchDesktopSession(
      "linux-app",
      { sessionId: "linux-na-ax" },
      deps({ connect: second.connect }),
    );
    await handle.close();
  });

  it("coalesces concurrent and repeated close() calls so driver.close() runs once", async () => {
    const made = fakeHelper();
    const client = new DesktopHelperClient(made.transport);
    let closeCalls = 0;
    const origClose = client.close.bind(client);
    client.close = async () => {
      closeCalls += 1;
      return origClose();
    };
    const handle = await launchDesktopSession(
      "linux-app",
      { sessionId: "close-coalesce" },
      deps({ connect: async () => client }),
    );
    const p1 = handle.close();
    const p2 = handle.close();
    expect(p1).toBe(p2);
    await Promise.all([p1, p2]);
    await handle.close();
    expect(closeCalls).toBe(1);
  });

  it("still releases lease and calls driver.close() when teardown throws", async () => {
    const leases = new DesktopLeaseTable();
    const made = fakeHelper();
    const client = new DesktopHelperClient(made.transport);
    let closeCalls = 0;
    const origClose = client.close.bind(client);
    client.close = async () => {
      closeCalls += 1;
      return origClose();
    };
    const handle = await launchDesktopSession(
      "linux-app",
      { sessionId: "close-throw" },
      deps({
        env: { ...LINUX_ENV, BROWX_DESKTOP_QUIT_ON_CLOSE: "1" },
        connect: async () => client,
        leases,
      }),
    );
    if (!(handle.launches instanceof DesktopLaunchLedger)) {
      throw new Error("expected DesktopLaunchLedger");
    }
    handle.launches.quitStarted = async () => {
      throw new Error("quit boom");
    };
    await expect(handle.close()).rejects.toThrow("quit boom");
    expect(leases.holder(100)).toBeUndefined();
    expect(closeCalls).toBe(1);
  });
});

describe("step 10: the web accessibility tree (RFC 0021 section 4)", () => {
  const ARC = "company.thebrowser.Browser";
  const MAIL = "com.example.mail";
  const TREE_SENTENCE = "turns on the app's web accessibility tree until it closes";
  const ENHANCED_SENTENCE =
    "the session also turns on the app's screen-reader mode until it closes. Other apps with " +
    "accessibility access can read more of what the app shows, and its windows may animate or " +
    "move differently.";

  /** A macOS helper that serves `ax-tree` and `ax-enhanced`, with Arc and Mail running. */
  function macDesktop(over: Partial<FakeDesktop> = {}): FakeDesktop {
    const desktop = defaultDesktop({
      apps: [
        { identity: ARC, pid: 300, name: "Arc", frontmost: true },
        { identity: MAIL, pid: 301, name: "Mail", frontmost: false },
      ],
      ...over,
    });
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: true, screenRecording: true };
    desktop.hello.features = ["ax-tree", "ax-enhanced"];
    return desktop;
  }

  function macDeps(env: NodeJS.ProcessEnv, over: Partial<DesktopLaunchDeps> = {}) {
    return deps({ env, hostPlatform: "darwin", ...over });
  }

  const approve = () => vi.fn(async () => ({ ok: true, reason: "human-approved", asked: true }));
  const arcEnv = (tree?: string, enhanced?: string): NodeJS.ProcessEnv => ({
    BROWX_DESKTOP_APPS: ARC,
    ...(tree === undefined ? {} : { BROWX_DESKTOP_AX_TREE_APPS: tree }),
    ...(enhanced === undefined ? {} : { BROWX_DESKTOP_AX_ENHANCED_APPS: enhanced }),
  });

  it("turns the tree on after the lease claim, and restores it on close before the lease goes", async () => {
    const leases = new DesktopLeaseTable();
    const made = fakeHelper(macDesktop());
    const client = new DesktopHelperClient(made.transport);
    const holders: Array<string | undefined> = [];
    const enable = client.axTreeEnable.bind(client);
    client.axTreeEnable = async (pid) => {
      holders.push(leases.holder(pid));
      return enable(pid);
    };
    const restore = client.axTreeRestore.bind(client);
    client.axTreeRestore = async (pid) => {
      holders.push(leases.holder(pid));
      return restore(pid);
    };
    const handle = await launchDesktopSession(
      "macos-app",
      { sessionId: "arc" },
      macDeps(arcEnv(ARC), { connect: async () => client, confirm: approve(), leases }),
    );
    expect(made.helper.methods()).toEqual(["hello", "apps", "axTreeEnable"]);
    expect(made.helper.calls[2]?.params).toEqual({ pid: 300 });
    expect(handle.openWarnings).toEqual([]);
    await handle.close();
    expect(made.helper.methods()).toEqual([
      "hello",
      "apps",
      "axTreeEnable",
      "axTreeRestore",
      "close",
    ]);
    expect(made.helper.calls[3]?.params).toEqual({ pid: 300 });
    // Held at enable and still held at restore; released after.
    expect(holders).toEqual(["arc", "arc"]);
    expect(leases.holder(300)).toBeUndefined();
  });

  it("an enable the helper refuses fails the open, restores, releases the lease and closes", async () => {
    const leases = new DesktopLeaseTable();
    const { connect, helper } = connector(macDesktop());
    helper.refuse("axTreeEnable", "desktop-stopped-by-operator", "the operator stopped the helper");
    await expect(
      launchDesktopSession(
        "macos-app",
        { sessionId: "arc" },
        macDeps(arcEnv(ARC), { connect, confirm: approve(), leases }),
      ),
    ).rejects.toThrow(/^desktop-stopped-by-operator: /);
    expect(helper.methods()).toEqual(["hello", "apps", "axTreeEnable", "axTreeRestore", "close"]);
    expect(leases.holder(300)).toBeUndefined();
  });

  it("an enable that never answers fails the open and still asks for a restore", async () => {
    vi.useFakeTimers();
    try {
      const leases = new DesktopLeaseTable();
      const made = fakeHelper(macDesktop());
      made.helper.never("axTreeEnable");
      const client = new DesktopHelperClient(made.transport, { timeoutMs: 50 });
      const opened = launchDesktopSession(
        "macos-app",
        { sessionId: "arc" },
        macDeps(arcEnv(ARC), { connect: async () => client, confirm: approve(), leases }),
      ).catch((e: unknown) => e as Error);
      await vi.advanceTimersByTimeAsync(200);
      expect((await opened) as Error).toMatchObject({ code: "desktop-helper-timeout" });
      expect(made.helper.methods()).toContain("axTreeRestore");
      expect(leases.holder(300)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tree that was already on is left alone: no restore at close", async () => {
    const { connect, helper } = connector(macDesktop({ axTree: "already-on" }));
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([]);
    await handle.close();
    expect(helper.methods()).toEqual(["hello", "apps", "axTreeEnable", "close"]);
  });

  it("an app without the attribute opens with a warning and nothing to restore", async () => {
    const { connect, helper } = connector(macDesktop({ axTree: "unsupported" }));
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([
      expect.stringMatching(
        /^BROWX_DESKTOP_AX_TREE_APPS lists "company\.thebrowser\.Browser", but the app has no web accessibility tree switch/,
      ),
    ]);
    await handle.close();
    expect(helper.methods()).not.toContain("axTreeRestore");
  });

  it("a helper without the ax-tree feature is never asked, and the session warns", async () => {
    const desktop = macDesktop();
    delete desktop.hello.features;
    const { connect, helper } = connector(desktop);
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([
      expect.stringMatching(/this desktop helper cannot turn on/),
    ]);
    await handle.close();
    expect(helper.methods()).toEqual(["hello", "apps", "close"]);
  });

  it("an app off BROWX_DESKTOP_AX_TREE_APPS is never touched", async () => {
    const env = { BROWX_DESKTOP_APPS: `${ARC},${MAIL}`, BROWX_DESKTOP_APP: MAIL };
    const { connect, helper } = connector(macDesktop());
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps({ ...env, BROWX_DESKTOP_AX_TREE_APPS: ARC }, { connect }),
    );
    await handle.close();
    expect(helper.methods()).toEqual(["hello", "apps", "close"]);
  });

  it("a listed app that is not high-reach opens without a prompt and gets the tree", async () => {
    const env = { BROWX_DESKTOP_APPS: MAIL, BROWX_DESKTOP_AX_TREE_APPS: MAIL };
    const { connect, helper } = connector(macDesktop());
    const confirm = approve();
    const handle = await launchDesktopSession("macos-app", {}, macDeps(env, { connect, confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(helper.calls.find((c) => c.method === "axTreeEnable")?.params).toEqual({ pid: 301 });
    await handle.close();
  });

  it.each([
    [
      "an entry that does not parse",
      "company.thebrowser.Browser,not a bundle",
      /^desktop-app-list-invalid: /,
    ],
    ["an entry off BROWX_DESKTOP_APPS", "com.google.Chrome", /^desktop-setting-invalid: /],
  ])("%s refuses the session before anyone is asked", async (_label, tree, pattern) => {
    const { connect } = connector(macDesktop());
    const confirm = approve();
    await expect(
      launchDesktopSession("macos-app", {}, macDeps(arcEnv(tree), { connect, confirm })),
    ).rejects.toThrow(pattern);
    expect(confirm).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ["on both lists", arcEnv(ARC), true],
    ["on BROWX_DESKTOP_APPS only", arcEnv(), false],
  ])("the high-reach prompt for an app %s", async (_label, env, named) => {
    const { connect } = connector(macDesktop());
    const confirm = approve();
    const handle = await launchDesktopSession("macos-app", {}, macDeps(env, { connect, confirm }));
    const why = (confirm.mock.calls[0] as unknown as [string, string])[1];
    expect(why).toMatch(
      /^on the built-in high-reach list \(browser\), so every session open asks a person/,
    );
    expect(why.includes(TREE_SENTENCE)).toBe(named);
    expect(why.includes("background Accessibility input")).toBe(false);
    await handle.close();
  });

  it("a declined prompt for a tree app opens nothing and turns nothing on", async () => {
    const { connect } = connector(macDesktop());
    const confirm = vi.fn(async () => ({ ok: false, reason: "human-declined", asked: true }));
    await expect(
      launchDesktopSession("macos-app", {}, macDeps(arcEnv(ARC), { connect, confirm })),
    ).rejects.toThrow(/^desktop-app-needs-person: human-declined/);
    expect(connect).not.toHaveBeenCalled();
  });

  it("with no operator channel a tree app still refuses with desktop-app-needs-person", async () => {
    const { connect } = connector(macDesktop());
    const err = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC), { connect, operator: null }),
    ).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/^desktop-app-needs-person: native_desktop_app: /);
    expect(err?.message).toContain(TREE_SENTENCE);
    expect(err?.message).toContain("no human channel to ask on");
    expect(connect).not.toHaveBeenCalled();
  });

  it("enables AXEnhancedUserInterface after AXManualAccessibility and restores in reverse order", async () => {
    const leases = new DesktopLeaseTable();
    const { connect, helper } = connector(macDesktop());
    const handle = await launchDesktopSession(
      "macos-app",
      { sessionId: "arc" },
      macDeps(arcEnv(ARC, ARC), { connect, confirm: approve(), leases }),
    );
    expect(helper.methods()).toEqual(["hello", "apps", "axTreeEnable", "axEnhancedEnable"]);
    expect(helper.calls[2]?.params).toEqual({ pid: 300 });
    expect(helper.calls[3]?.params).toEqual({ pid: 300 });
    expect(handle.openWarnings).toEqual([]);
    await handle.close();
    expect(helper.methods()).toEqual([
      "hello",
      "apps",
      "axTreeEnable",
      "axEnhancedEnable",
      "axEnhancedRestore",
      "axTreeRestore",
      "close",
    ]);
    expect(leases.holder(300)).toBeUndefined();
  });

  it("a failed axEnhancedEnable restores both enhanced and manual tree, releases lease and closes", async () => {
    const leases = new DesktopLeaseTable();
    const { connect, helper } = connector(macDesktop());
    helper.refuse(
      "axEnhancedEnable",
      "desktop-action-failed",
      "setting AXEnhancedUserInterface failed",
    );
    await expect(
      launchDesktopSession(
        "macos-app",
        { sessionId: "arc" },
        macDeps(arcEnv(ARC, ARC), { connect, confirm: approve(), leases }),
      ),
    ).rejects.toThrow(/^desktop-action-failed: /);
    expect(helper.methods()).toEqual([
      "hello",
      "apps",
      "axTreeEnable",
      "axEnhancedEnable",
      "axEnhancedRestore",
      "axTreeRestore",
      "close",
    ]);
    expect(leases.holder(300)).toBeUndefined();
  });

  it("an already-on AXEnhancedUserInterface is left alone on close while manual tree restores", async () => {
    const { connect, helper } = connector(macDesktop({ axEnhanced: "already-on" }));
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC, ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([]);
    await handle.close();
    expect(helper.methods()).toEqual([
      "hello",
      "apps",
      "axTreeEnable",
      "axEnhancedEnable",
      "axTreeRestore",
      "close",
    ]);
  });

  it("an unsupported AXEnhancedUserInterface warns and skips enhanced restore", async () => {
    const { connect, helper } = connector(macDesktop({ axEnhanced: "unsupported" }));
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC, ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([
      expect.stringMatching(
        /^BROWX_DESKTOP_AX_ENHANCED_APPS lists "company\.thebrowser\.Browser", but the app does not support screen-reader accessibility mode/,
      ),
    ]);
    await handle.close();
    expect(helper.methods()).not.toContain("axEnhancedRestore");
    expect(helper.methods()).toContain("axTreeRestore");
  });

  it("a voiceover-skipped AXEnhancedUserInterface warns and skips enhanced restore", async () => {
    const { connect, helper } = connector(macDesktop({ axEnhanced: "voiceover-skipped" }));
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC, ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([
      expect.stringMatching(
        /^BROWX_DESKTOP_AX_ENHANCED_APPS lists "company\.thebrowser\.Browser", but screen-reader mode was not turned on because VoiceOver is running or its status could not be checked/,
      ),
    ]);
    await handle.close();
    expect(helper.methods()).not.toContain("axEnhancedRestore");
    expect(helper.methods()).toContain("axTreeRestore");
  });

  it("an older helper listing only ax-tree warns on enhanced and never calls axEnhancedEnable", async () => {
    const desktop = macDesktop();
    desktop.hello.features = ["ax-tree"];
    const { connect, helper } = connector(desktop);
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC, ARC), { connect, confirm: approve() }),
    );
    expect(handle.openWarnings).toEqual([
      expect.stringMatching(
        /^BROWX_DESKTOP_AX_ENHANCED_APPS lists "company\.thebrowser\.Browser", but this desktop helper cannot turn on screen-reader accessibility mode/,
      ),
    ]);
    await handle.close();
    expect(helper.methods()).toEqual(["hello", "apps", "axTreeEnable", "axTreeRestore", "close"]);
  });

  it("BROWX_DESKTOP_AX_ENHANCED_APPS without BROWX_DESKTOP_AX_TREE_APPS refuses before prompt", async () => {
    const { connect } = connector(macDesktop());
    const confirm = approve();
    await expect(
      launchDesktopSession("macos-app", {}, macDeps(arcEnv(undefined, ARC), { connect, confirm })),
    ).rejects.toThrow(/^desktop-setting-invalid: BROWX_DESKTOP_AX_ENHANCED_APPS/);
    expect(confirm).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("the high-reach prompt names screen-reader accessibility mode when enhanced is set", async () => {
    const { connect } = connector(macDesktop());
    const confirm = approve();
    const handle = await launchDesktopSession(
      "macos-app",
      {},
      macDeps(arcEnv(ARC, ARC), { connect, confirm }),
    );
    const why = (confirm.mock.calls[0] as unknown as [string, string])[1];
    expect(why).toContain(TREE_SENTENCE);
    expect(why).toContain(ENHANCED_SENTENCE);
    await handle.close();
  });

  it("a silent non-high-reach open with enhanced mode logs axEnhanced and prompted false", async () => {
    const env = {
      BROWX_DESKTOP_APPS: MAIL,
      BROWX_DESKTOP_AX_TREE_APPS: MAIL,
      BROWX_DESKTOP_AX_ENHANCED_APPS: MAIL,
    };
    const { connect, helper } = connector(macDesktop());
    const confirm = approve();
    const infoSpy = vi.spyOn(log, "info");
    try {
      const handle = await launchDesktopSession(
        "macos-app",
        {},
        macDeps(env, { connect, confirm }),
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(helper.methods()).toEqual(["hello", "apps", "axTreeEnable", "axEnhancedEnable"]);
      expect(infoSpy).toHaveBeenCalledWith("session.desktop: attached", {
        engine: "macos-app",
        app: MAIL,
        pid: 301,
        axTree: true,
        axEnhanced: true,
        prompted: false,
      });
      await handle.close();
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe("RFC 0025 P3: permaban, verdict table v2, remember, expiry and cooldown", () => {
  const NOTES = "com.example.notes";
  const BANK = "com.example.bank";
  const ARC = "company.thebrowser.Browser";

  function macDesktop() {
    const desktop = defaultDesktop({
      apps: [
        { identity: NOTES, pid: 401, name: "Notes", frontmost: true },
        { identity: BANK, pid: 402, name: "Bank", frontmost: false },
        { identity: ARC, pid: 403, name: "Arc", frontmost: false },
      ],
    });
    desktop.hello.platform = "macos";
    desktop.hello.permissions = { accessibility: true, screenRecording: true };
    return desktop;
  }

  function v2Operator(
    answer: () => Promise<{ decision: "approve" | "deny"; remember?: "saved" | "failed" }>,
    v2 = true,
  ) {
    const asks: unknown[] = [];
    return {
      asks,
      ask: vi.fn(async (req: unknown) => {
        asks.push(req);
        return answer();
      }),
      connected: () => true,
      desktopPromptV2: () => v2,
      close: () => undefined,
    };
  }

  it("BROWX_DESKTOP_PERMABAN overrides BROWX_DESKTOP_APPS and refuses with no prompt", async () => {
    const { connect } = connector(macDesktop());
    const confirm = vi.fn(async () => ({ ok: true, reason: "human-approved", asked: true }));
    const open = launchDesktopSession(
      "macos-app",
      {},
      deps({
        env: { BROWX_DESKTOP_APPS: BANK, BROWX_DESKTOP_PERMABAN: BANK },
        hostPlatform: "darwin",
        connect,
        confirm,
      }),
    );
    await expect(open).rejects.toMatchObject({
      code: "desktop-app-permabanned",
      detail: { identity: BANK, list: "person", listed: true },
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("malformed BROWX_DESKTOP_PERMABAN, SOURCE or EXPIRES fails closed with desktop-setting-invalid", async () => {
    const { connect } = connector(macDesktop());
    for (const env of [
      { BROWX_DESKTOP_APPS: NOTES, BROWX_DESKTOP_PERMABAN: "not-a-bundle" },
      { BROWX_DESKTOP_APPS: NOTES, BROWX_DESKTOP_APPS_SOURCE: BANK },
      { BROWX_DESKTOP_APPS: NOTES, BROWX_DESKTOP_APPS_EXPIRES: "com.example.notes=notanumber" },
    ]) {
      await expect(
        launchDesktopSession("macos-app", {}, deps({ env, hostPlatform: "darwin", connect })),
      ).rejects.toMatchObject({ code: "desktop-setting-invalid" });
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it("keeps pre-P5 fail-closed behavior when operator does not advertise desktopPromptV2", async () => {
    const { connect } = connector(macDesktop());
    const op = v2Operator(async () => ({ decision: "approve" }), false);
    // Empty allowlist with explicit app.id still refuses desktop-app-not-allowlisted pre-P5.
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: NOTES } },
        deps({ env: {}, hostPlatform: "darwin", connect, operator: op }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-not-allowlisted" });
    // Unlisted high-reach app still refuses desktop-app-high-reach pre-P5.
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: ARC } },
        deps({ env: { BROWX_DESKTOP_APPS: NOTES }, hostPlatform: "darwin", connect, operator: op }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-high-reach" });
    expect(op.asks).toHaveLength(0);
    expect(connect).not.toHaveBeenCalled();
  });

  it("verdict table v2 behind desktopPromptV2: remember saved adds live allow, remember failed warns", async () => {
    const runtime = new DesktopPolicyRuntime();
    const leases = new DesktopLeaseTable();

    // 1. Open unlisted normal app with empty BROWX_DESKTOP_APPS and remember: "failed" -> opens with warning.
    const opFail = v2Operator(async () => ({ decision: "approve", remember: "failed" }), true);
    const first = connector(macDesktop());
    const h1 = await launchDesktopSession(
      "macos-app",
      { sessionId: "s1", desktopApp: { id: NOTES } },
      deps({
        env: {},
        hostPlatform: "darwin",
        connect: first.connect,
        operator: opFail,
        runtime,
        leases,
      }),
    );
    expect(opFail.asks).toHaveLength(1);
    expect(h1.openWarnings).toEqual([
      expect.stringContaining('Could not save "Always allow" for "com.example.notes"'),
    ]);
    // Approved session may quit the app it was approved for.
    expect(h1.guard.verdict("quit", NOTES)).toEqual({ kind: "allow", identity: NOTES });
    await h1.close();

    // 2. Next open still prompts because the write failed; now answer remember: "saved".
    const opSave = v2Operator(async () => ({ decision: "approve", remember: "saved" }), true);
    const second = connector(macDesktop());
    const h2 = await launchDesktopSession(
      "macos-app",
      { sessionId: "s2", desktopApp: { id: NOTES } },
      deps({
        env: {},
        hostPlatform: "darwin",
        connect: second.connect,
        operator: opSave,
        runtime,
        leases,
      }),
    );
    expect(opSave.asks).toHaveLength(1);
    expect(h2.openWarnings).toEqual([]);
    await h2.close();

    // 3. Before a live desktop-lists frame binds a signer teamId on macOS, an
    //    unbound remember:"saved" NEVER opens silently under R4 (fail-closed!).
    const opUnbound = v2Operator(async () => ({ decision: "deny" }), true);
    await expect(
      launchDesktopSession(
        "macos-app",
        { sessionId: "s3-unbound", desktopApp: { id: NOTES } },
        deps({
          env: {},
          hostPlatform: "darwin",
          connect: connector(macDesktop()).connect,
          operator: opUnbound,
          runtime,
          leases,
          verifySigner: async () => ({ ok: true }),
        }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
    expect(opUnbound.asks).toHaveLength(1);

    // 4. Once the app pushes live desktop-lists with the verified signer teamId,
    //    the next open skips the prompt!
    const notesId = parseIdentity("macos", NOTES);
    expect(
      runtime.replaceLiveLists(
        "macos",
        [notesId],
        [],
        new Map([[desktopIdentityKey(notesId), "ABCDE12345"]]),
      ),
    ).toBe(true);
    const opSkip = v2Operator(async () => ({ decision: "deny" }), true);
    const third = connector(macDesktop());
    const h3 = await launchDesktopSession(
      "macos-app",
      { sessionId: "s3", desktopApp: { id: NOTES } },
      deps({
        env: {},
        hostPlatform: "darwin",
        connect: third.connect,
        operator: opSkip,
        runtime,
        leases,
        verifySigner: async () => ({ ok: true }),
      }),
    );
    expect(opSkip.asks).toHaveLength(0);
    await h3.close();
  });

  it("refuses a concurrent second desktop prompt with desktop-app-prompt-busy", async () => {
    const runtime = new DesktopPolicyRuntime();
    let releaseFirst!: () => void;
    const firstAskStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resolveAnswer!: (v: { decision: "deny" }) => void;
    const op = {
      ask: vi.fn(
        () =>
          new Promise<{ decision: "deny" }>((resolve) => {
            resolveAnswer = resolve;
            releaseFirst();
          }),
      ),
      connected: () => true,
      desktopPromptV2: () => true,
      close: () => undefined,
    };

    const p1 = launchDesktopSession(
      "macos-app",
      { desktopApp: { id: NOTES } },
      deps({ env: {}, hostPlatform: "darwin", operator: op, runtime }),
    );
    await firstAskStarted;

    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: ARC } },
        deps({ env: {}, hostPlatform: "darwin", operator: op, runtime }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-prompt-busy" });

    resolveAnswer({ decision: "deny" });
    await expect(p1).rejects.toMatchObject({ code: "desktop-app-needs-person" });
  });

  it("engages desktop-app-prompt-cooldown after 3 denials within 10 minutes with no prompt", async () => {
    let now = 1_000_000;
    const runtime = new DesktopPolicyRuntime(() => now);
    const op = v2Operator(async () => ({ decision: "deny" }), true);

    for (let i = 0; i < 3; i++) {
      now += 10_000;
      await expect(
        launchDesktopSession(
          "macos-app",
          { desktopApp: { id: NOTES } },
          deps({ env: {}, hostPlatform: "darwin", operator: op, runtime, now: () => now }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
    }
    expect(op.asks).toHaveLength(3);

    // 4th attempt is refused immediately with desktop-app-prompt-cooldown and does not ask the operator.
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: NOTES } },
        deps({ env: {}, hostPlatform: "darwin", operator: op, runtime, now: () => now }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-prompt-cooldown" });
    expect(op.asks).toHaveLength(3);
  });

  it("enforces high-reach file allow expiry and writes an audit line on R5 allow", async () => {
    let now = 1_700_000_000_000;
    const env = {
      BROWX_DESKTOP_APPS: ARC,
      BROWX_DESKTOP_APPS_SOURCE: ARC,
      BROWX_DESKTOP_APPS_TEAMS: `${ARC}=ABCDE12345`,
      BROWX_DESKTOP_APPS_EXPIRES: `${ARC}=1700000100`,
    };
    const op = v2Operator(async () => ({ decision: "deny" }), true);
    const infoSpy = vi.spyOn(log, "info");
    try {
      const { connect } = connector(macDesktop());
      const handle = await launchDesktopSession(
        "macos-app",
        {},
        deps({
          env,
          hostPlatform: "darwin",
          connect,
          operator: op,
          now: () => now,
          highReachAlwaysAllow: true,
          verifySigner: async () => ({ ok: true }),
        }),
      );
      expect(op.asks).toHaveLength(0);
      expect(infoSpy).toHaveBeenCalledWith(`desktop open ${ARC} via always-allow (browser)`);
      await handle.close();

      // Advance past expiry: must prompt again (and here op denies).
      now = 1_700_000_100_000;
      await expect(
        launchDesktopSession(
          "macos-app",
          {},
          deps({
            env,
            hostPlatform: "darwin",
            connect,
            operator: op,
            now: () => now,
            highReachAlwaysAllow: true,
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
      expect(op.asks).toHaveLength(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("re-checks operator.desktopPromptV2() dynamically and falls back to fail-closed on downgrade", async () => {
    let v2 = true;
    const op = {
      ask: vi.fn(async () => ({ decision: "approve" as const })),
      connected: () => true,
      desktopPromptV2: () => v2,
      close: () => undefined,
    };
    const { connect } = connector(macDesktop());
    const handle = await launchDesktopSession(
      "macos-app",
      { desktopApp: { id: NOTES } },
      deps({ env: { BROWX_DESKTOP_APPS: NOTES }, hostPlatform: "darwin", connect, operator: op }),
    );
    try {
      // While v2 is active: unlisted high-reach prompts (R8), unlisted normal offers rememberable (R9).
      expect(handle.guard.verdict("launch", ARC)).toMatchObject({
        kind: "confirm",
        category: "browser",
      });
      expect(handle.guard.verdict("launch", BANK)).toMatchObject({
        kind: "confirm",
        rememberable: true,
      });

      // Operator channel reconnects downgraded without desktop-prompt-v2: immediately fail-closed.
      v2 = false;
      expect(handle.guard.verdict("launch", ARC)).toMatchObject({
        kind: "refuse",
        code: "desktop-app-high-reach",
      });
      const bankVerdict = handle.guard.verdict("launch", BANK);
      expect(bankVerdict.kind).toBe("confirm");
      expect(bankVerdict.kind === "confirm" && bankVerdict.rememberable).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it("reconnect downgrade (OPERATOR_DOWNGRADED) aborts open without counting toward cooldown", async () => {
    let now = 2_000_000;
    const runtime = new DesktopPolicyRuntime(() => now);
    const recordDenialSpy = vi.spyOn(runtime.cooldown, "recordDenial");
    const op = {
      ask: vi.fn(async () => {
        throw new Error(OPERATOR_DOWNGRADED);
      }),
      connected: () => true,
      desktopPromptV2: () => true,
      close: () => undefined,
    };

    // 3 reconnect downgrades within 10 minutes must all abort with desktop-app-needs-person
    // without calling recordDenial or engaging desktop-app-prompt-cooldown.
    for (let i = 0; i < 3; i++) {
      now += 10_000;
      await expect(
        launchDesktopSession(
          "macos-app",
          { desktopApp: { id: NOTES } },
          deps({ env: {}, hostPlatform: "darwin", operator: op, runtime, now: () => now }),
        ),
      ).rejects.toThrow(/^desktop-app-needs-person: .*reconnected without owner-authenticated/);
    }
    expect(recordDenialSpy).not.toHaveBeenCalled();

    // A 4th open still reaches the operator prompt (never locked out by cooldown).
    await expect(
      launchDesktopSession(
        "macos-app",
        { desktopApp: { id: NOTES } },
        deps({ env: {}, hostPlatform: "darwin", operator: op, runtime, now: () => now }),
      ),
    ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
    expect(op.ask).toHaveBeenCalledTimes(4);
    expect(recordDenialSpy).not.toHaveBeenCalled();
  });

  it("P8 default R5 opens high-reach saved allow with allowHighReach signer check, audit line, and passive notice", async () => {
    const notices: Array<{ app: string; via: string }> = [];
    const verifyCalls: Array<{
      bundleId: string;
      expectedTeamId: string;
      pid?: number;
      allowHighReach?: boolean;
    }> = [];
    const op = {
      ...v2Operator(async () => ({ decision: "deny" }), true),
      sendDesktopOpenNotice: (notice: { app: string; via: string }) => {
        notices.push(notice);
      },
    };
    const infoSpy = vi.spyOn(log, "info");
    try {
      const { connect } = connector(macDesktop());
      const handle = await launchDesktopSession(
        "macos-app",
        { desktopApp: { id: ARC } },
        deps({
          env: {
            BROWX_DESKTOP_APPS: `${ARC},${NOTES}`,
            BROWX_DESKTOP_APPS_SOURCE: `${ARC},${NOTES}`,
            BROWX_DESKTOP_APPS_TEAMS: `${ARC}=ABCDE12345,${NOTES}=apple`,
          },
          hostPlatform: "darwin",
          connect,
          operator: op,
          verifySigner: async (req) => {
            verifyCalls.push({
              bundleId: req.bundleId,
              expectedTeamId: req.expectedTeamId,
              pid: req.pid,
              allowHighReach: req.allowHighReach,
            });
            return { ok: true };
          },
        }),
      );
      expect(op.asks).toHaveLength(0);
      expect(verifyCalls).toEqual([
        { bundleId: ARC, expectedTeamId: "ABCDE12345", pid: undefined, allowHighReach: true },
        { bundleId: ARC, expectedTeamId: "ABCDE12345", pid: 403, allowHighReach: true },
      ]);
      expect(infoSpy).toHaveBeenCalledWith(`desktop open ${ARC} via always-allow (browser)`);
      expect(notices).toEqual([{ app: ARC, via: "always-allow-high-reach" }]);
      await handle.close();

      // R4 non-high-reach open passes allowHighReach: false and does NOT emit the high-reach audit line.
      infoSpy.mockClear();
      notices.length = 0;
      verifyCalls.length = 0;
      const { connect: connectNotes } = connector(macDesktop());
      const notesHandle = await launchDesktopSession(
        "macos-app",
        { desktopApp: { id: NOTES } },
        deps({
          env: {
            BROWX_DESKTOP_APPS: `${ARC},${NOTES}`,
            BROWX_DESKTOP_APPS_SOURCE: `${ARC},${NOTES}`,
            BROWX_DESKTOP_APPS_TEAMS: `${ARC}=ABCDE12345,${NOTES}=apple`,
          },
          hostPlatform: "darwin",
          connect: connectNotes,
          operator: op,
          verifySigner: async (req) => {
            verifyCalls.push({
              bundleId: req.bundleId,
              expectedTeamId: req.expectedTeamId,
              pid: req.pid,
              allowHighReach: req.allowHighReach,
            });
            return { ok: true };
          },
        }),
      );
      expect(verifyCalls).toEqual([
        { bundleId: NOTES, expectedTeamId: "apple", pid: undefined, allowHighReach: false },
        { bundleId: NOTES, expectedTeamId: "apple", pid: 401, allowHighReach: false },
      ]);
      expect(
        infoSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("via always-allow"),
        ),
      ).toBe(false);
      expect(notices).toEqual([{ app: NOTES, via: "always-allow" }]);
      await notesHandle.close();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("P8 R5 fails closed when teamId is missing or signer verification rejects (no audit, no notice, non-rememberable prompt)", async () => {
    const notices: Array<{ app: string; via: string }> = [];
    const op = {
      ...v2Operator(async () => ({ decision: "deny" }), true),
      sendDesktopOpenNotice: (notice: { app: string; via: string }) => {
        notices.push(notice);
      },
    };
    const infoSpy = vi.spyOn(log, "info");
    try {
      const { connect } = connector(macDesktop());
      // Missing teamId binding: downgrades to non-rememberable prompt.
      await expect(
        launchDesktopSession(
          "macos-app",
          { desktopApp: { id: ARC } },
          deps({
            env: {
              BROWX_DESKTOP_APPS: ARC,
              BROWX_DESKTOP_APPS_SOURCE: ARC,
            },
            hostPlatform: "darwin",
            connect,
            operator: op,
            verifySigner: async () => ({ ok: true }),
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
      expect(op.asks).toHaveLength(1);
      expect(
        (op.asks[0] as { prompt?: { rememberable?: boolean } } | undefined)?.prompt?.rememberable,
      ).toBeFalsy();
      expect(notices).toEqual([]);
      expect(
        infoSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("via always-allow"),
        ),
      ).toBe(false);

      // Wrong team / unsigned rejection: downgrades to non-rememberable prompt.
      op.asks.length = 0;
      await expect(
        launchDesktopSession(
          "macos-app",
          { desktopApp: { id: ARC } },
          deps({
            env: {
              BROWX_DESKTOP_APPS: ARC,
              BROWX_DESKTOP_APPS_SOURCE: ARC,
              BROWX_DESKTOP_APPS_TEAMS: `${ARC}=ABCDE12345`,
            },
            hostPlatform: "darwin",
            connect,
            operator: op,
            verifySigner: async () => ({ ok: false, reason: "signer-mismatch" }),
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
      expect(op.asks).toHaveLength(1);
      expect(
        (op.asks[0] as { prompt?: { rememberable?: boolean } } | undefined)?.prompt?.rememberable,
      ).toBeFalsy();
      expect(notices).toEqual([]);
      expect(
        infoSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("via always-allow"),
        ),
      ).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("P8 R5 refuses desktop-app-needs-person without an authenticated desktop-prompt-v2 app channel (no channel, pre-v2, and non-macOS)", async () => {
    const { connect } = connector(macDesktop());
    const infoSpy = vi.spyOn(log, "info");
    try {
      // (a) macOS with BROWX_DESKTOP_APPS + _SOURCE + _TEAMS set in env, NO operator channel -> refused!
      await expect(
        launchDesktopSession(
          "macos-app",
          { desktopApp: { id: ARC } },
          deps({
            env: {
              BROWX_DESKTOP_APPS: ARC,
              BROWX_DESKTOP_APPS_SOURCE: ARC,
              BROWX_DESKTOP_APPS_TEAMS: `${ARC}=ABCDE12345`,
            },
            hostPlatform: "darwin",
            connect,
            operator: null,
            verifySigner: async () => ({ ok: true }),
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });

      // (b) macOS with pre-v2 app channel (desktopPromptV2() === false) -> never silent R5!
      const preV2Op = v2Operator(async () => ({ decision: "approve" }), false);
      await expect(
        launchDesktopSession(
          "macos-app",
          { desktopApp: { id: ARC } },
          deps({
            env: {
              BROWX_DESKTOP_APPS: ARC,
              BROWX_DESKTOP_APPS_SOURCE: ARC,
              BROWX_DESKTOP_APPS_TEAMS: `${ARC}=ABCDE12345`,
            },
            hostPlatform: "darwin",
            connect,
            operator: preV2Op,
            verifySigner: async () => ({ ok: true }),
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });
      expect(preV2Op.asks).toHaveLength(0);

      // (c) Non-macOS (Linux & Windows) with BROWX_DESKTOP_APPS_SOURCE set in env and NO channel -> refused!
      const linuxTerm = "exe:/usr/bin/konsole";
      await expect(
        launchDesktopSession(
          "linux-app",
          { desktopApp: { id: linuxTerm } },
          deps({
            env: {
              BROWX_DESKTOP_APPS: linuxTerm,
              BROWX_DESKTOP_APPS_SOURCE: linuxTerm,
            },
            hostPlatform: "linux",
            connect,
            operator: null,
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });

      const winTerm = "path:C:\\Windows\\System32\\cmd.exe";
      await expect(
        launchDesktopSession(
          "windows-app",
          { desktopApp: { id: winTerm } },
          deps({
            env: {
              BROWX_DESKTOP_APPS: winTerm,
              BROWX_DESKTOP_APPS_SOURCE: winTerm,
            },
            hostPlatform: "win32",
            connect,
            operator: null,
          }),
        ),
      ).rejects.toMatchObject({ code: "desktop-app-needs-person" });

      expect(
        infoSpy.mock.calls.some(
          ([msg]) => typeof msg === "string" && msg.includes("via always-allow"),
        ),
      ).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
