// The extension rebuild refuses a session with no channel before it closes
// anything: Google Chrome ignores `--load-extension`, so the relaunch would come
// up without the extension, and a refusal after teardown would leave the session
// with no browser.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { describe, it, expect, vi } from "vitest";
import { z } from "zod";

const managed = vi.hoisted(() => ({
  calls: [] as unknown[],
  relaunched: null as null | Record<string, unknown>,
}));
vi.mock("../session/managed.js", () => ({
  openManagedSession: (opts: unknown) => {
    managed.calls.push(opts);
    if (managed.relaunched) return Promise.resolve(managed.relaunched);
    return Promise.reject(new Error("stop after the relaunch options"));
  },
}));
const guard = vi.hoisted(() => ({ fail: false }));
vi.mock("../session/playwright-post-wire.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session/playwright-post-wire.js")>();
  return {
    ...actual,
    installSessionEgressGuard: () =>
      guard.fail ? Promise.reject(new Error("egress-guard: could not watch")) : Promise.resolve(),
  };
});

import { rebuildPersistentForExtensions, type ExtensionRebuildDeps } from "./extensions-rebuild.js";
import { registerExtensionsTools } from "./extensions-tools.js";
import { LaunchChannelRefusal } from "../session/chromium-launch-posture.js";
import type { SessionEntry } from "../session/registry.js";
import { drainHarWarnings, newHarRecorderState, startHar, takeHarNotices } from "../page/har.js";
import { DialogPolicyState } from "../session/dialog.js";
import { PermissionPolicyState } from "../session/permission.js";
import { NotificationPolicyState } from "../session/notification.js";
import { FsPickerPolicyState } from "../session/fs-picker.js";
import { newEmulationState } from "../session/emulation.js";
import { DeviceEmulationState } from "../session/device-emu.js";
import { SecretRegistry } from "../util/secrets.js";
import { DownloadsRegistry } from "../page/downloads.js";
import "../engine/register-engines.js";

function entry(launchChannel?: string) {
  const close = vi.fn().mockResolvedValue(undefined);
  const detach = vi.fn().mockResolvedValue(undefined);
  const e = {
    session: { profileDir: "/ws/profile", engine: "chromium", close },
    bridge: { detach },
    har: newHarRecorderState(),
    extensions: { loaded: [{ id: "a", path: "/ws/extensions/a", enabled: true }] },
    ...(launchChannel ? { launchChannel } : {}),
  } as unknown as SessionEntry;
  return { e, close, detach };
}

const deps = {
  caps: {},
  configStore: { resolve: () => ({}), chromiumSandboxSource: () => "default" },
  workspace: {},
  opts: { headless: false },
  isOpen: () => true,
} as unknown as ExtensionRebuildDeps;

describe("rebuildPersistentForExtensions — channel", () => {
  it("refuses with extensions-need-chromium and leaves the session open when no channel is set", async () => {
    const { e, close, detach } = entry();
    const err = await rebuildPersistentForExtensions(e, deps).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(LaunchChannelRefusal);
    expect((err as LaunchChannelRefusal).code).toBe("extensions-need-chromium");
    expect(close).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();
  });

  it("relaunches on the channel the session opened with", async () => {
    managed.calls = [];
    const { e, close } = entry("chromium");
    await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow(/stop after/);
    expect(close).toHaveBeenCalledOnce();
    expect(managed.calls[0]).toMatchObject({
      channel: "chromium",
      extensionPaths: ["/ws/extensions/a"],
    });
  });
});

describe("rebuildPersistentForExtensions, launch settings", () => {
  it("relaunches with the headless setting and device the session opened with", async () => {
    managed.calls = [];
    const { e } = entry("chromium");
    const device = { viewport: { width: 640, height: 480 } };
    Object.assign(e, { launchHeadless: true, launchDevice: device });
    await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow(/stop after/);
    expect(managed.calls[0]).toMatchObject({ headless: true, device });
  });
});

