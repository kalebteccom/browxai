// What a failed desktop attach leaves behind in the operator's Chrome: nothing.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright-core";
import { PlaywrightChromiumAdapter } from "../engine/index.js";
import { attachLeases } from "./attach-pool.js";
import { attachByobDesktop } from "./byob-attach.js";

afterEach(() => {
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
