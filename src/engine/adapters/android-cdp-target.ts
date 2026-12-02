// Tab / target selection and incognito isolation for the `android` engine
// (Chrome-on-Android and Android WebView over adb + CDP).
//
// Security posture:
//   - Phone Chrome holds the user's real signed-in sessions (banking, mail,
//     password managers). By default, Chrome mode NEVER attaches to a
//     pre-existing tab: it opens a fresh tab in the default (non-incognito)
//     context and closes that tab on session teardown.
//   - Attaching to a pre-existing Chrome tab requires the operator to name it
//     explicitly via env-only `BROWX_ANDROID_TARGET_ID` or
//     `BROWX_ANDROID_TARGET_URL`.
//   - Incognito / non-default browser contexts are ALWAYS refused
//     (`android-incognito-refused`), even when explicitly named.
//   - Unrelated open tabs' URLs, titles, and target IDs are NEVER enumerated
//     in tool results, error messages, or logs.
//   - WebView sockets (`webview_devtools_remote_<pid>`) cannot create new
//     targets over CDP, so WebView mode attaches to a non-incognito `page`
//     target exposed by that app's socket (optionally filtered by selector)
//     and leaves the WebView open on detach (`owned: false`).

import type { Browser, BrowserContext, Page } from "playwright-core";
import { log } from "../../util/logging.js";
import {
  attachPoolExhausted,
  attachPoolMax,
  attachTargetCreationUnavailable,
  attachTargetGone,
  type AcquiredTarget,
  type AttachLease,
  type AttachLeaseTable,
} from "../../session/attach-pool.js";
import type { AndroidCdpTargetMode, AndroidCdpTargetSelector } from "./android-cdp-policy.js";

export interface AndroidCdpTargetInfo {
  readonly targetId: string;
  readonly type: string;
  readonly url: string;
  readonly browserContextId?: string;
}

export interface AndroidCdpBrowserSnapshot {
  /** Non-default (incognito / isolated) browser context IDs from `Target.getBrowserContexts`. */
  readonly incognitoContextIds: ReadonlySet<string>;
  /** All protocol targets from `Target.getTargets`. */
  readonly targets: readonly AndroidCdpTargetInfo[];
  /** Live Playwright pages indexed by their CDP `targetId`. */
  readonly pagesByTargetId: ReadonlyMap<string, Page>;
  /** Non-incognito default `BrowserContext` when available for `newPage()`. */
  readonly defaultContext?: BrowserContext;
}

export interface AcquireAndroidTargetOptions {
  readonly sessionId: string;
  readonly endpointKey: string;
  readonly mode: AndroidCdpTargetMode;
  readonly selector: AndroidCdpTargetSelector;
  /** Optional unit-test seam replacing real CDP target inspection. */
  readonly inspect?: (browser: Browser) => Promise<AndroidCdpBrowserSnapshot>;
  /** Optional unit-test seam replacing `defaultContext.newPage()` + targetId lookup. */
  readonly createPage?: (
    browser: Browser,
    snapshot: AndroidCdpBrowserSnapshot,
  ) => Promise<{ targetId: string; page: Page; browserContextId?: string }>;
}

const androidAcquisitions = new Map<string, Promise<unknown>>();

function serializeAndroidAcquire<T>(endpointKey: string, run: () => Promise<T>): Promise<T> {
  const prior = androidAcquisitions.get(endpointKey) ?? Promise.resolve();
  const next = prior.then(run, run);
  androidAcquisitions.set(
    endpointKey,
    next.catch(() => undefined),
  );
  return next;
}

/** Exact URL comparison (either verbatim or normalized `new URL(u).href`).
 *  Never performs prefix or substring matching. */
