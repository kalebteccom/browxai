// Unit tests for PlaywrightChromiumAdapter launch paths: persistent launch
// replaces the blank startup tab and attaches the eager CDP session to the new
// page; ephemeral launch closes nothing.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { PlaywrightChromiumAdapter } from "./playwright-chromium.js";

const browserType = vi.hoisted(() => ({
  launch: vi.fn(),
  launchPersistentContext: vi.fn(),
  connectOverCDP: vi.fn(),
}));
vi.mock("../select.js", () => ({ resolveBrowserType: () => browserType }));

function makePage(url = "about:blank") {
  const close = vi.fn(async () => undefined);
  const waitForLoadState = vi.fn(async () => undefined);
  const evaluate = vi.fn(async () => "complete");
  const page = { url: vi.fn(() => url), close, waitForLoadState, evaluate } as unknown as Page;
  return { page, close, waitForLoadState, evaluate };
}

describe("PlaywrightChromiumAdapter launch page handling", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
    browserType.connectOverCDP.mockReset();
  });

  it("replaces the blank startup tab on persistent launch and mints CDP on the new page", async () => {
    const startup = makePage("about:blank");
    const fresh = makePage("about:blank");
    const cdp = { send: vi.fn() } as unknown as CDPSession;
    const pages: Page[] = [startup.page];

    const newCDPSession = vi.fn(async () => cdp);
    const context = {
      pages: vi.fn(() => [...pages]),
      newPage: vi.fn(async () => {
        pages.push(fresh.page);
        return fresh.page;
      }),
      newCDPSession,
    } as unknown as BrowserContext;
    browserType.launchPersistentContext.mockResolvedValue(context);

    const handles = await new PlaywrightChromiumAdapter().launchPersistent({
      profileDir: "/tmp/p",
      options: {},
    });

    expect(handles.page).toBe(fresh.page);
    expect(handles.cdp).toBe(cdp);
    expect(newCDPSession).toHaveBeenCalledWith(fresh.page);
    expect(startup.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    expect(fresh.close).not.toHaveBeenCalled();
    expect(fresh.waitForLoadState).toHaveBeenCalledWith("domcontentloaded", { timeout: 1500 });
    expect(fresh.evaluate).toHaveBeenCalledTimes(1);
  });

  it("closes nothing on an ephemeral launch and mints CDP on the new page", async () => {
    const existing = makePage("about:blank");
    const fresh = makePage("about:blank");
    const cdp = { send: vi.fn() } as unknown as CDPSession;
    const newCDPSession = vi.fn(async () => cdp);
    const context = {
      pages: vi.fn(() => [existing.page, fresh.page]),
      newPage: vi.fn(async () => fresh.page),
      newCDPSession,
    } as unknown as BrowserContext;
    const browser = {
      newContext: vi.fn(async () => context),
    } as unknown as Browser;
    browserType.launch.mockResolvedValue(browser);

    const handles = await new PlaywrightChromiumAdapter().launchEphemeral({
      launchOptions: {},
      contextOptions: {},
    });

    expect(handles.page).toBe(fresh.page);
    expect(handles.cdp).toBe(cdp);
    expect(newCDPSession).toHaveBeenCalledWith(fresh.page);
    expect(existing.close).not.toHaveBeenCalled();
    expect(fresh.close).not.toHaveBeenCalled();
    expect(fresh.waitForLoadState).toHaveBeenCalledWith("domcontentloaded", { timeout: 1500 });
    expect(fresh.evaluate).toHaveBeenCalledTimes(1);
  });
});

describe("a launch that fails after the browser started", () => {
  it("closes the persistent context, so its profile is not left locked", async () => {
    const { page } = makePage();
    const close = vi.fn(async () => undefined);
    browserType.launchPersistentContext.mockResolvedValue({
      pages: () => [page],
      newPage: async () => page,
      newCDPSession: async () => {
        throw new Error("Target closed");
      },
      close,
    });
    await expect(
      new PlaywrightChromiumAdapter().launchPersistent({ profileDir: "/tmp/p", options: {} }),
    ).rejects.toThrow("Target closed");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the browser when the context is refused, and throws the refusal", async () => {
    const close = vi.fn(async () => {
      throw new Error("close failed");
    });
    browserType.launch.mockResolvedValue({
      newContext: async () => {
        throw new Error("storageState: invalid cookie");
      },
      close,
    });
    await expect(
      new PlaywrightChromiumAdapter().launchEphemeral({ launchOptions: {}, contextOptions: {} }),
    ).rejects.toThrow("invalid cookie");
    expect(close).toHaveBeenCalledTimes(1);
  });
});
