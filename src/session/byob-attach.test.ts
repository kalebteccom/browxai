// What a failed desktop attach leaves behind in the operator's Chrome: nothing.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright-core";
import { PlaywrightChromiumAdapter, type AttachedBrowserProfile } from "../engine/index.js";
import { log } from "../util/logging.js";
import { attachLeases } from "./attach-pool.js";
import { attachByobDesktop, resolveAttachProfile } from "./byob-attach.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A Chrome whose CDP sessions work until `failAt`, counted from 1. */
function chrome(failAt: number) {
  let opened = 0;
  const closeTab = vi.fn(async () => undefined);
  const disconnect = vi.fn(async () => undefined);
  const page = { context: () => context, isClosed: () => false, close: closeTab };
  const context = {
    newPage: async () => page,
    pages: () => [],
    newCDPSession: async () => {
      if (++opened >= failAt) throw new Error("Target closed");
      return {
        send: async () => ({ targetInfo: { targetId: "T1" } }),
        detach: async () => undefined,
      };
    },
  };
  const browser = {
    contexts: () => [context],
    once: () => undefined,
    close: disconnect,
    newBrowserCDPSession: async () => {
      throw new Error("not supported");
    },
  } as unknown as Browser;
  vi.spyOn(PlaywrightChromiumAdapter.prototype, "connectOverCdp").mockResolvedValue(browser);
  return { closeTab, disconnect };
}

describe("attachByobDesktop that fails after it opened a tab", () => {
  it.each([
    { name: "while the new tab is identified", failAt: 1 },
    { name: "while the session's CDP handle is opened", failAt: 2 },
  ])("closes the tab, drops the lease and disconnects: $name", async ({ failAt }) => {
    const { closeTab, disconnect } = chrome(failAt);
    await expect(
      attachByobDesktop({ attachCdp: `http://127.0.0.1:941${failAt}`, sessionId: "a" }),
    ).rejects.toThrow("Target closed");
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(attachLeases.get("a")).toBeUndefined();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});

describe("resolveAttachProfile", () => {
  const detected = (engine: "chromium" | "electron"): AttachedBrowserProfile => ({
    engine,
    canCreateTargets: true,
    detail: { owner: "external", engine },
    warning: engine,
  });

  it.each([undefined, "0"])(
    "keeps a Chromium endpoint Chromium when electron is requested and claiming is %s",
    (claim) => {
      vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", claim);
      const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
      const profile = detected("chromium");
      expect(resolveAttachProfile("electron", profile)).toBe(profile);
      expect(String(warn.mock.calls[0]?.[0])).toContain("BROWX_ATTACH_CLAIM_EXISTING=1");
    },
  );

  it("uses the declared electron profile when the operator allows claiming", () => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", "1");
    const profile = resolveAttachProfile("electron", detected("chromium"));
    expect(profile.engine).toBe("electron");
    expect(profile.canCreateTargets).toBe(false);
  });

  it("returns the detected profile for every other request", () => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", "1");
    const electron = detected("electron");
    const chromium = detected("chromium");
    expect(resolveAttachProfile("chromium", electron)).toBe(electron);
    expect(resolveAttachProfile("electron", electron)).toBe(electron);
    expect(resolveAttachProfile("chromium", chromium)).toBe(chromium);
    expect(resolveAttachProfile(undefined, chromium)).toBe(chromium);
  });
});
