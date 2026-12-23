import { describe, it, expect, vi } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { CDP_OPEN_MS } from "../../util/cdp-open.js";
import { DeadlineError } from "../../util/deadline.js";
import {
  ChromeSocketUnreachableError,
  extractWsUrl,
  parseAllPids,
  parseWebViewSocketPids,
  pickWebViewSocket,
  unixSocketsArgs,
  webviewSocketForPid,
} from "./adb.js";
import { AndroidCdpAdapter, type AndroidAttachHandles } from "./android-cdp.js";
import {
  androidCdpEndpointKey,
  assertPhysicalAndroidCdpGuards,
  discoverWebViewSocket,
  parseAndroidCdpMode,
  parseAndroidTargetSelector,
  selectAndroidCdpDevice,
} from "./android-cdp-policy.js";
import {
  acquireAndroidTarget,
  androidTargetUrlsMatch,
  inspectAndroidBrowserTargets,
  isIncognitoTarget,
  type AndroidCdpBrowserSnapshot,
} from "./android-cdp-target.js";
import { AndroidDeviceLeaseTable } from "./android-app/device-leases.js";
import { AttachLeaseTable } from "../../session/attach-pool.js";
import { bindAndroidSessionHandles } from "../../session/byob-attach.js";
import { SessionRegistry, type SessionEntry } from "../../session/registry.js";

function fakePage(url = "about:blank"): Page {
  let closed = false;
  return {
    isClosed: () => closed,
    url: () => url,
    close: vi.fn(async () => {
      closed = true;
    }),
  } as unknown as Page;
}

describe("WebView adb socket discovery parsers", () => {
  it("parses multiple PIDs and matches only the target app's @webview_devtools_remote_<pid>", () => {
    expect(unixSocketsArgs("emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "cat",
      "/proc/net/unix",
    ]);
    expect(parseAllPids("  4242 5150 4242 \n")).toEqual([4242, 5150]);

    const procNetUnix = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "00000000: 00000002 00000000 00010000 0001 01 100 @chrome_devtools_remote",
      "00000000: 00000002 00000000 00010000 0001 01 101 @webview_devtools_remote_9999",
      "00000000: 00000002 00000000 00010000 0001 01 102 @webview_devtools_remote_5150",
    ].join("\n");

    expect(parseWebViewSocketPids(procNetUnix)).toEqual([9999, 5150]);
    expect(pickWebViewSocket([4242, 5150], procNetUnix)).toBe(
      "localabstract:webview_devtools_remote_5150",
    );
    expect(pickWebViewSocket([1111], procNetUnix)).toBeNull();
    expect(webviewSocketForPid(5150)).toBe("localabstract:webview_devtools_remote_5150");
    expect(() => webviewSocketForPid(0)).toThrow(/android-webview-invalid-pid/);
  });
});

