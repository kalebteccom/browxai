// Unit tests for `freshPersistentPage`: ordering, re-read of late-attaching
// startup tabs, non-blank preservation, `newPage` rejection fallback, and
// bounded best-effort close under rejections or hanging promises.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import {
  CLOSE_STARTUP_TIMEOUT_MS,
  SETTLE_PAGE_TIMEOUT_MS,
  freshPersistentPage,
  settlePage,
} from "./fresh-page.js";

interface FakePageOptions {
  url: string;
  onClose?: (opts?: { runBeforeUnload?: boolean }) => Promise<void>;
}

function fakePage(opts: FakePageOptions) {
  const close = vi.fn(opts.onClose ?? (async () => undefined));
  const page = {
    url: vi.fn(() => opts.url),
    close,
  };
  return { page: page as unknown as Page, close };
}

describe("freshPersistentPage", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens the fresh page before closing any blank startup tab and returns the fresh page", async () => {
    const events: string[] = [];
    const startup = fakePage({
      url: "about:blank",
      onClose: async () => {
        events.push("close:startup");
      },
    });
    const fresh = fakePage({ url: "about:blank" });
    const livePages: Page[] = [startup.page];

    const context = {
      pages: vi.fn(() => [...livePages]),
      newPage: vi.fn(async () => {
        events.push("newPage");
        livePages.push(fresh.page);
        return fresh.page;
      }),
    } as unknown as BrowserContext;

    const returned = await freshPersistentPage(context, "chromium");
    expect(returned).toBe(fresh.page);
    expect(events).toEqual(["newPage", "close:startup"]);
    expect(startup.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    expect(fresh.close).not.toHaveBeenCalled();
  });

  it("closes a startup tab that attaches only on the re-read after newPage", async () => {
    const lateStartup = fakePage({ url: "about:blank" });
    const fresh = fakePage({ url: "about:blank" });
    const livePages: Page[] = [];

    const context = {
      pages: vi.fn(() => [...livePages]),
      newPage: vi.fn(async () => {
        // Simulate startup tab attaching concurrently while newPage runs.
        livePages.push(lateStartup.page, fresh.page);
        return fresh.page;
      }),
    } as unknown as BrowserContext;

    const returned = await freshPersistentPage(context, "firefox");
    expect(returned).toBe(fresh.page);
    expect(lateStartup.close).toHaveBeenCalledWith({ runBeforeUnload: false });
    expect(fresh.close).not.toHaveBeenCalled();
  });

  it("keeps non-blank pages (restored tabs and extension pages) open", async () => {
    const blank = fakePage({ url: "about:blank" });
    const restored = fakePage({ url: "https://example.com/app" });
    const extension = fakePage({ url: "chrome-extension://abc123/panel.html" });
    const fresh = fakePage({ url: "about:blank" });
    const livePages: Page[] = [blank.page, restored.page, extension.page];

    const context = {
      pages: vi.fn(() => [...livePages]),
      newPage: vi.fn(async () => {
        livePages.push(fresh.page);
        return fresh.page;
      }),
    } as unknown as BrowserContext;

    const returned = await freshPersistentPage(context, "chromium");
    expect(returned).toBe(fresh.page);
    expect(blank.close).toHaveBeenCalledTimes(1);
    expect(restored.close).not.toHaveBeenCalled();
    expect(extension.close).not.toHaveBeenCalled();
    expect(fresh.close).not.toHaveBeenCalled();
  });

  it("falls back to pages()[0] without throwing when newPage rejects", async () => {
    const existing = fakePage({ url: "about:blank" });
    const context = {
      pages: vi.fn(() => [existing.page]),
      newPage: vi.fn(async () => {
        throw new Error("target creation failed");
      }),
    } as unknown as BrowserContext;

    const returned = await freshPersistentPage(context, "webkit");
    expect(returned).toBe(existing.page);
    expect(existing.close).not.toHaveBeenCalled();
  });

  it("swallows a close rejection and still returns the fresh page", async () => {
    const broken = fakePage({
      url: "about:blank",
      onClose: async () => {
        throw new Error("Target page already closed");
      },
    });
    const fresh = fakePage({ url: "about:blank" });
    const livePages: Page[] = [broken.page];

    const context = {
      pages: vi.fn(() => [...livePages]),
      newPage: vi.fn(async () => {
        livePages.push(fresh.page);
        return fresh.page;
      }),
    } as unknown as BrowserContext;

    const returned = await freshPersistentPage(context, "chromium");
    expect(returned).toBe(fresh.page);
    expect(broken.close).toHaveBeenCalledTimes(1);
  });

  it("finishes after the close timeout when a wedged startup tab never resolves close", async () => {
    vi.useFakeTimers();
    const wedged = fakePage({
      url: "about:blank",
      onClose: () => new Promise<void>(() => undefined),
    });
    const fresh = fakePage({ url: "about:blank" });
    const livePages: Page[] = [wedged.page];

    const context = {
      pages: vi.fn(() => [...livePages]),
      newPage: vi.fn(async () => {
        livePages.push(fresh.page);
        return fresh.page;
      }),
    } as unknown as BrowserContext;

    let settled = false;
    const promise = freshPersistentPage(context, "chromium").then((p) => {
      settled = true;
      return p;
    });

    await vi.advanceTimersByTimeAsync(CLOSE_STARTUP_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toBe(fresh.page);
    expect(wedged.close).toHaveBeenCalledTimes(1);
  });
});

describe("settlePage", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for domcontentloaded then runs an evaluate function round trip", async () => {
    const order: string[] = [];
    const waitForLoadState = vi.fn(async () => {
      order.push("waitForLoadState");
    });
    const evaluate = vi.fn(async (fn: unknown) => {
      order.push("evaluate");
      expect(typeof fn).toBe("function");
      return "complete";
    });
    const page = { waitForLoadState, evaluate } as unknown as Page;

    await settlePage(page);
    expect(order).toEqual(["waitForLoadState", "evaluate"]);
    expect(waitForLoadState).toHaveBeenCalledWith("domcontentloaded", {
      timeout: SETTLE_PAGE_TIMEOUT_MS,
    });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("swallows rejections from both waitForLoadState and evaluate", async () => {
    const waitForLoadState = vi.fn(async () => {
      throw new Error("load state timeout");
    });
    const evaluate = vi.fn(async () => {
      throw new Error("execution context destroyed");
    });
    const page = { waitForLoadState, evaluate } as unknown as Page;

    await expect(settlePage(page)).resolves.toBeUndefined();
    expect(waitForLoadState).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("bounds a hanging evaluate call to SETTLE_PAGE_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    const page = {
      waitForLoadState: vi.fn(async () => undefined),
      evaluate: vi.fn(() => new Promise<string>(() => undefined)),
    } as unknown as Page;

    let done = false;
    const promise = settlePage(page).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(SETTLE_PAGE_TIMEOUT_MS - 1);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(done).toBe(true);
  });
});