export function androidTargetUrlsMatch(candidateUrl: string, wantedUrl: string): boolean {
  const a = candidateUrl.trim();
  const b = wantedUrl.trim();
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

export function isIncognitoTarget(
  target: { readonly browserContextId?: string },
  incognitoContextIds: ReadonlySet<string>,
): boolean {
  if (!target.browserContextId) return false;
  return incognitoContextIds.size === 0 || incognitoContextIds.has(target.browserContextId);
}

function matchesSelector(
  target: { readonly targetId: string; readonly url: string },
  selector: AndroidCdpTargetSelector,
): boolean {
  if (selector.targetId && target.targetId !== selector.targetId) return false;
  if (selector.targetUrl && !androidTargetUrlsMatch(target.url, selector.targetUrl)) return false;
  return true;
}

async function pageTargetInfo(page: Page): Promise<AndroidCdpTargetInfo | undefined> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { targetInfo } = (await cdp.send("Target.getTargetInfo")) as {
      targetInfo: { targetId: string; type?: string; url?: string; browserContextId?: string };
    };
    return {
      targetId: targetInfo.targetId,
      type: targetInfo.type ?? "page",
      url: targetInfo.url ?? page.url(),
      ...(targetInfo.browserContextId ? { browserContextId: targetInfo.browserContextId } : {}),
    };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Inspect targets and incognito contexts on an attached Chromium/Android browser. */
export async function inspectAndroidBrowserTargets(
  browser: Browser,
): Promise<AndroidCdpBrowserSnapshot> {
  const incognitoContextIds = new Set<string>();
  const targets: AndroidCdpTargetInfo[] = [];

  const browserCdp = await browser.newBrowserCDPSession();
  try {
    const ctxResp = (await browserCdp.send("Target.getBrowserContexts").catch(() => null)) as {
      browserContextIds?: string[];
    } | null;
    for (const id of ctxResp?.browserContextIds ?? []) {
      if (id) incognitoContextIds.add(id);
    }

    const targetsResp = (await browserCdp.send("Target.getTargets").catch(() => null)) as {
      targetInfos?: Array<{
        targetId: string;
        type?: string;
        url?: string;
        browserContextId?: string;
      }>;
    } | null;
    for (const info of targetsResp?.targetInfos ?? []) {
      if (!info.targetId) continue;
      targets.push({
        targetId: info.targetId,
        type: info.type ?? "other",
        url: info.url ?? "",
        ...(info.browserContextId ? { browserContextId: info.browserContextId } : {}),
      });
    }
  } finally {
    await browserCdp.detach().catch(() => undefined);
  }

  const pagesByTargetId = new Map<string, Page>();
  const incognitoContexts = new Set<BrowserContext>();
  const contexts = browser.contexts();

  for (const ctx of contexts) {
    for (const page of ctx.pages()) {
      if (page.isClosed()) continue;
      const info = await pageTargetInfo(page).catch(() => undefined);
      if (!info) continue;
      pagesByTargetId.set(info.targetId, page);
      if (isIncognitoTarget(info, incognitoContextIds)) {
        incognitoContexts.add(ctx);
      }
      if (!targets.some((t) => t.targetId === info.targetId)) {
        targets.push(info);
      }
    }
  }

  const defaultContext = contexts.find((ctx) => !incognitoContexts.has(ctx));
  return {
    incognitoContextIds,
    targets,
    pagesByTargetId,
    ...(defaultContext ? { defaultContext } : {}),
  };
}

async function defaultCreateChromePage(
  browser: Browser,
  snapshot: AndroidCdpBrowserSnapshot,
): Promise<{ targetId: string; page: Page; browserContextId?: string }> {
  const ctx = snapshot.defaultContext;
  if (!ctx) {
    if (browser.contexts().length > 0) {
      throw new Error(
        "android-incognito-refused: only incognito browser contexts are available on Android Chrome. " +
          "Open a standard non-incognito Chrome window before attaching.",
      );
    }
    throw new Error(
      "android-target-not-found: no default non-incognito Chrome context is available to open a new tab.",
    );
  }
  const page = await ctx.newPage();
  const info = await pageTargetInfo(page).catch(() => undefined);
  if (!info) {
    await page.close().catch(() => undefined);
    throw new Error("android-target-not-found: could not read CDP target info for the new tab.");
  }
  return {
    targetId: info.targetId,
    page,
    ...(info.browserContextId ? { browserContextId: info.browserContextId } : {}),
  };
}

function holderForTarget(held: readonly AttachLease[], targetId: string): AttachLease | undefined {
  return held.find((lease) => lease.targetId === targetId);
}

function selectExplicitTarget(
  snapshot: AndroidCdpBrowserSnapshot,
  held: readonly AttachLease[],
  selector: AndroidCdpTargetSelector,
): { targetId: string; page: Page } {
  const pageTargets = snapshot.targets.filter((t) => t.type === "page");
  const matching = pageTargets.filter((t) => matchesSelector(t, selector));

  if (matching.length === 0) {
    throw new Error(
      "android-target-not-found: no open non-incognito Android target matched the configured " +
        "selector (BROWX_ANDROID_TARGET_ID / BROWX_ANDROID_TARGET_URL). Other open tabs are " +
        "intentionally not enumerated.",
    );
  }

  // Check for an incognito match first so explicitly targeting an incognito
  // tab always produces an explicit incognito refusal.
  const nonIncognito = matching.filter((t) => !isIncognitoTarget(t, snapshot.incognitoContextIds));
  if (nonIncognito.length === 0) {
    throw new Error(
      "android-incognito-refused: refused to attach to an incognito context on Android. " +
        "Incognito tabs are isolated from agent sessions, and other tabs are not enumerated.",
    );
  }

  for (const candidate of nonIncognito) {
    const owner = holderForTarget(held, candidate.targetId);
    if (owner) continue;
    const page = snapshot.pagesByTargetId.get(candidate.targetId);
    if (page && !page.isClosed()) {
      return { targetId: candidate.targetId, page };
    }
  }

  const leasedOwner = nonIncognito
    .map((t) => holderForTarget(held, t.targetId))
    .find((l): l is AttachLease => l !== undefined);
  if (leasedOwner) {
    throw new Error(
      `android-target-leased: the selected Android target is already leased by session ` +
        `"${leasedOwner.sessionId}". Close that session before attaching to the same target.`,
    );
  }

  throw new Error(
    "android-target-not-found: the matched Android target is no longer attached as an open page. " +
      "Other open tabs are intentionally not enumerated.",
  );
}

function selectWebViewTarget(
  snapshot: AndroidCdpBrowserSnapshot,
  held: readonly AttachLease[],
  endpointKey: string,
): { targetId: string; page: Page } {
  const pageTargets = snapshot.targets.filter((t) => t.type === "page");
  if (pageTargets.length === 0) {
    throw new Error(
      "android-webview-no-target: the WebView DevTools socket is open, but no active WebView " +
        "page target is loaded yet. Navigate to a WebView screen inside the app and try again.",
    );
  }

  const nonIncognito = pageTargets.filter(
    (t) => !isIncognitoTarget(t, snapshot.incognitoContextIds),
  );
  if (nonIncognito.length === 0) {
    throw new Error(
      "android-incognito-refused: refused to attach because only incognito targets are exposed.",
    );
  }

  const taken = new Set(held.map((l) => l.targetId));
  for (const candidate of nonIncognito) {
    if (taken.has(candidate.targetId)) continue;
    const page = snapshot.pagesByTargetId.get(candidate.targetId);
    if (page && !page.isClosed()) {
      return { targetId: candidate.targetId, page };
    }
  }

  if (held.length > 0) {
    throw attachTargetCreationUnavailable(endpointKey, held);
  }

  throw new Error(
    "android-webview-no-target: no live attachable WebView page target is open on this socket.",
  );
}

/** Acquire an isolated Android Chrome or WebView target and record its lease
 *  in `leases`. Never enumerates unrelated tabs' URLs or titles in errors. */
export function acquireAndroidTarget(
  leases: AttachLeaseTable,
  browser: Browser,
  opts: AcquireAndroidTargetOptions,
): Promise<AcquiredTarget> {
  return serializeAndroidAcquire(opts.endpointKey, async () => {
    const reclaimed = leases.reclaimExpired(opts.endpointKey);
    if (reclaimed.length > 0) {
      log.warn(
        `attach pool: reclaimed ${reclaimed.length} idle lease(s) on ${opts.endpointKey}: ` +
          reclaimed.map((l) => `${l.sessionId}->${l.targetId}`).join(", "),
      );
    }

    const held = leases.forEndpoint(opts.endpointKey);
    const ceiling = attachPoolMax();
    if (held.length >= ceiling) {
      throw attachPoolExhausted(opts.endpointKey, ceiling, held);
    }

    const inspect = opts.inspect ?? inspectAndroidBrowserTargets;
    const snapshot = await inspect(browser);
    const hasSelector = Boolean(opts.selector.targetId || opts.selector.targetUrl);

    if (hasSelector) {
      const picked = selectExplicitTarget(snapshot, held, opts.selector);
      if (picked.page.isClosed()) throw attachTargetGone(opts.sessionId, picked.targetId);
      leases.claim({
        sessionId: opts.sessionId,
        targetId: picked.targetId,
        endpoint: opts.endpointKey,
        owned: false,
      });
      return { targetId: picked.targetId, page: picked.page, created: false };
    }

    if (opts.mode.kind === "webview") {
      const picked = selectWebViewTarget(snapshot, held, opts.endpointKey);
      if (picked.page.isClosed()) throw attachTargetGone(opts.sessionId, picked.targetId);
      leases.claim({
        sessionId: opts.sessionId,
        targetId: picked.targetId,
        endpoint: opts.endpointKey,
        owned: false,
      });
      return { targetId: picked.targetId, page: picked.page, created: false };
    }

    // Chrome default: always open a fresh tab in the default non-incognito
    // context, never touching the user's existing tabs.
    const createPage = opts.createPage ?? defaultCreateChromePage;
    const created = await createPage(browser, snapshot);
    if (isIncognitoTarget(created, snapshot.incognitoContextIds)) {
      await created.page.close().catch(() => undefined);
      throw new Error(
        "android-incognito-refused: newly created tab resolved into an incognito browser context " +
          "and was closed immediately.",
      );
    }
    if (created.page.isClosed()) throw attachTargetGone(opts.sessionId, created.targetId);
    leases.claim({
      sessionId: opts.sessionId,
      targetId: created.targetId,
      endpoint: opts.endpointKey,
      owned: true,
    });
    return { targetId: created.targetId, page: created.page, created: true };
  });
}