describe("Android CDP policy: allowlist, G5 foreground fence, WebView guards, masking", () => {
  it("hashes physical serials in endpointKey while keeping emulator serials readable", () => {
    const emuKey = androidCdpEndpointKey("emulator-5554", { kind: "chrome" });
    const phoneKey = androidCdpEndpointKey("ZY223SECRET", { kind: "chrome" });
    const hostKey = androidCdpEndpointKey("192.168.1.42:5555", {
      kind: "webview",
      appId: "com.acme.hybrid",
    });

    expect(emuKey).toBe("android://emulator-5554");
    expect(phoneKey).toMatch(/^android:\/\/device-[0-9a-f]{12}$/);
    expect(phoneKey).not.toContain("ZY223SECRET");
    expect(hostKey).toMatch(/^android-webview:\/\/device-[0-9a-f]{12}\/com\.acme\.hybrid$/);
    expect(hostKey).not.toContain("192.168.1.42");
  });

  it("rejects emulator serials inside BROWX_ANDROID_DEVICE_ALLOWLIST and invalid package/URL env vars", () => {
    expect(() =>
      selectAndroidCdpDevice([{ serial: "emulator-5554", state: "device" }], {
        BROWX_ANDROID_DEVICE_ALLOWLIST: "emulator-5554",
      }),
    ).toThrow(/android-device-not-allowlisted/);

    expect(() => parseAndroidCdpMode({ BROWX_ANDROID_WEBVIEW_APP: "bad package; rm" })).toThrow(
      /android-webview-invalid-package/,
    );
    expect(() => parseAndroidTargetSelector({ BROWX_ANDROID_TARGET_URL: "not-a-url" })).toThrow(
      /android-target-invalid-url/,
    );
  });

  it("refuses physical WebView when package is unlisted or a system app, and refuses G5 foreground breaches", async () => {
    const envUnlisted = {
      BROWX_ANDROID_DEVICE_ALLOWLIST: "ZY223ALLOW",
      BROWX_ANDROID_DEVICE_APPS: "com.other.app",
      BROWX_ANDROID_WEBVIEW_APP: "com.acme.hybrid",
    };
    expect(() =>
      selectAndroidCdpDevice([{ serial: "ZY223ALLOW", state: "device" }], envUnlisted),
    ).toThrow(/android-device-app-not-allowed/);

    const envSystemPrefix = {
      BROWX_ANDROID_DEVICE_ALLOWLIST: "ZY223ALLOW",
      BROWX_ANDROID_DEVICE_APPS: "com.android.settings",
      BROWX_ANDROID_WEBVIEW_APP: "com.android.settings",
    };
    expect(() =>
      selectAndroidCdpDevice([{ serial: "ZY223ALLOW", state: "device" }], envSystemPrefix),
    ).toThrow(/android-device-system-app/);

    // Physical WebView installed as system package in `pm list packages -s`.
    const runSys = vi.fn(async (args: readonly string[]) => {
      if (args.includes("packages")) return "package:com.acme.hybrid\n";
      return "  mCurrentFocus=Window{1 u0 com.acme.hybrid/.MainActivity}\n";
    });
    await expect(
      assertPhysicalAndroidCdpGuards(
        runSys,
        "ZY223ALLOW",
        { kind: "webview", appId: "com.acme.hybrid" },
        {
          BROWX_ANDROID_DEVICE_ALLOWLIST: "ZY223ALLOW",
          BROWX_ANDROID_DEVICE_APPS: "com.acme.hybrid",
        },
      ),
    ).rejects.toThrow(/android-device-system-app/);

    // Locked screen (`mCurrentFocus=null` even when `mFocusedApp` names Chrome).
    const runLocked = vi.fn(
      async () =>
        "  mCurrentFocus=null\n  mFocusedApp=ActivityRecord{1 u0 com.android.chrome/.Main}\n",
    );
    await expect(
      assertPhysicalAndroidCdpGuards(runLocked, "ZY223ALLOW", { kind: "chrome" }, {}),
    ).rejects.toThrow(/android-device-foreground-not-allowed/);

    // Banking app frontmost when trying to attach to Chrome.
    const runBanking = vi.fn(
      async () => "  mCurrentFocus=Window{1 u0 com.bank.wallet/.VaultActivity}\n",
    );
    await expect(
      assertPhysicalAndroidCdpGuards(runBanking, "ZY223ALLOW", { kind: "chrome" }, {}),
    ).rejects.toThrow(/android-device-foreground-not-allowed/);

    // Non-browser app listed on BROWX_ANDROID_DEVICE_APPS must NOT satisfy Chrome G5 fence.
    const runAllowedApp = vi.fn(
      async () => "  mCurrentFocus=Window{1 u0 com.acme.hybrid/.MainActivity}\n",
    );
    await expect(
      assertPhysicalAndroidCdpGuards(
        runAllowedApp,
        "ZY223ALLOW",
        { kind: "chrome" },
        { BROWX_ANDROID_DEVICE_APPS: "com.acme.hybrid" },
      ),
    ).rejects.toThrow(/android-device-foreground-not-allowed/);

    // Chrome itself frontmost passes the Chrome G5 fence.
    const runChrome = vi.fn(
      async () =>
        "  mCurrentFocus=Window{1 u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity}\n",
    );
    await expect(
      assertPhysicalAndroidCdpGuards(runChrome, "ZY223ALLOW", { kind: "chrome" }, {}),
    ).resolves.toBeUndefined();
  });

  it("discovers WebView socket via pidof + /proc/net/unix and refuses when app or socket is absent", async () => {
    const runOk = vi.fn(async (args: readonly string[]) => {
      if (args.includes("pidof")) return "4242\n";
      if (args.includes("/proc/net/unix")) {
        return "0000: 00000002 00000000 00010000 0001 01 10 @webview_devtools_remote_4242\n";
      }
      return "";
    });
    await expect(discoverWebViewSocket(runOk, "emulator-5554", "com.acme.hybrid")).resolves.toBe(
      "localabstract:webview_devtools_remote_4242",
    );

    const runNoPid = vi.fn(async () => {
      throw new Error("exit 1");
    });
    await expect(
      discoverWebViewSocket(runNoPid, "emulator-5554", "com.acme.hybrid"),
    ).rejects.toThrow(/android-webview-not-running/);

    const runNoSocket = vi.fn(async (args: readonly string[]) => {
      if (args.includes("pidof")) return "4242\n";
      return "0000: 00000002 00000000 00010000 0001 01 10 @webview_devtools_remote_9999\n";
    });
    await expect(
      discoverWebViewSocket(runNoSocket, "emulator-5554", "com.acme.hybrid"),
    ).rejects.toThrow(/android-webview-socket-not-found/);
  });
});

