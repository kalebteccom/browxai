// BYOB / CDP-attach primitives — the per-engine attach bodies the engine modules
// (adapters/<engine>.engine.ts) call from their `makeAdapter` byob branch. Split
// out of byob.ts so the engine-registration graph (register-engines → the engine
// modules → here) does NOT cycle back through `byob.ts`'s `openByobSession` (which
// imports the registry + register-engines for its mode dispatch).
//
// Off by default; the canonical entrypoint must opt in via BROWX_ATTACH_CDP=<loopback>.
// Loopback-only (127.0.0.1 / localhost / ::1) — refuses non-loopback hosts.
// Not-owned semantics: on close we detach the CDP session, but never close the
// browser or reset its storage — that's the consumer's Chrome, not ours.

import { randomUUID } from "node:crypto";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { openPageCdp } from "../util/cdp-open.js";
import {
  DeadlineError,
  POST_WIRE_PAGE_CALL_MS,
  teardownCall,
  withDeadline,
} from "../util/deadline.js";
import { log } from "../util/logging.js";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import {
  AndroidCdpAdapter,
  PlaywrightChromiumAdapter,
  acquireAndroidTarget,
  androidDeviceLeases,
  parseAndroidTargetSelector,
  profileAttachedBrowser,
  safeAndroidDeviceLabel,
  type AndroidAttachHandles,
  type AndroidCdpTargetSelector,
  type AttachedBrowserProfile,
} from "../engine/index.js";
import { declaredBrowserOverridesProfile } from "../engine/registry.js";
import { acquireConnection, browserTargetSource } from "./attach-endpoint.js";
import {
  acquireTarget,
  attachClaimExisting,
  attachLeases,
  attachTargetGone,
  releaseTarget,
  type AcquiredTarget,
  type AttachLeaseTable,
} from "./attach-pool.js";
import type { BrowserSession, SessionOptions } from "./types.js";
import type { PlaywrightSessionHandle } from "./playwright-handle.js";
import { docsUrl } from "../util/docs-links.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function assertLoopback(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(
      `BROWX_ATTACH_CDP: invalid URL "${endpoint}". Use a loopback endpoint such as http://127.0.0.1:9222.`,
    );
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      `BROWX_ATTACH_CDP: refusing non-loopback host "${url.hostname}". ` +
        `Only 127.0.0.1, localhost, ::1 are allowed (CDP port is unauthenticated).`,
    );
  }
  return url;
}

// The attached page may pre-paint with zero metrics; ensure a usable viewport so
// the visible-rect bbox path (page/bbox.ts) doesn't intersect against
// `innerWidth=0 innerHeight=0` and produce `null + clipped: true` for every
// visible element. Read the *layout* viewport via CDP (authoritative regardless
// of `window.inner*`), cross-check the window dims, and install a 1280x800
// default only if BOTH read as zero. Shared by the desktop-CDP attach and the
// Android-over-adb attach — both ride a real CDPSession. Best-effort; a failure
// is non-fatal (bbox falls back to the un-clipped client rect).
async function ensureViewport(cdp: CDPSession): Promise<void> {
  try {
    const layout = (await withDeadline(
      cdp.send("Page.getLayoutMetrics"),
      POST_WIRE_PAGE_CALL_MS,
      "byob-viewport-metrics",
    ).catch((err) => {
      if (err instanceof DeadlineError) {
        log.warn("session.byob: timed out probing layout metrics; skipping viewport check");
      }
      return null;
    })) as {
      layoutViewport?: { clientWidth: number; clientHeight: number };
    } | null;
    const lw = layout?.layoutViewport?.clientWidth ?? 0;
    const lh = layout?.layoutViewport?.clientHeight ?? 0;
    const { result } = (await withDeadline(
      cdp.send("Runtime.evaluate", {
        expression: "({ w: window.innerWidth || 0, h: window.innerHeight || 0 })",
        returnByValue: true,
      }),
      POST_WIRE_PAGE_CALL_MS,
      "byob-viewport-eval",
    )) as { result: { value?: { w: number; h: number } } };
    const v = result.value ?? { w: 0, h: 0 };
    const goodLayout = lw > 0 && lh > 0;
    const goodWindow = v.w > 0 && v.h > 0;
    if (!goodLayout && !goodWindow) {
      log.info("session.byob: attached page has zero viewport; setting 1280x800 default", {
        layout: { lw, lh },
        window: v,
      });
      await withDeadline(
        cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1280,
          height: 800,
          deviceScaleFactor: 0,
          mobile: false,
        }),
        POST_WIRE_PAGE_CALL_MS,
        "byob-viewport-override",
      ).catch(() => undefined);
    } else {
      log.info("session.byob: attached page viewport ok", { layout: { lw, lh }, window: v });
    }
  } catch (err) {
    if (err instanceof DeadlineError) {
      log.warn("session.byob: timed out checking attached page viewport; skipping");
    }
    /* not fatal — the bbox path falls back to un-clipped client rect when both probes fail */
  }
}

