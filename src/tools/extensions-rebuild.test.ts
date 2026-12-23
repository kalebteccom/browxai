// The extension rebuild refuses a session with no channel before it closes
// anything: Google Chrome ignores `--load-extension`, so the relaunch would come
// up without the extension, and a refusal after teardown would leave the session
// with no browser.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { describe, it, expect, vi } from "vitest";

const managed = vi.hoisted(() => ({
  calls: [] as unknown[],
  relaunched: null as null | { close: () => Promise<void> },
}));
vi.mock("../session/managed.js", () => ({
  openManagedSession: (opts: unknown) => {
    managed.calls.push(opts);
    if (managed.relaunched) return Promise.resolve(managed.relaunched);
    return Promise.reject(new Error("stop after the relaunch options"));
  },
}));
const guard = vi.hoisted(() => ({ fail: false }));
vi.mock("../session/playwright-post-wire.js", () => ({
  installSessionEgressGuard: () =>
    guard.fail ? Promise.reject(new Error("egress-guard: could not watch")) : Promise.resolve(),
}));

import { rebuildPersistentForExtensions, type ExtensionRebuildDeps } from "./extensions-rebuild.js";
import { LaunchChannelRefusal } from "../session/chromium-launch-posture.js";
import type { SessionEntry } from "../session/registry.js";
import { drainHarWarnings, newHarRecorderState, startHar, takeHarNotices } from "../page/har.js";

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
  resolvedConfig: {},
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
      page: () => {
        throw new Error("Target closed");
      },
    } as never;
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
});