describe("AndroidDeviceLeaseTable: shared android-app + android Chrome/WebView leases", () => {
  it("allows hybrid native + WebView for the same app while refusing conflicting physical leases without echoing serials", async () => {
    const table = new AndroidDeviceLeaseTable();
    const SERIAL = "192.168.1.77:5555";

    const relNative = table.acquire({
      serial: SERIAL,
      sessionId: "native-1",
      kind: "native",
      appId: "com.acme.hybrid",
    });

    // Hybrid pair: WebView for the exact same allowlisted app coexists.
    const relWebView = table.acquire({
      serial: SERIAL,
      sessionId: "wv-1",
      kind: "cdp",
      appId: "com.acme.hybrid",
      isWebView: true,
    });
    expect(table.forSerial(SERIAL)).toHaveLength(2);

    // Second native session conflicts (single UiAutomator owner).
    let nativeErr = "";
    try {
      table.acquire({
        serial: SERIAL,
        sessionId: "native-2",
        kind: "native",
        appId: "com.acme.hybrid",
      });
    } catch (err) {
      nativeErr = err instanceof Error ? err.message : String(err);
    }
    expect(nativeErr).toContain("native-device-leased");
    expect(nativeErr).toContain("native-1");
    expect(nativeErr).not.toContain(SERIAL);

    // Chrome conflicts with native session on a physical phone.
    expect(() =>
      table.acquire({
        serial: SERIAL,
        sessionId: "chrome-1",
        kind: "cdp",
      }),
    ).toThrow(/native-device-leased/);

    // Different WebView package conflicts on a physical phone.
    expect(() =>
      table.acquire({
        serial: SERIAL,
        sessionId: "wv-other",
        kind: "cdp",
        appId: "com.other.app",
        isWebView: true,
      }),
    ).toThrow(/native-device-leased/);

    await relWebView();
    await relWebView(); // idempotent
    await relNative();
    expect(table.size()).toBe(0);

    // Multiple Chrome sessions share one serial (tab isolation lives in attachLeases).
    const relChrome1 = table.acquire({ serial: SERIAL, sessionId: "c1", kind: "cdp" });
    const relChrome2 = table.acquire({ serial: SERIAL, sessionId: "c2", kind: "cdp" });
    expect(table.forSerial(SERIAL)).toHaveLength(2);
    await relChrome1();
    await relChrome2();
    expect(table.size()).toBe(0);
  });
});

