import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { TEARDOWN_PAGE_CALL_MS } from "../util/deadline.js";
import {
  buildIncognitoLaunchOptions,
  buildManagedLaunch,
  finalizeIncognitoSession,
  finalizeManagedSession,
} from "./launch-options.js";

// buildManagedLaunch resolves the workspace (and creates it) to derive the
// default profile dir, so the suite pins it away from the real ~/.browxai.
let workspaceRoot: string;
let originalWorkspace: string | undefined;

beforeAll(() => {
  originalWorkspace = process.env.BROWX_WORKSPACE;
  workspaceRoot = mkdtempSync(join(tmpdir(), "browxai-launch-options-"));
  process.env.BROWX_WORKSPACE = workspaceRoot;
});

afterAll(() => {
  if (originalWorkspace === undefined) delete process.env.BROWX_WORKSPACE;
  else process.env.BROWX_WORKSPACE = originalWorkspace;
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const BACKGROUND_FLAGS = [
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

describe("buildManagedLaunch — background-throttling flags", () => {
  it('carries the three flags on chromiumArgs for "disabled"', () => {
    const { chromiumArgs } = buildManagedLaunch("chromium", {
      backgroundThrottling: "disabled",
    });
    expect(chromiumArgs).toEqual(BACKGROUND_FLAGS);
  });

  it("carries no args when unset", () => {
    expect(buildManagedLaunch("chromium", {}).chromiumArgs).toEqual([]);
  });

  it("keeps the flags out of the shared context options bag", () => {
    const { options } = buildManagedLaunch("chromium", { backgroundThrottling: "disabled" });
    expect(options).not.toHaveProperty("args");
    expect(options).not.toHaveProperty("channel");
  });
});

describe("buildIncognitoLaunchOptions — background-throttling flags", () => {
  it("appends them after the web-security flags without displacing them", () => {
    const { args } = buildIncognitoLaunchOptions("chromium", {
      disableWebSecurity: true,
      backgroundThrottling: "disabled",
    });
    expect(args).toEqual([
      "--disable-web-security",
      "--disable-site-isolation-trials",
      ...BACKGROUND_FLAGS,
    ]);
  });

  it("omits `args` entirely when unset", () => {
    expect(buildIncognitoLaunchOptions("chromium", {})).not.toHaveProperty("args");
  });
});

describe("finalizeManagedSession with a storage state the browser refuses", () => {
  it("closes the browser it was handed and throws the refusal", async () => {
    const close = vi.fn(async () => undefined);
    const context = {
      setStorageState: async () => {
        throw new Error("invalid cookie");
      },
      close,
    } as unknown as BrowserContext;
    await expect(
      finalizeManagedSession(
        "chromium",
        { storageState: { cookies: [], origins: [] } },
        "/tmp/profile",
        { context, page: {} as Page },
      ),
    ).rejects.toThrow("invalid cookie");
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("closing a session whose page never answers the CDP detach", () => {
  it.each(["managed", "incognito"] as const)("%s: the browser still closes", async (mode) => {
    vi.useFakeTimers();
    try {
      const page = {} as Page;
      const cdp = { detach: () => new Promise(() => undefined) } as unknown as CDPSession;
      const close = vi.fn(async () => undefined);
      const context = { close } as unknown as BrowserContext;
      const browser = { close: async () => undefined } as unknown as Browser;
      const session =
        mode === "managed"
          ? await finalizeManagedSession("chromium", {}, "/tmp/profile", { context, page, cdp })
          : finalizeIncognitoSession("chromium", { browser, context, page, cdp });
      const closed = session.close();
      await vi.advanceTimersByTimeAsync(TEARDOWN_PAGE_CALL_MS);
      await closed;
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("unexpected browser death notifications", () => {
  it.each([
    {
      mode: "managed" as const,
      event: "disconnected",
      source: "browser" as const,
      expected: "browser disconnected",
    },
    {
      mode: "managed" as const,
      event: "close",
      source: "context" as const,
      expected: "browser context closed",
    },
    {
      mode: "incognito" as const,
      event: "disconnected",
      source: "browser" as const,
      expected: "browser disconnected",
    },
    {
      mode: "incognito" as const,
      event: "close",
      source: "context" as const,
      expected: "browser context closed",
    },
  ])(
    "$mode: notifies onDead when $source emits $event",
    async ({ mode, event, source, expected }) => {
      const browser = Object.assign(new EventEmitter(), { close: vi.fn(async () => undefined) });
      const context = Object.assign(new EventEmitter(), {
        close: vi.fn(async () => undefined),
        browser: () => browser,
      });
      const page = new EventEmitter();
      const session =
        mode === "managed"
          ? await finalizeManagedSession("chromium", {}, "/tmp/profile", {
              context: context as unknown as BrowserContext,
              page: page as unknown as Page,
            })
          : finalizeIncognitoSession("chromium", {
              browser: browser as unknown as Browser,
              context: context as unknown as BrowserContext,
              page: page as unknown as Page,
            });
      const reasons: string[] = [];
      session.onDead?.((r) => reasons.push(r));
      const emitter = source === "browser" ? browser : context;
      emitter.emit(event);
      expect(reasons).toEqual([expected]);
    },
  );

  it.each(["managed", "incognito"] as const)(
    "%s: does not mark the whole session dead on a single-tab page crash",
    async (mode) => {
      const browser = Object.assign(new EventEmitter(), { close: vi.fn(async () => undefined) });
      const context = Object.assign(new EventEmitter(), {
        close: vi.fn(async () => undefined),
        browser: () => browser,
      });
      const page = new EventEmitter();
      const session =
        mode === "managed"
          ? await finalizeManagedSession("chromium", {}, "/tmp/profile", {
              context: context as unknown as BrowserContext,
              page: page as unknown as Page,
            })
          : finalizeIncognitoSession("chromium", {
              browser: browser as unknown as Browser,
              context: context as unknown as BrowserContext,
              page: page as unknown as Page,
            });
      const reasons: string[] = [];
      session.onDead?.((r) => reasons.push(r));
      page.emit("crash");
      expect(reasons).toEqual([]);
    },
  );

  it("does not notify onDead during intentional close()", async () => {
    const browser = Object.assign(new EventEmitter(), {
      close: vi.fn(async () => {
        browser.emit("disconnected");
      }),
    });
    const context = Object.assign(new EventEmitter(), {
      close: vi.fn(async () => {
        context.emit("close");
      }),
      browser: () => browser,
    });
    const page = new EventEmitter();
    const session = finalizeIncognitoSession("chromium", {
      browser: browser as unknown as Browser,
      context: context as unknown as BrowserContext,
      page: page as unknown as Page,
    });
    const reasons: string[] = [];
    session.onDead?.((r) => reasons.push(r));
    await session.close();
    expect(reasons).toEqual([]);
  });
});

describe("closing the last tab marks the session dead", () => {
  function makeTabCluster(onLastTabClose: "context-close" | "browser-disconnect") {
    const browser = Object.assign(new EventEmitter(), { close: vi.fn(async () => undefined) });
    const tabs: Array<EventEmitter & { close: () => Promise<void> }> = [];
    const context = Object.assign(new EventEmitter(), {
      close: vi.fn(async () => undefined),
      browser: () => browser,
      pages: () => [...tabs],
    });
    const addTab = () => {
      const tab = Object.assign(new EventEmitter(), {
        close: async () => {
          const idx = tabs.indexOf(tab);
          if (idx !== -1) tabs.splice(idx, 1);
          tab.emit("close");
          if (tabs.length === 0) {
            if (onLastTabClose === "context-close") context.emit("close");
            else browser.emit("disconnected");
          }
        },
      });
      tabs.push(tab);
      return tab;
    };
    return { browser, context, addTab };
  }

  it.each([
    {
      mode: "managed" as const,
      signal: "context-close" as const,
      expectedReason: "browser context closed",
    },
    {
      mode: "managed" as const,
      signal: "browser-disconnect" as const,
      expectedReason: "browser disconnected",
    },
    {
      mode: "incognito" as const,
      signal: "context-close" as const,
      expectedReason: "browser context closed",
    },
    {
      mode: "incognito" as const,
      signal: "browser-disconnect" as const,
      expectedReason: "browser disconnected",
    },
  ])(
    "$mode: stays alive when a non-last tab closes, then fires onDead when the last tab closes ($signal)",
    async ({ mode, signal, expectedReason }) => {
      const { browser, context, addTab } = makeTabCluster(signal);
      const firstTab = addTab();
      const secondTab = addTab();
      const session =
        mode === "managed"
          ? await finalizeManagedSession("chromium", {}, "/tmp/profile", {
              context: context as unknown as BrowserContext,
              page: firstTab as unknown as Page,
            })
          : finalizeIncognitoSession("chromium", {
              browser: browser as unknown as Browser,
              context: context as unknown as BrowserContext,
              page: firstTab as unknown as Page,
            });
      const reasons: string[] = [];
      session.onDead?.((r) => reasons.push(r));

      // Closing one of two tabs does not end the context or mark the session dead.
      await secondTab.close();
      expect(reasons).toEqual([]);

      // Closing the last remaining tab tears down the context/browser and marks dead.
      await firstTab.close();
      expect(reasons).toEqual([expectedReason]);

      // A late subscriber immediately learns the death reason.
      const lateReasons: string[] = [];
      session.onDead?.((r) => lateReasons.push(r));
      expect(lateReasons).toEqual([expectedReason]);
    },
  );
});