describe("rebuildPersistentForExtensions, HAR recording", () => {
  it("stops and scrubs a running recording before the context closes, and says so", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-ext-har-"));
    try {
      const { e, close } = entry("chromium");
      const order: string[] = [];
      close.mockImplementation(async () => void order.push("close"));
      e.har.finalize = () => (order.push("scrub"), { warning: null, done: true });
      const context = {
        tracing: {
          startHar: async () => undefined,
          stopHar: async () => void order.push("stopHar"),
        },
        on: () => undefined,
        off: () => undefined,
      } as unknown as BrowserContext;
      await startHar(context, e.har, ws, "s", { path: "run.har" });
      await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow(/stop after/);
      expect(order).toEqual(["stopHar", "scrub", "close"]);
      expect(e.har.active).toBe(false);
      expect(e.har.context).toBeUndefined();
      expect(e.har.paths).toEqual([]);
      expect(takeHarNotices(e.har)[0]).toMatch(
        /run\.har" was stopped because an extension change relaunched the browser/,
      );
      expect(drainHarWarnings(e.har)).toHaveLength(1);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("rebuildPersistentForExtensions, egress guard", () => {
  it("closes the relaunched browser and keeps it off the entry when the guard cannot be installed", async () => {
    const relaunchedClose = vi.fn().mockResolvedValue(undefined);
    managed.relaunched = { close: relaunchedClose };
    guard.fail = true;
    try {
      const { e } = entry("chromium");
      const before = e.session;
      await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow(/could not watch/);
      expect(relaunchedClose).toHaveBeenCalledOnce();
      expect(e.session).toBe(before);
    } finally {
      managed.relaunched = null;
      guard.fail = false;
    }
  });
});

describe("rebuildPersistentForExtensions, a relaunched browser nobody would close", () => {
  /** A relaunched browser whose wiring stops at its first page read. */
  function relaunch(): ReturnType<typeof vi.fn> {
    const close = vi.fn().mockResolvedValue(undefined);
    managed.relaunched = {
      close,
      playwright: () => {
        throw new Error("Target closed");
      },
    };
    return close;
  }

  it("closes it when a later wiring step fails, and leaves the entry as it was", async () => {
    const close = relaunch();
    try {
      const { e } = entry("chromium");
      const before = e.session;
      await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow("Target closed");
      expect(close).toHaveBeenCalledOnce();
      expect(e.session).toBe(before);
    } finally {
      managed.relaunched = null;
    }
  });

  it("launches nothing for a session that is closed by then", async () => {
    managed.calls = [];
    const { e, close } = entry("chromium");
    await expect(
      rebuildPersistentForExtensions(e, { ...deps, isOpen: () => false }),
    ).rejects.toThrow(/was closed while its browser restarted/);
    expect(managed.calls).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });

  it("runs two rebuilds of one session one after the other", async () => {
    managed.calls = [];
    const { e, close } = entry("chromium");
    let release!: () => void;
    close.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const first = rebuildPersistentForExtensions(e, deps).catch(() => "first ended");
    const second = rebuildPersistentForExtensions(e, deps).catch(() => "second ended");
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    release();
    expect(await Promise.all([first, second])).toEqual(["first ended", "second ended"]);
    expect(close).toHaveBeenCalledTimes(2);
    expect(managed.calls).toHaveLength(2);
  });

  it("marks the entry dead when relaunch fails after closing the previous browser", async () => {
    managed.calls = [];
    const { e } = entry("chromium");
    await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow(/stop after/);
    expect(e.dead).toBeDefined();
    expect(e.dead?.reason).toContain("stop after");
    expect(typeof e.dead?.at).toBe("number");
  });

  it("re-wires download capture on the relaunched context", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-ext-dl-"));
    try {
      const ctx = Object.assign(new EventEmitter(), {
        pages: () => [page],
        addInitScript: vi.fn(async () => undefined),
        exposeBinding: vi.fn(async () => undefined),
        clearPermissions: vi.fn(async () => undefined),
        grantPermissions: vi.fn(async () => undefined),
        newCDPSession: vi.fn(async () => cdp),
      });
      const page = Object.assign(new EventEmitter(), {
        context: () => ctx,
        evaluate: vi.fn(async () => undefined),
        url: () => "about:blank",
      });
      const cdp = Object.assign(new EventEmitter(), {
        send: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
      });
      const deadListeners: Array<(reason: string) => void> = [];
      managed.relaunched = {
        mode: "managed",
        ownsBrowser: true,
        engine: "chromium",
        profileDir: "/ws/profile",
        playwright: () => ({ page, context: ctx }),
        cdp: () => cdp,
        onDead: (fn: (reason: string) => void) => {
          deadListeners.push(fn);
          return () => undefined;
        },
        close: vi.fn(async () => undefined),
      };

      const { e } = entry("chromium");
      const downloads = new DownloadsRegistry(join(ws, "downloads"), ws);
      const secrets = new SecretRegistry();
      const successorBridge = {
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
        newTicket: () => "t1",
        answerHint: () => "hint",
        humanHint: () => "hint",
        awaitSignal: vi.fn(),
        successor: () => successorBridge,
      };
      Object.assign(e, {
        id: "s1",
        mode: "persistent",
        bridge: { detach: vi.fn(async () => undefined), successor: () => successorBridge },
        secrets,
        dialog: new DialogPolicyState(),
        permission: new PermissionPolicyState(),
        notification: new NotificationPolicyState(),
        fsPicker: new FsPickerPolicyState(),
        deviceEmulation: newEmulationState(),
        webDeviceEmulation: new DeviceEmulationState(false),
        downloads,
        workers: { dispose: vi.fn(), installPageWrapper: vi.fn(async () => undefined) },
      });

      const fullDeps = {
        caps: { enabled: new Set<string>(["read", "action"]) },
        configStore: {
          resolve: () => ({ hideOverlaySelectors: [] }),
          chromiumSandboxSource: () => "default",
        },
        workspace: { root: ws },
        opts: { headless: false },
        isOpen: () => true,
      } as unknown as ExtensionRebuildDeps;

      await rebuildPersistentForExtensions(e, fullDeps);

      // Verify download listener is wired onto the relaunched context via wireContext.
      expect(ctx.listenerCount("download")).toBe(1);
      // Verify death watch is wired onto the relaunched session.
      expect(deadListeners).toHaveLength(1);
      deadListeners[0]!("browser disconnected");
      expect(e.dead?.reason).toBe("browser disconnected");
    } finally {
      managed.relaunched = null;
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("does not abort teardown when unwire throws before relaunch", async () => {
    managed.calls = [];
    const { e, close } = entry("chromium");
    e.unwire = () => {
      throw new Error("unwire boom");
    };
    await expect(rebuildPersistentForExtensions(e, deps)).rejects.toThrow(/stop after/);
    expect(close).toHaveBeenCalledOnce();
    expect(e.unwire).toBeUndefined();
  });

  it("disposes egressGuard on failed relaunch after teardown, and leaves live entry untouched before teardown", async () => {
    const dispose = vi.fn().mockResolvedValue(undefined);
    const { e: refused } = entry();
    refused.egressGuard = { dispose };
    await expect(rebuildPersistentForExtensions(refused, deps)).rejects.toBeInstanceOf(
      LaunchChannelRefusal,
    );
    expect(dispose).not.toHaveBeenCalled();
    expect(refused.egressGuard).toBeDefined();

    managed.calls = [];
    const { e: failed } = entry("chromium");
    failed.egressGuard = { dispose };
    await expect(rebuildPersistentForExtensions(failed, deps)).rejects.toThrow(/stop after/);
    expect(dispose).toHaveBeenCalledOnce();
    expect(failed.egressGuard).toBeUndefined();
  });

  it("does not splice a relaunched browser onto an entry closed during wireContext", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-ext-midclose-"));
    try {
      let open = true;
      const ctx = Object.assign(new EventEmitter(), {
        pages: () => [page],
        addInitScript: vi.fn(async () => {
          open = false;
        }),
        exposeBinding: vi.fn(async () => undefined),
        clearPermissions: vi.fn(async () => undefined),
        grantPermissions: vi.fn(async () => undefined),
        newCDPSession: vi.fn(async () => cdp),
      });
      const page = Object.assign(new EventEmitter(), {
        context: () => ctx,
        evaluate: vi.fn(async () => undefined),
        url: () => "about:blank",
      });
      const cdp = Object.assign(new EventEmitter(), {
        send: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
      });
      const relaunchedClose = vi.fn(async () => undefined);
      const relaunched = {
        mode: "managed",
        ownsBrowser: true,
        engine: "chromium",
        profileDir: "/ws/profile",
        playwright: () => ({ page, context: ctx }),
        cdp: () => cdp,
        onDead: vi.fn(() => () => undefined),
        close: relaunchedClose,
      };
      managed.relaunched = relaunched;

      const { e } = entry("chromium");
      const originalSession = e.session;
      const successorBridge = {
        attach: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
        newTicket: () => "t1",
        answerHint: () => "hint",
        humanHint: () => "hint",
        awaitSignal: vi.fn(),
        successor: () => successorBridge,
      };
      Object.assign(e, {
        id: "s-mid",
        mode: "persistent",
        bridge: { detach: vi.fn(async () => undefined), successor: () => successorBridge },
        secrets: new SecretRegistry(),
        dialog: new DialogPolicyState(),
        permission: new PermissionPolicyState(),
        notification: new NotificationPolicyState(),
        fsPicker: new FsPickerPolicyState(),
        deviceEmulation: newEmulationState(),
        webDeviceEmulation: new DeviceEmulationState(false),
        downloads: new DownloadsRegistry(join(ws, "downloads"), ws),
        workers: { dispose: vi.fn(), installPageWrapper: vi.fn(async () => undefined) },
      });

      const fullDeps = {
        caps: { enabled: new Set<string>(["read", "action"]) },
        configStore: {
          resolve: () => ({ hideOverlaySelectors: [] }),
          chromiumSandboxSource: () => "default",
        },
        workspace: { root: ws },
        opts: { headless: false },
        resolvedConfig: {},
        isOpen: () => open,
      } as unknown as ExtensionRebuildDeps;

      await expect(rebuildPersistentForExtensions(e, fullDeps)).rejects.toThrow(
        /was closed while its browser restarted/,
      );
      expect(relaunchedClose).toHaveBeenCalledOnce();
      expect(e.session).toBe(originalSession);
      expect(e.dead?.reason).toMatch(/was closed while its browser restarted/);
      expect(relaunched.onDead).not.toHaveBeenCalled();
    } finally {
      managed.relaunched = null;
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("registerExtensionsTools — rollback on refused rebuild", () => {
  it("restores removed extension and preserves extensions-need-chromium on uninstall refusal", async () => {
    const handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
    const { e, close } = entry(); // no launchChannel -> LaunchChannelRefusal before teardown
    Object.assign(e, { id: "s-ext", mode: "persistent" });
    e.extensions.loaded.push({
      id: "b",
      name: "b",
      version: "1.0.0",
      path: "/ws/extensions/b",
      enabled: true,
    });
    const host = {
      z,
      register: (
        name: string,
        _def: unknown,
        h: (args: Record<string, unknown>) => Promise<unknown>,
      ) => {
        handlers[name] = h;
      },
      gateCheck: () => null,
      engineGate: () => null,
      entryFor: async () => e,
      caps: { enabled: new Set(["extensions"]) },
      workspace: { root: "/ws" },
      configStore: { resolve: () => ({}), chromiumSandboxSource: () => "default" },
      startOptions: { headless: false },
      resolvedConfig: {},
      registry: { peek: () => e },
    } as unknown as Parameters<typeof registerExtensionsTools>[0];
    registerExtensionsTools(host);
    const res = (await handlers.extensions_uninstall!({ id: "a" })) as {
      content: Array<{ text: string }>;
    };
    const body = JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    expect(close).not.toHaveBeenCalled();
    expect(body.ok).toBe(false);
    expect(body.code).toBe("extensions-need-chromium");
    expect(String(body.error)).not.toMatch(/no longer usable/i);
    expect(e.extensions.loaded.map((x) => x.id)).toEqual(["a", "b"]);
  });
});