describe("acquireAndroidTarget: tab isolation, incognito refusal, zero enumeration", () => {
  const fakeBrowser = {} as Browser;

  function buildSnapshot(): {
    snapshot: AndroidCdpBrowserSnapshot;
    bankingPage: Page;
    namedPage: Page;
    incognitoPage: Page;
  } {
    const bankingPage = fakePage("https://bank.example/accounts");
    const namedPage = fakePage("https://app.example/dashboard");
    const incognitoPage = fakePage("https://private.example/secret");
    const snapshot: AndroidCdpBrowserSnapshot = {
      incognitoContextIds: new Set(["incog-ctx-1"]),
      targets: [
        { targetId: "t-bank", type: "page", url: "https://bank.example/accounts" },
        { targetId: "t-named", type: "page", url: "https://app.example/dashboard" },
        {
          targetId: "t-incog",
          type: "page",
          url: "https://private.example/secret",
          browserContextId: "incog-ctx-1",
        },
      ],
      pagesByTargetId: new Map([
        ["t-bank", bankingPage],
        ["t-named", namedPage],
        ["t-incog", incognitoPage],
      ]),
    };
    return { snapshot, bankingPage, namedPage, incognitoPage };
  }

  it("opens a fresh tab by default in Chrome mode and never touches existing banking tabs", async () => {
    const leases = new AttachLeaseTable();
    const { snapshot } = buildSnapshot();
    const freshPage = fakePage("about:blank");

    const acquired = await acquireAndroidTarget(leases, fakeBrowser, {
      sessionId: "s-chrome",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => snapshot,
      createPage: async () => ({ targetId: "t-fresh", page: freshPage }),
    });

    expect(acquired.targetId).toBe("t-fresh");
    expect(acquired.created).toBe(true);
    expect(leases.get("s-chrome")?.owned).toBe(true);
  });

  it("attaches to an explicitly named non-incognito tab with owned=false and refuses already-leased targets", async () => {
    const leases = new AttachLeaseTable();
    const { snapshot, namedPage } = buildSnapshot();

    const first = await acquireAndroidTarget(leases, fakeBrowser, {
      sessionId: "s1",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: { targetUrl: "https://app.example/dashboard" },
      inspect: async () => snapshot,
    });
    expect(first.targetId).toBe("t-named");
    expect(first.page).toBe(namedPage);
    expect(first.created).toBe(false);
    expect(leases.get("s1")?.owned).toBe(false);

    let secondErr = "";
    try {
      await acquireAndroidTarget(leases, fakeBrowser, {
        sessionId: "s2",
        endpointKey: "android://emulator-5554",
        mode: { kind: "chrome" },
        selector: { targetId: "t-named" },
        inspect: async () => snapshot,
      });
    } catch (err) {
      secondErr = err instanceof Error ? err.message : String(err);
    }
    expect(secondErr).toContain("android-target-leased");
    expect(secondErr).toContain("s1");
    expect(secondErr).not.toContain("bank.example");
    expect(secondErr).not.toContain("private.example");
  });

  it("refuses incognito tabs and unmatched selectors without enumerating other tabs' URLs", async () => {
    const leases = new AttachLeaseTable();
    const { snapshot } = buildSnapshot();

    let incogErr = "";
    try {
      await acquireAndroidTarget(leases, fakeBrowser, {
        sessionId: "s-incog",
        endpointKey: "android://emulator-5554",
        mode: { kind: "chrome" },
        selector: { targetId: "t-incog" },
        inspect: async () => snapshot,
      });
    } catch (err) {
      incogErr = err instanceof Error ? err.message : String(err);
    }
    expect(incogErr).toContain("android-incognito-refused");
    expect(incogErr).not.toContain("bank.example");
    expect(incogErr).not.toContain("private.example");
    expect(incogErr).not.toContain("app.example");

    let missErr = "";
    try {
      await acquireAndroidTarget(leases, fakeBrowser, {
        sessionId: "s-miss",
        endpointKey: "android://emulator-5554",
        mode: { kind: "chrome" },
        selector: { targetUrl: "https://missing.example/" },
        inspect: async () => snapshot,
      });
    } catch (err) {
      missErr = err instanceof Error ? err.message : String(err);
    }
    expect(missErr).toContain("android-target-not-found");
    expect(missErr).not.toContain("bank.example");
    expect(missErr).not.toContain("private.example");
    expect(missErr).not.toContain("t-bank");
    expect(missErr).not.toContain("t-named");
  });

  it("attaches to WebView page targets without creating new tabs and matches exact URLs only", async () => {
    expect(androidTargetUrlsMatch("https://example.com/", "https://example.com")).toBe(true);
    expect(androidTargetUrlsMatch("https://example.com.evil.test/", "https://example.com")).toBe(
      false,
    );

    const leases = new AttachLeaseTable();
    const wvPage = fakePage("https://hybrid.example/home");
    const snapshot: AndroidCdpBrowserSnapshot = {
      incognitoContextIds: new Set(),
      targets: [{ targetId: "wv-1", type: "page", url: "https://hybrid.example/home" }],
      pagesByTargetId: new Map([["wv-1", wvPage]]),
    };

    const acquired = await acquireAndroidTarget(leases, fakeBrowser, {
      sessionId: "s-wv",
      endpointKey: "android-webview://emulator-5554/com.acme.hybrid",
      mode: { kind: "webview", appId: "com.acme.hybrid" },
      selector: {},
      inspect: async () => snapshot,
    });
    expect(acquired.targetId).toBe("wv-1");
    expect(acquired.created).toBe(false);
    expect(leases.get("s-wv")?.owned).toBe(false);
  });

  it("allows normal Chrome tabs when Target.getBrowserContexts returns [] with non-empty default browserContextId, and fails closed when getBrowserContexts fails", async () => {
    // 1. Real Chromium/Android Chrome returns { browserContextIds: [] } when 0 incognito
    //    windows are open, while default-context pages still carry a non-empty browserContextId.
    const defaultPage = fakePage("https://example.com/");
    const freshPage = fakePage("about:blank");
    const pageCdp = {
      send: vi.fn(async () => ({
        targetInfo: {
          targetId: "t-default",
          type: "page",
          url: "https://example.com/",
          browserContextId: "DEFAULT-CTX-1",
        },
      })),
      detach: vi.fn(async () => undefined),
    };
    const defaultContext = {
      pages: () => [defaultPage],
      newCDPSession: vi.fn(async () => pageCdp),
    } as unknown as BrowserContext;
    (defaultPage as unknown as { context: () => BrowserContext }).context = () => defaultContext;

    const browserZeroIncognito = {
      contexts: () => [defaultContext],
      newBrowserCDPSession: vi.fn(async () => ({
        send: vi.fn(async (method: string) => {
          if (method === "Target.getBrowserContexts") return { browserContextIds: [] };
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                {
                  targetId: "t-default",
                  type: "page",
                  url: "https://example.com/",
                  browserContextId: "DEFAULT-CTX-1",
                },
              ],
            };
          }
          return {};
        }),
        detach: vi.fn(async () => undefined),
      })),
    } as unknown as Browser;

    const snapZero = await inspectAndroidBrowserTargets(browserZeroIncognito);
    expect(snapZero.browserContextsKnown).toBe(true);
    expect(snapZero.incognitoContextIds.size).toBe(0);
    expect(snapZero.defaultContext).toBe(defaultContext);
    expect(
      isIncognitoTarget({ browserContextId: "DEFAULT-CTX-1" }, snapZero.incognitoContextIds, {
        browserContextsKnown: true,
      }),
    ).toBe(false);

    const leases = new AttachLeaseTable();
    const opened = await acquireAndroidTarget(leases, browserZeroIncognito, {
      sessionId: "s-zero-incog",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => snapZero,
      createPage: async () => ({
        targetId: "t-new",
        page: freshPage,
        browserContextId: "DEFAULT-CTX-1",
      }),
    });
    expect(opened.targetId).toBe("t-new");
    expect(opened.created).toBe(true);

    // 2. When Target.getBrowserContexts itself fails (returns null), fail closed in Chrome mode.
    const browserCtxFailed = {
      contexts: () => [defaultContext],
      newBrowserCDPSession: vi.fn(async () => ({
        send: vi.fn(async (method: string) => {
          if (method === "Target.getBrowserContexts") throw new Error("CDP error");
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                {
                  targetId: "t-default",
                  type: "page",
                  url: "https://example.com/",
                  browserContextId: "DEFAULT-CTX-1",
                },
              ],
            };
          }
          return {};
        }),
        detach: vi.fn(async () => undefined),
      })),
    } as unknown as Browser;

    const snapFailed = await inspectAndroidBrowserTargets(browserCtxFailed);
    expect(snapFailed.browserContextsKnown).toBe(false);
    expect(
      isIncognitoTarget({ browserContextId: "DEFAULT-CTX-1" }, snapFailed.incognitoContextIds, {
        browserContextsKnown: false,
      }),
    ).toBe(true);
    await expect(
      acquireAndroidTarget(leases, browserCtxFailed, {
        sessionId: "s-fail-closed",
        endpointKey: "android://emulator-5554",
        mode: { kind: "chrome" },
        selector: {},
        inspect: async () => snapFailed,
      }),
    ).rejects.toThrow(/android-incognito-refused/);

    // 3. WebView targets without browserContextId still attach even if getBrowserContexts is absent,
    //    and non-page targets like service_worker are ignored.
    const wvPage = fakePage("https://hybrid.example/wv");
    const snapWvNoCtx: AndroidCdpBrowserSnapshot = {
      incognitoContextIds: new Set(),
      browserContextsKnown: false,
      targets: [
        { targetId: "sw-1", type: "service_worker", url: "https://hybrid.example/sw.js" },
        { targetId: "wv-2", type: "webview", url: "https://hybrid.example/wv" },
      ],
      pagesByTargetId: new Map([["wv-2", wvPage]]),
    };
    const wvPicked = await acquireAndroidTarget(leases, fakeBrowser, {
      sessionId: "s-wv-nocontext",
      endpointKey: "android-webview://emulator-5554/com.acme.hybrid",
      mode: { kind: "webview", appId: "com.acme.hybrid" },
      selector: {},
      inspect: async () => snapWvNoCtx,
    });
    expect(wvPicked.targetId).toBe("wv-2");

    // 4. Playwright connectOverCDP folds externally-created incognito pages onto its
    //    single default BrowserContext. When both normal and incognito pages live in
    //    that context, defaultContext must remain usable for fresh non-incognito tabs
    //    while the incognito page itself stays refused; when ONLY incognito pages exist
    //    in that context, defaultContext must be omitted and Chrome mode fails closed.
    const normalTab = fakePage("https://bank.example/accounts");
    const incogTab = fakePage("https://private.example/secret");
    const freshAfterIncog = fakePage("about:blank");
    const mixedContext = {
      pages: () => [normalTab, incogTab],
      newCDPSession: vi.fn(async (p: Page) => ({
        send: vi.fn(async () => ({
          targetInfo:
            p === incogTab
              ? {
                  targetId: "t-mixed-incog",
                  type: "page",
                  url: "https://private.example/secret",
                  browserContextId: "INCOG-MIXED",
                }
              : {
                  targetId: "t-mixed-normal",
                  type: "page",
                  url: "https://bank.example/accounts",
                  browserContextId: "DEFAULT-CTX-1",
                },
        })),
        detach: vi.fn(async () => undefined),
      })),
    } as unknown as BrowserContext;
    (normalTab as unknown as { context: () => BrowserContext }).context = () => mixedContext;
    (incogTab as unknown as { context: () => BrowserContext }).context = () => mixedContext;

    const browserMixed = {
      contexts: () => [mixedContext],
      newBrowserCDPSession: vi.fn(async () => ({
        send: vi.fn(async (method: string) => {
          if (method === "Target.getBrowserContexts") {
            return { browserContextIds: ["INCOG-MIXED"] };
          }
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                {
                  targetId: "t-mixed-normal",
                  type: "page",
                  url: "https://bank.example/accounts",
                  browserContextId: "DEFAULT-CTX-1",
                },
                {
                  targetId: "t-mixed-incog",
                  type: "page",
                  url: "https://private.example/secret",
                  browserContextId: "INCOG-MIXED",
                },
              ],
            };
          }
          return {};
        }),
        detach: vi.fn(async () => undefined),
      })),
    } as unknown as Browser;

    const snapMixed = await inspectAndroidBrowserTargets(browserMixed);
    expect(snapMixed.defaultContext).toBe(mixedContext);

    const openedMixed = await acquireAndroidTarget(leases, browserMixed, {
      sessionId: "s-mixed-fresh",
      endpointKey: "android://device-mixed",
      mode: { kind: "chrome" },
      selector: {},
      inspect: async () => snapMixed,
      createPage: async () => ({
        targetId: "t-mixed-new",
        page: freshAfterIncog,
        browserContextId: "DEFAULT-CTX-1",
      }),
    });
    expect(openedMixed.targetId).toBe("t-mixed-new");
    expect(openedMixed.created).toBe(true);

    await expect(
      acquireAndroidTarget(leases, browserMixed, {
        sessionId: "s-mixed-incog-pick",
        endpointKey: "android://device-mixed",
        mode: { kind: "chrome" },
        selector: { targetId: "t-mixed-incog" },
        inspect: async () => snapMixed,
      }),
    ).rejects.toThrow(/android-incognito-refused/);

    // Incognito-only context (zero normal pages) must still fail closed.
    const incogOnlyCtx = {
      pages: () => [incogTab],
      newCDPSession: mixedContext.newCDPSession,
    } as unknown as BrowserContext;
    (incogTab as unknown as { context: () => BrowserContext }).context = () => incogOnlyCtx;
    const browserIncogOnly = {
      contexts: () => [incogOnlyCtx],
      newBrowserCDPSession: browserMixed.newBrowserCDPSession,
    } as unknown as Browser;
    const snapIncogOnly = await inspectAndroidBrowserTargets(browserIncogOnly);
    expect(snapIncogOnly.defaultContext).toBeUndefined();
    await expect(
      acquireAndroidTarget(leases, browserIncogOnly, {
        sessionId: "s-incog-only",
        endpointKey: "android://device-incog-only",
        mode: { kind: "chrome" },
        selector: {},
        inspect: async () => snapIncogOnly,
      }),
    ).rejects.toThrow(/android-incognito-refused/);
  });
});