const ANDROID_ATTACH_WARNING = [
  "================================================================",
  "  browxai is attaching to your real Chrome on Android over adb and CDP.",
  "  browxai does not own that Chrome. On shutdown it detaches and removes",
  "  the adb forward, but never closes the browser or resets its storage.",
  "  The phone holds your real profile, so every cookie, password and",
  "  signed-in tab is reachable from any page the agent visits.",
  "  Managed mode (the default) avoids all of this. See " + docsUrl.threatModelCapabilities + ".",
  "================================================================",
].join("\n");

/** The session id the lease is filed under. Every server-opened session carries
 *  one; a direct API caller that omits it still gets a distinct target. */
function leaseSessionId(opts: SessionOptions): string {
  return opts.sessionId ?? `attached-${randomUUID()}`;
}

function boundPlaywrightHandle(
  sessionId: string,
  target: AcquiredTarget,
): () => PlaywrightSessionHandle {
  return () => {
    if (target.page.isClosed()) throw attachTargetGone(sessionId, target.targetId);
    return { page: target.page, context: target.page.context() };
  };
}

type DeathEmitter = {
  on?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
};

/** Watch an attached BYOB session's browser, context, leased page, and eager CDP
 *  session for unexpected disconnects/closes while `isClosed()` is false. Single-
 *  tab `page.on("crash")` is excluded to match managed/incognito semantics. */
