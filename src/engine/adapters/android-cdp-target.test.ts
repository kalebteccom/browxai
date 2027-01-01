import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { describe, it, expect, vi, afterEach } from "vitest";
import { AttachLeaseTable } from "../../session/attach-pool.js";
import { DeadlineError } from "../../util/deadline.js";
import { acquireAndroidTarget, inspectAndroidBrowserTargets } from "./android-cdp-target.js";

afterEach(() => {
  vi.useRealTimers();
});

function makePage(opts: {
  targetId?: string;
  url?: string;
  browserContextId?: string;
  hangTargetInfo?: boolean;
  close?: () => Promise<void>;
}) {
  let closed = false;
  const close =
    opts.close ??
    vi.fn(async () => {
      closed = true;
    });
  const cdp = {
    send: vi.fn(async (method: string) => {
      if (method === "Target.getTargetInfo") {
        if (opts.hangTargetInfo) return new Promise(() => undefined);
        return {
          targetInfo: {
            targetId: opts.targetId ?? "t-new",
            type: "page",
            url: opts.url ?? "about:blank",
            ...(opts.browserContextId ? { browserContextId: opts.browserContextId } : {}),
          },
        };
      }
      return {};
    }),
    detach: vi.fn(async () => undefined),
  } as unknown as CDPSession;
  const ctx = {
    pages: () => [page],
    newCDPSession: vi.fn(async () => cdp),
    newPage: vi.fn(),
  } as unknown as BrowserContext;
  const page = {
    context: () => ctx,
    url: () => opts.url ?? "about:blank",
    isClosed: () => closed,
    close,
  } as unknown as Page;
  return { page, ctx, close };
}

describe("android-cdp-target hardening", () => {
  it("bounds ctx.newPage() with a deadline and closes a late page", async () => {
    vi.useFakeTimers();
    const lateClose = vi.fn(async () => undefined);
    let resolveNewPage!: (p: Page) => void;
    const ctx = {
      pages: () => [],
      newPage: vi.fn(
        () =>
          new Promise<Page>((resolve) => {
            resolveNewPage = resolve;
          }),
      ),
    } as unknown as BrowserContext;
    const browser = { contexts: () => [ctx] } as unknown as Browser;
    const leases = new AttachLeaseTable();

    const p = acquireAndroidTarget(leases, browser, {
      sessionId: "s-timeout",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => ({
        incognitoContextIds: new Set(),
        browserContextsKnown: true,
        targets: [],
        pagesByTargetId: new Map(),
        defaultContext: ctx,
      }),
    });
    const assertion = expect(p).rejects.toBeInstanceOf(DeadlineError);
    await vi.advanceTimersByTimeAsync(15_001);
    await assertion;

    resolveNewPage(makePage({ close: lateClose }).page);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateClose).toHaveBeenCalledTimes(1);
  });

  it("closes newly created page and rethrows DeadlineError when pageTargetInfo hangs", async () => {
    vi.useFakeTimers();
    const { page, ctx, close } = makePage({ hangTargetInfo: true });
    (ctx.newPage as ReturnType<typeof vi.fn>).mockResolvedValue(page);
    const browser = { contexts: () => [ctx] } as unknown as Browser;
    const leases = new AttachLeaseTable();

    const p = acquireAndroidTarget(leases, browser, {
      sessionId: "s-info-timeout",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => ({
        incognitoContextIds: new Set(),
        browserContextsKnown: true,
        targets: [],
        pagesByTargetId: new Map(),
        defaultContext: ctx,
      }),
    });
    const assertion = expect(p).rejects.toBeInstanceOf(DeadlineError);
    await vi.advanceTimersByTimeAsync(10_001);
    await assertion;
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("bounds incognito created.page.close() so a hung close cannot stall refusal", async () => {
    vi.useFakeTimers();
    const hungClose = vi.fn(() => new Promise<void>(() => undefined));
    const { page } = makePage({ close: hungClose, browserContextId: "incog-1" });
    const leases = new AttachLeaseTable();

    const p = acquireAndroidTarget(leases, {} as Browser, {
      sessionId: "s-incog",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => ({
        incognitoContextIds: new Set(["incog-1"]),
        browserContextsKnown: true,
        targets: [],
        pagesByTargetId: new Map(),
      }),
      createPage: async () => ({
        targetId: "t-incog",
        page,
        browserContextId: "incog-1",
      }),
    });
    const assertion = expect(p).rejects.toThrow(/android-incognito-refused/);
    await vi.advanceTimersByTimeAsync(1_001);
    await assertion;
    expect(hungClose).toHaveBeenCalledTimes(1);
  });

  it("rethrows DeadlineError from pageTargetInfo during inspectAndroidBrowserTargets", async () => {
    vi.useFakeTimers();
    const { page, ctx } = makePage({ hangTargetInfo: true });
    const browserCdp = {
      send: vi.fn(async (method: string) => {
        if (method === "Target.getBrowserContexts") return { browserContextIds: [] };
        if (method === "Target.getTargets") return { targetInfos: [] };
        return {};
      }),
      detach: vi.fn(async () => undefined),
    } as unknown as CDPSession;
    const browser = {
      newBrowserCDPSession: vi.fn(async () => browserCdp),
      contexts: () => [ctx],
    } as unknown as Browser;

    const p = inspectAndroidBrowserTargets(browser);
    const assertion = expect(p).rejects.toBeInstanceOf(DeadlineError);
    await vi.advanceTimersByTimeAsync(10_001);
    await assertion;
    expect(page.isClosed()).toBe(false);
  });

  it("serializes acquisitions per endpointKey and still runs after a rejection", async () => {
    const leases = new AttachLeaseTable();
    const order: string[] = [];
    const { page: p2 } = makePage({ targetId: "t-2" });

    const first = acquireAndroidTarget(leases, {} as Browser, {
      sessionId: "s1",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => {
        order.push("s1-start");
        await Promise.resolve();
        order.push("s1-fail");
        throw new Error("boom");
      },
    });
    const second = acquireAndroidTarget(leases, {} as Browser, {
      sessionId: "s2",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => {
        order.push("s2-start");
        return {
          incognitoContextIds: new Set(),
          browserContextsKnown: true,
          targets: [],
          pagesByTargetId: new Map(),
        };
      },
      createPage: async () => ({ targetId: "t-2", page: p2 }),
    });

    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toMatchObject({ targetId: "t-2", created: true });
    expect(order).toEqual(["s1-start", "s1-fail", "s2-start"]);
  });
});