describe("extractWsUrl validation and Android WebView normalization", () => {
  it("normalizes portless localhost and IPv6 loopback URLs to the forwarded port and refuses hostile endpoints", () => {
    expect(
      extractWsUrl({ webSocketDebuggerUrl: "ws://localhost/devtools/browser/wv-1?foo=bar" }, 9333),
    ).toBe("ws://127.0.0.1:9333/devtools/browser/wv-1?foo=bar");

    expect(
      extractWsUrl({ webSocketDebuggerUrl: "ws://[::1]:9333/devtools/browser/v6" }, 9333),
    ).toBe("ws://127.0.0.1:9333/devtools/browser/v6");

    // Hostile non-loopback host refused.
    expect(() =>
      extractWsUrl({ webSocketDebuggerUrl: "ws://evil.example:9333/devtools/browser/x" }, 9333),
    ).toThrow(ChromeSocketUnreachableError);

    // Mismatched local port refused (SSRF to another local service).
    expect(() =>
      extractWsUrl({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" }, 9333),
    ).toThrow(ChromeSocketUnreachableError);

    // Non-ws schemes refused.
    expect(() =>
      extractWsUrl({ webSocketDebuggerUrl: "wss://127.0.0.1:9333/devtools/browser/x" }, 9333),
    ).toThrow(ChromeSocketUnreachableError);
    expect(() =>
      extractWsUrl({ webSocketDebuggerUrl: "http://127.0.0.1:9333/devtools/browser/x" }, 9333),
    ).toThrow(ChromeSocketUnreachableError);
  });
});

describe("mid-attach failure cleanup and adb devices transport masking", () => {
  it("closes created owned tab and drops attachLeases entry BEFORE teardown when newCDPSession rejects", async () => {
    const order: string[] = [];
    const leases = new AttachLeaseTable();
    const createdPage = {
      isClosed: () => false,
      url: () => "about:blank",
      close: vi.fn(async () => {
        order.push("page.close");
      }),
      context: () => ({
        newCDPSession: vi.fn(async () => {
          throw new Error("Target closed mid-attach");
        }),
      }),
    } as unknown as Page;

    const handles: AndroidAttachHandles = {
      browser: {
        close: vi.fn(async () => {
          order.push("browser.close");
        }),
      } as unknown as Browser,
      localPort: 9444,
      serial: "emulator-5554",
      deviceClass: "emulator",
      endpointKey: "android://emulator-5554",
      mode: { kind: "chrome" },
      socket: "localabstract:chrome_devtools_remote",
      removeForward: vi.fn(async () => {
        order.push("removeForward");
      }),
      releaseLease: vi.fn(async () => {
        order.push("releaseLease");
      }),
    };

    await expect(
      bindAndroidSessionHandles(handles, {
        sessionId: "s-mid-fail",
        selector: {},
        leases,
        acquire: async (tbl, _browser, opts) => {
          tbl.claim({
            sessionId: opts.sessionId,
            targetId: "t-owned-new",
            endpoint: opts.endpointKey,
            owned: true,
          });
          return { targetId: "t-owned-new", page: createdPage, created: true };
        },
      }),
    ).rejects.toThrow(/Target closed mid-attach/);

    expect(leases.get("s-mid-fail")).toBeUndefined();
    expect(order).toEqual(["page.close", "browser.close", "removeForward", "releaseLease"]);
  });

  it("masks wireless host:port errors from adb devices before device selection", async () => {
    const adapter = new AndroidCdpAdapter({
      runAdb: vi.fn(async () => {
        throw new Error("adb devices failed: cannot connect to 192.168.1.99:5555");
      }),
      env: {},
    });

    let errMsg = "";
    try {
      await adapter.discoverDevice();
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).not.toContain("192.168.1.99:5555");
    expect(errMsg).toContain("<host:port>");
  });
});

describe("close-during-start race safety: AndroidCdpAdapter + SessionRegistry", () => {
  it("cleans up browser, adb forward, and shared lease when aborted mid-connect", async () => {
    const calls: string[][] = [];
    const leaseTable = new AndroidDeviceLeaseTable();
    const controller = new AbortController();

    let connectEntered!: () => void;
    const connectReady = new Promise<void>((r) => {
      connectEntered = r;
    });
    let releaseConnect!: (browser: Browser) => void;
    const fakeBrowserClose = vi.fn(async () => undefined);
    const mockBrowser = { close: fakeBrowserClose } as unknown as Browser;

    const adapter = new AndroidCdpAdapter({
      runAdb: vi.fn(async (args: readonly string[]) => {
        calls.push([...args]);
        if (args[0] === "devices") return "List of devices attached\nemulator-5554\tdevice\n";
        return "";
      }),
      fetchJson: vi.fn(async () => ({
        webSocketDebuggerUrl: "ws://127.0.0.1:9555/devtools/browser/test",
      })),
      pickPort: async () => 9555,
      connectOverCdp: vi.fn(
        () =>
          new Promise<Browser>((resolve) => {
            releaseConnect = resolve;
            connectEntered();
          }),
      ),
      env: {},
    });

    const attachPromise = adapter.attach({
      sessionId: "race-session",
      leaseTable,
      signal: controller.signal,
    });

    await connectReady;
    // Close fires while connectOverCDP is in flight.
    controller.abort();
    releaseConnect(mockBrowser);

    await expect(attachPromise).rejects.toThrow(/android-attach-aborted/);
    expect(fakeBrowserClose).toHaveBeenCalledTimes(1);
    expect(calls).toContainEqual(["-s", "emulator-5554", "forward", "--remove", "tcp:9555"]);
    expect(leaseTable.size()).toBe(0);
  });

  it("SessionRegistry.close() during in-flight start tears down the resolved entry instead of leaking it", async () => {
    let factoryEntered!: () => void;
    const factoryReady = new Promise<void>((r) => {
      factoryEntered = r;
    });
    let resolveFactory!: (entry: SessionEntry) => void;
    const teardown = vi.fn(async () => undefined);

    const registry = new SessionRegistry(
      () =>
        new Promise<SessionEntry>((resolve) => {
          resolveFactory = resolve;
          factoryEntered();
        }),
      teardown,
    );

    const startPromise = registry.get("slow-android");
    await factoryReady;

    const closePromise = registry.close("slow-android");
    resolveFactory({ id: "slow-android" } as unknown as SessionEntry);

    await expect(closePromise).resolves.toBe(true);
    await expect(startPromise).rejects.toThrow(/session-closed-during-start/);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(registry.has("slow-android")).toBe(false);
  });
});

describe("inspectAndroidBrowserTargets over a browser that stops answering", () => {
  it.each(["Target.getBrowserContexts", "Target.getTargets"])(
    "fails at the limit when %s has no answer, and detaches",
    async (stuck) => {
      vi.useFakeTimers();
      try {
        const detach = vi.fn(async () => undefined);
        const browser = {
          contexts: () => [],
          newBrowserCDPSession: async () => ({
            send: (method: string) =>
              method === stuck ? new Promise(() => undefined) : Promise.resolve({}),
            detach,
          }),
        } as unknown as Browser;
        const refused = expect(inspectAndroidBrowserTargets(browser)).rejects.toBeInstanceOf(
          DeadlineError,
        );
        await vi.advanceTimersByTimeAsync(CDP_OPEN_MS);
        await refused;
        expect(detach).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