function attachAttachedDeathWatch(
  handles: { browser?: Browser; target: AcquiredTarget; cdp?: CDPSession },
  isClosed: () => boolean,
): { onDead: (listener: (reason: string) => void) => () => void; dispose: () => void } {
  const listeners = new Set<(reason: string) => void>();
  let deadReason: string | undefined;
  const offs: Array<() => void> = [];
  const clearEmitters = (): void => {
    for (const off of offs.splice(0)) off();
  };
  const trigger = (reason: string): void => {
    if (isClosed() || deadReason !== undefined) return;
    deadReason = reason;
    clearEmitters();
    for (const fn of [...listeners]) {
      try {
        fn(reason);
      } catch {
        /* listener errors must not break event dispatch */
      }
    }
  };
  const watch = (emitter: DeathEmitter | null | undefined, event: string, reason: string): void => {
    if (typeof emitter?.on !== "function") return;
    const onEvent = (): void => trigger(reason);
    emitter.on(event, onEvent);
    offs.push(() => void emitter.off?.(event, onEvent));
  };

  const context =
    typeof handles.target.page?.context === "function" ? handles.target.page.context() : null;
  const rawBrowser =
    handles.browser ?? (typeof context?.browser === "function" ? context.browser() : null);

  watch(rawBrowser as (Browser & DeathEmitter) | null, "disconnected", "browser disconnected");
  watch(context as (BrowserContext & DeathEmitter) | null, "close", "browser context closed");
  watch(handles.target.page as Page & DeathEmitter, "close", "attached target closed");
  const cdp = handles.cdp;
  if (cdp && typeof cdp.on === "function") {
    const onCdpClose = (): void => trigger("cdp session closed");
    cdp.on("close", onCdpClose);
    offs.push(() => void cdp.off?.("close", onCdpClose));
  }

  return {
    onDead: (listener) => {
      if (deadReason !== undefined) {
        listener(deadReason);
        return () => undefined;
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: () => {
      listeners.clear();
      clearEmitters();
    },
  };
}

function declaredElectronProfile(): AttachedBrowserProfile {
  return {
    engine: "electron",
    canCreateTargets: false,
    detail: { owner: "external", engine: "electron", declared: "electron" },
    warning: [
      "================================================================",
      "  browxai is attaching to a declared Electron app over CDP (BYOB).",
      "  Electron was selected via browserType/engine (the user agent did",
      "  not carry an Electron/ token, e.g. custom app.userAgentFallback).",
      "",
      "  This is a live, signed-in desktop application, not a test browser.",
      "  - Everything the signed-in user can reach in that app, the agent",
      "    can reach. There is no URL bar and no second origin.",
      "  - browxai does not own the app. On shutdown it detaches and leaves",
      "    the app running.",
      "  - `navigate` is refused on this session.",
      "",
      "  Managed mode (the default) avoids all of this. See " +
        docsUrl.threatModelCapabilities +
        ".",
      "================================================================",
    ].join("\n"),
  };
}

/** The profile an attach runs with: what the protocol reported, except for an
 *  endpoint that reads as Chromium while the session asked for `electron`.
 *
 *  The declared electron profile has no way to create a tab, so the pool binds
 *  the session to one that is already open. `engine` is an `open_session`
 *  argument and the endpoint may be the operator's Chrome, so that profile is
 *  used only with the operator's `BROWX_ATTACH_CLAIM_EXISTING`. Without it the
 *  session keeps the detected profile and opens its own tab. */
export function resolveAttachProfile(
  declared: SessionOptions["browserType"],
  detected: AttachedBrowserProfile,
): AttachedBrowserProfile {
  if (!declaredBrowserOverridesProfile(declared, detected.engine)) return detected;
  if (attachClaimExisting()) return declaredElectronProfile();
  log.warn(
    `session.byob: an electron session was requested, but the endpoint reports ${detected.engine}, so ` +
      `the session attaches as ${detected.engine} and opens its own tab. For an Electron app that ` +
      "replaced its user agent, set BROWX_ATTACH_CLAIM_EXISTING=1 in the server's environment.",
  );
  return detected;
}

/** Build the not-owned (BYOB) `BrowserSession` both attach lanes return. The
 *  android lane and the chromium lane leased their target differently (adb
 *  forward versus a loopback CDP endpoint), but the session object they hand back
 *  is the same shape, so it is built once here rather than twice with a
 *  copy-pasted `playwright:` / `cdp:` / `close:` triple.
 *
 *  `playwright` is PRESENT on both: chromium, android and electron all back a
 *  real Playwright `Page`, which is what
 *  `capabilitiesFor(engine).subInterfaces.has("page")` declares for each of
 *  them. The test that holds the two in agreement builds a session through this
 *  function (test/architecture/port-conformance.test.ts). */
export function finalizeAttachedSession(
  engine: "chromium" | "android" | "electron",
  sessionId: string,
  target: AcquiredTarget,
  cdp: CDPSession,
  release: () => Promise<void>,
  browser?: Browser,
): BrowserSession {
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const deathWatch = attachAttachedDeathWatch({ browser, target, cdp }, () => closed);
  return {
    mode: "byob",
    ownsBrowser: false,
    engine,
    playwright: boundPlaywrightHandle(sessionId, target),
    targetId: () => target.targetId,
    // chromium and Chrome-on-Android both speak full CDP; the eager session is
    // always present.
    cdp: () => cdp,
    onDead: deathWatch.onDead,
    close: () => {
      if (!closePromise) {
        closed = true;
        deathWatch.dispose();
        log.info(
          "session.byob: detaching, and the browser stays open because browxai does not own it",
        );
        closePromise = (async () => {
          try {
            await teardownCall(cdp.detach());
          } catch {
            /* best-effort detach */
          }
          try {
            await releaseTarget(attachLeases, sessionId, target);
          } finally {
            await release();
          }
        })();
      }
      return closePromise;
    },
  };
}

/** Bind an already-attached Android CDP browser handle to an isolated target
 *  and eager `CDPSession`. If `newCDPSession` fails after a target was leased
 *  (and possibly created), `releaseTarget` closes the created tab and drops the
 *  lease BEFORE closing the CDP browser connection and removing `adb forward`. */
export async function bindAndroidSessionHandles(
  handles: AndroidAttachHandles,
  spec: {
    readonly sessionId: string;
    readonly selector: AndroidCdpTargetSelector;
    readonly leases?: AttachLeaseTable;
    readonly acquire?: typeof acquireAndroidTarget;
  },
): Promise<BrowserSession> {
  const leases = spec.leases ?? attachLeases;
  const acquire = spec.acquire ?? acquireAndroidTarget;
  const teardown = async (): Promise<void> => {
    await handles.browser.close().catch(() => undefined);
    await handles.removeForward();
    await handles.releaseLease();
  };

  let target: AcquiredTarget | undefined;
  let cdp: CDPSession;
  try {
    target = await acquire(leases, handles.browser, {
      sessionId: spec.sessionId,
      endpointKey: handles.endpointKey,
      mode: handles.mode,
      selector: spec.selector,
    });
    cdp = await openPageCdp(target.page);
  } catch (err) {
    if (target) {
      await releaseTarget(leases, spec.sessionId, target).catch(() => undefined);
    }
    await teardown();
    throw err;
  }
  log.info("session.byob: attached to Android CDP target", {
    device: safeAndroidDeviceLabel(handles.serial),
    deviceClass: handles.deviceClass,
    mode: handles.mode.kind,
    ...(handles.mode.kind === "webview" ? { appId: handles.mode.appId } : {}),
    localPort: handles.localPort,
    engine: "android",
    targetId: target.targetId,
    createdTarget: target.created,
  });
  await ensureViewport(cdp);

  return finalizeAttachedSession("android", spec.sessionId, target, cdp, teardown, handles.browser);
}

/** Android BYOB: discover Chrome-on-Android or an allowlisted app's WebView
 *  over adb + CDP and attach.
 *
 *  Security and lifecycle guarantees:
 *    - Emulator-first; physical phones require RFC 0017
 *      `BROWX_ANDROID_DEVICE_ALLOWLIST` + shared device lease + G5 foreground
 *      fence before any `adb forward` runs.
 *    - Chrome mode defaults to a fresh non-incognito tab (never touching the
 *      user's other tabs unless explicitly named via `BROWX_ANDROID_TARGET_ID`
 *      or `BROWX_ANDROID_TARGET_URL`, and never enumerating other tabs).
 *    - Incognito contexts are always refused (`android-incognito-refused`).
 *    - Teardown closes the CDP client connection (never the remote Chrome or
 *      WebView process), removes `adb forward`, and releases the shared device
 *      lease. Physical serials never appear in logs or attach-pool keys. */
export async function openAndroidByobSession(opts: SessionOptions = {}): Promise<BrowserSession> {
  log.warn(ANDROID_ATTACH_WARNING);
  const selector = parseAndroidTargetSelector(process.env);
  const adapter = new AndroidCdpAdapter();
  const serial = process.env.BROWX_ANDROID_SERIAL?.trim() || undefined;
  const sessionId = leaseSessionId(opts);
  const handles = await adapter.attach({
    ...(serial ? { serial } : {}),
    sessionId,
    leaseTable: androidDeviceLeases,
  });
  return bindAndroidSessionHandles(handles, { sessionId, selector });
}

/** Assert the BYOB attach endpoint is present + loopback, returning it as a
 *  string. The firefox / webkit engine modules call this before surfacing their
 *  structured attach refusal, preserving the EXACT pre-relocation order (the
 *  `!attachCdp` throw, then the loopback assertion, then the per-engine refusal).
 *  Shared so the loopback policy lives in one place. */
export function assertByobAttach(opts: SessionOptions & { attachCdp?: string }): string {
  if (!opts.attachCdp) {
    throw new Error(
      "Attached sessions need BROWX_ATTACH_CDP set to a loopback CDP endpoint, such as http://127.0.0.1:9222. " +
        'For Chrome on Android use browserType:"android" instead (it finds the endpoint over adb).',
    );
  }
  return assertLoopback(opts.attachCdp).toString();
}

/** The desktop CDP-attach (BYOB) lane. Asserts the loopback endpoint, joins the
 *  endpoint's shared connection, asks the PROTOCOL what is on the other end,
 *  leases one page target, ensures a usable viewport, and builds the not-owned
 *  `BrowserSession`.
 *
 *  ONE lane, two engines. The chromium and electron engine modules both route
 *  their `makeAdapter` byob branch here, and the session's engine is whatever
 *  `profileAttachedBrowser` read off `Browser.getVersion`. The declared
 *  `browserType` changes that answer in one case only, and only when the operator
 *  allowed claiming open tabs (`resolveAttachProfile`). So an operator who
 *  points `BROWX_ATTACH_CDP` at their Slack gets an electron session with
 *  electron's refusals whether or not they said so, and one who points it at
 *  Chrome gets the byte-identical chromium path they had before: the profile is
 *  chromium, the warning text is the same string, the target source still
 *  creates, and `finalizeAttachedSession` is called with the same arguments.
 *
 *  firefox/webkit/safari surface their own structured attach refusals from their
 *  own engine modules, and android attaches over adb via
 *  `openAndroidByobSession` — so no engine-name branch survives here. The two
 *  behaviours that DO differ arrive as fields on the profile record
 *  (`canCreateTargets`, `warning`), never re-derived from the engine name. */
export async function attachByobDesktop(
  opts: SessionOptions & { attachCdp?: string },
): Promise<BrowserSession> {
  const endpoint = assertByobAttach(opts);
  const sessionId = leaseSessionId(opts);
  const adapter = new PlaywrightChromiumAdapter();
  const connection = await acquireConnection(endpoint, (e) => adapter.connectOverCdp(e));

  let target: AcquiredTarget | undefined;
  let cdp: CDPSession;
  let profile: AttachedBrowserProfile;
  try {
    profile = resolveAttachProfile(
      opts.browserType,
      await profileAttachedBrowser(connection.browser),
    );
    log.warn(profile.warning);
    log.info("session.byob: attaching", { endpoint: redactUrlForLog(endpoint), ...profile.detail });
    const source = browserTargetSource(connection.browser, {
      canCreate: profile.canCreateTargets,
    });
    target = await acquireTarget(attachLeases, source, {
      sessionId,
      endpoint: connection.endpoint,
    });
    cdp = await openPageCdp(target.page);
  } catch (err) {
    // The lease goes back, and a tab opened for this session closes with it.
    if (target) await releaseTarget(attachLeases, sessionId, target);
    await connection.release();
    throw err;
  }
  log.info("session.byob: leased target", {
    endpoint: redactUrlForLog(connection.endpoint),
    sessionId,
    targetId: target.targetId,
    createdTarget: target.created,
  });

  await ensureViewport(cdp);

  return finalizeAttachedSession(
    profile.engine,
    sessionId,
    target,
    cdp,
    () => connection.release(),
    connection.browser,
  );
}
