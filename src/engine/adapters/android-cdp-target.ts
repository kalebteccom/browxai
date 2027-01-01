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
import { browserAnswer, openCdp, targetInfoOf } from "../../util/cdp-open.js";
import { DeadlineError, teardownCall, withDeadline } from "../../util/deadline.js";
import { log } from "../../util/logging.js";
import {
  ATTACH_TARGET_CALL_TIMEOUT_MS,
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
  /** True when `Target.getBrowserContexts` succeeded; false fails closed for
   *  targets carrying a `browserContextId` and for Chrome mode. Defaults to true
   *  in synthetic snapshots that omit it. */
  readonly browserContextsKnown?: boolean;
  /** Optional `defaultBrowserContextId` returned by `Target.getBrowserContexts`. */
  readonly defaultBrowserContextId?: string;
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
  const tail = next.catch(() => undefined);
  androidAcquisitions.set(endpointKey, tail);
  void tail.finally(() => {
    if (androidAcquisitions.get(endpointKey) === tail) {
      androidAcquisitions.delete(endpointKey);
    }
  });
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

export interface IncognitoCheckOptions {
  readonly browserContextsKnown?: boolean;
  readonly defaultBrowserContextId?: string;
}

/** Decide whether a CDP target belongs to an incognito / non-default context.
 *
 *  In Chromium CDP, `Target.getBrowserContexts` returns ONLY non-default
 *  (incognito) context IDs, so `{ browserContextIds: [] }` is normal when zero
 *  incognito windows are open, even though default-context pages still carry a
 *  non-empty `browserContextId`. When `Target.getBrowserContexts` succeeded
 *  (`browserContextsKnown !== false`), a target is incognito iff its
 *  `browserContextId` is listed in `incognitoContextIds` (and is not
 *  `defaultBrowserContextId`). When `Target.getBrowserContexts` failed
 *  (`browserContextsKnown === false`), any target with a `browserContextId`
 *  fails closed as incognito. */
export function isIncognitoTarget(
  target: { readonly browserContextId?: string },
  incognitoContextIds: ReadonlySet<string>,
  opts: IncognitoCheckOptions = {},
): boolean {
  if (!target.browserContextId) return false;
  if (opts.browserContextsKnown === false) return true;
  if (opts.defaultBrowserContextId && target.browserContextId === opts.defaultBrowserContextId) {
    return false;
  }
  return incognitoContextIds.has(target.browserContextId);
}

function snapshotIncognitoOpts(snapshot: AndroidCdpBrowserSnapshot): IncognitoCheckOptions {
  return {
    ...(snapshot.browserContextsKnown !== undefined
      ? { browserContextsKnown: snapshot.browserContextsKnown }
      : {}),
    ...(snapshot.defaultBrowserContextId !== undefined
      ? { defaultBrowserContextId: snapshot.defaultBrowserContextId }
      : {}),
  };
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
  const info = await targetInfoOf(page.context(), page);
  return {
    targetId: info.targetId,
    type: info.type ?? "page",
    url: info.url ?? page.url(),
    ...(info.browserContextId ? { browserContextId: info.browserContextId } : {}),
  };
}

/** The browser's answer, or null when it refuses the command. One that never answers
 *  fails the attach. */
function answerOrNull(answer: Promise<unknown>): Promise<unknown> {
  return browserAnswer(answer).catch((err: unknown) => {
    if (err instanceof DeadlineError) throw err;
    return null;
  });
}

/** Inspect targets and incognito contexts on an attached Chromium/Android browser. */
export async function inspectAndroidBrowserTargets(
  browser: Browser,
): Promise<AndroidCdpBrowserSnapshot> {
  const incognitoContextIds = new Set<string>();
  const targets: AndroidCdpTargetInfo[] = [];
  let browserContextsKnown = false;
  let defaultBrowserContextId: string | undefined;

  const browserCdp = await openCdp(() => browser.newBrowserCDPSession());
  try {
    const ctxResp = (await answerOrNull(browserCdp.send("Target.getBrowserContexts"))) as {
      browserContextIds?: string[];
      defaultBrowserContextId?: string;
    } | null;
    if (ctxResp !== null && Array.isArray(ctxResp.browserContextIds)) {
      browserContextsKnown = true;
      if (typeof ctxResp.defaultBrowserContextId === "string" && ctxResp.defaultBrowserContextId) {
        defaultBrowserContextId = ctxResp.defaultBrowserContextId;
      }
      for (const id of ctxResp.browserContextIds) {
        if (id && id !== defaultBrowserContextId) incognitoContextIds.add(id);
      }
    }

    const targetsResp = (await answerOrNull(browserCdp.send("Target.getTargets"))) as {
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
    await teardownCall(browserCdp.detach());
  }

  const incognitoOpts: IncognitoCheckOptions = {
    browserContextsKnown,
    ...(defaultBrowserContextId ? { defaultBrowserContextId } : {}),
  };
  const pagesByTargetId = new Map<string, Page>();
  const incognitoOnlyContexts = new Set<BrowserContext>();
  const contexts = browser.contexts();

  for (const ctx of contexts) {
    let hasNonIncognito = false;
    let hasIncognito = false;
    for (const page of ctx.pages()) {
      if (page.isClosed()) continue;
      const info = await pageTargetInfo(page).catch((err: unknown) => {
        if (err instanceof DeadlineError) throw err;
        return undefined;
      });
      if (!info) continue;
      pagesByTargetId.set(info.targetId, page);
      if (isIncognitoTarget(info, incognitoContextIds, incognitoOpts)) {
        hasIncognito = true;
      } else {
        hasNonIncognito = true;
      }
      if (!targets.some((t) => t.targetId === info.targetId)) {
        targets.push(info);
      }
    }
    // Over CDP (`connectOverCDP`), Playwright attaches externally-created
    // incognito pages onto its single `_defaultContext` (whose own
    // `_browserContextId` is undefined, so `newPage()` still creates a
    // non-incognito tab). Only treat a context as incognito-only when every
    // live page it holds is incognito and it holds zero non-incognito pages.
    if (hasIncognito && !hasNonIncognito) {
      incognitoOnlyContexts.add(ctx);
    }
  }

  const defaultContext = contexts.find((ctx) => !incognitoOnlyContexts.has(ctx));
  return {
    incognitoContextIds,
    browserContextsKnown,
    ...(defaultBrowserContextId ? { defaultBrowserContextId } : {}),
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
  const opening = ctx.newPage();
  let page: Page;
  try {
    page = await withDeadline(opening, ATTACH_TARGET_CALL_TIMEOUT_MS, "android-cdp-new-page");
  } catch (err) {
    if (err instanceof DeadlineError) {
      void opening.then(
        (late) => teardownCall(late.close()),
        () => undefined,
      );
    }
    throw err;
  }
  let info: AndroidCdpTargetInfo | undefined;
  try {
    info = await pageTargetInfo(page);
  } catch (err) {
    await teardownCall(page.close());
    if (err instanceof DeadlineError) throw err;
    info = undefined;
  }
  if (!info) {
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

function isAttachableTargetType(type: string, mode: AndroidCdpTargetMode): boolean {
  if (type === "page") return true;
  return mode.kind === "webview" && type === "webview";
}

function selectExplicitTarget(
  snapshot: AndroidCdpBrowserSnapshot,
  held: readonly AttachLease[],
  mode: AndroidCdpTargetMode,
  selector: AndroidCdpTargetSelector,
): { targetId: string; page: Page } {
  const pageTargets = snapshot.targets.filter((t) => isAttachableTargetType(t.type, mode));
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
  const incognitoOpts = snapshotIncognitoOpts(snapshot);
  const nonIncognito = matching.filter(
    (t) => !isIncognitoTarget(t, snapshot.incognitoContextIds, incognitoOpts),
  );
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
  const pageTargets = snapshot.targets.filter((t) => t.type === "page" || t.type === "webview");
  if (pageTargets.length === 0) {
    throw new Error(
      "android-webview-no-target: the WebView DevTools socket is open, but no active WebView " +
        "page target is loaded yet. Navigate to a WebView screen inside the app and try again.",
    );
  }

  const incognitoOpts = snapshotIncognitoOpts(snapshot);
  const nonIncognito = pageTargets.filter(
    (t) => !isIncognitoTarget(t, snapshot.incognitoContextIds, incognitoOpts),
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
    const incognitoOpts = snapshotIncognitoOpts(snapshot);
    if (opts.mode.kind === "chrome" && snapshot.browserContextsKnown === false) {
      throw new Error(
        "android-incognito-refused: could not verify non-incognito browser contexts via CDP " +
          "`Target.getBrowserContexts`; failing closed to keep incognito tabs isolated.",
      );
    }
    const hasSelector = Boolean(opts.selector.targetId || opts.selector.targetUrl);

    if (hasSelector) {
      const picked = selectExplicitTarget(snapshot, held, opts.mode, opts.selector);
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
    if (isIncognitoTarget(created, snapshot.incognitoContextIds, incognitoOpts)) {
      await teardownCall(created.page.close());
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
