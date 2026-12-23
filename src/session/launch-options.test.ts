import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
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
