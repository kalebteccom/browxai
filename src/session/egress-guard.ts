// The egress guard in the browser. Three layers, each written to the session's
// `EgressLog`:
//
// 1. Before a request leaves (Chromium-based engines, CDP `Fetch` on each page
//    of the session): every request the page target makes, and each redirect
//    hop, is paused, its host checked and its name resolved, then failed with
//    `BlockedByClient` or continued. Its own CDP session, so Playwright's
//    `route` interception keeps working and the HTTP cache stays on.
// 2. After it connected (every Playwright engine): each response's server
//    address (`Response.serverAddr`, CDP's `remoteIPAddress` on Chromium) is
//    checked. A response from a refused address resets the page to
//    `about:blank`. This catches what layer 1 cannot see: a DNS answer that
//    changed between the guard's lookup and the browser's (DNS rebinding), an
//    out-of-process iframe, a worker, a popup's first request, and Firefox and
//    WebKit, which have no layer 1.
// 3. WebSockets (every Playwright engine): a socket to a refused host resets
//    the page as soon as Playwright reports it.
//
// What gets through is in docs/threat-model.md, "Egress guard": the request a
// layer 2 or 3 refusal reacts to has already been sent.

import type { BrowserContext, CDPSession, Page, Response, WebSocket } from "playwright-core";
import type { EgressLog } from "../policy/egress-log.js";
import { connectionVerdict, resolvedVerdict, type EgressVerdict } from "../policy/egress-policy.js";
import { log } from "../util/logging.js";

export interface EgressGuardTarget {
  context: BrowserContext;
  /** The one page an attached session owns. Absent: the whole context is the
   *  session's, so every page in it is guarded. */
  root?: Page;
  /** Open a CDP session on a page, on an engine that has one. Absent: no
   *  pre-flight layer. */
  cdpFor?: (page: Page) => Promise<CDPSession>;
}

interface PausedRequest {
  requestId: string;
  request: { url: string };
  frameId: string;
  resourceType: string;
}

const RESET_NOTE = "; the page was reset to about:blank";

/** Send `page` to about:blank and let the log wait for it. */
function resetPage(egress: EgressLog, page: Page): void {
  if (page.isClosed()) return;
  egress.track(page.goto("about:blank", { timeout: 10_000 }));
}

/** Layer 1 on one page: pause each request on the page's own CDP session. */
async function preflight(egress: EgressLog, page: Page, cdp: CDPSession): Promise<void> {
  const info = (await cdp.send("Target.getTargetInfo").catch(() => null)) as {
    targetInfo?: { targetId?: string };
  } | null;
  const mainFrameId = info?.targetInfo?.targetId;
  cdp.on("Fetch.requestPaused", (raw: unknown) => {
    const ev = raw as PausedRequest;
    void (async () => {
      let verdict: EgressVerdict | null = null;
      try {
        verdict = await resolvedVerdict(ev.request.url, egress.policy, egress.lookup);
      } catch {
        verdict = null;
      }
      if (!verdict) {
        await cdp.send("Fetch.continueRequest", { requestId: ev.requestId }).catch(() => undefined);
        return;
      }
      const navigation = ev.resourceType === "Document" && ev.frameId === mainFrameId;
      egress.record(verdict, navigation);
      await cdp
        .send("Fetch.failRequest", { requestId: ev.requestId, errorReason: "BlockedByClient" })
        .catch(() => undefined);
    })();
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
  page.once("close", () => void cdp.detach().catch(() => undefined));
}

/** The page a response belongs to, found among the context's pages by its
 *  frame. Null when it has no frame (a service worker's response, or a popup's
 *  first document, which Playwright reports before its frame exists). */
function pageOf(response: Response, context: BrowserContext): Page | null {
  let frame: ReturnType<Response["frame"]>;
  try {
    frame = response.frame();
  } catch {
    return null;
  }
  return context.pages().find((p) => p.frames().includes(frame)) ?? null;
}

/** The page a popup's first document went to. Playwright reports that
 *  response before it has a frame for it, so the page is found by its URL. */
async function popupAt(context: BrowserContext, url: string): Promise<Page | null> {
  for (let i = 0; i < 40; i++) {
    const hit = context.pages().find((p) => p.url() === url);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/** Layer 2 on one response: where did it come from? `page` is null for a
 *  response that has no frame yet (a popup's first document) or never will
 *  (a service worker's). */
async function checkResponse(
  egress: EgressLog,
  response: Response,
  page: Page | null,
  target: EgressGuardTarget,
) {
  const addr = await response.serverAddr().catch(() => null);
  if (!addr) return;
  const verdict = connectionVerdict(response.url(), addr.ipAddress, egress.policy);
  if (!verdict) return;
  const request = response.request();
  const navigation =
    request.isNavigationRequest() && (!page || request.frame() === page.mainFrame());
  if (page) {
    egress.record(verdict, navigation, RESET_NOTE);
    resetPage(egress, page);
    return;
  }
  // No frame. A popup's page turns up by URL; a service worker's response has
  // no page to reset. An attached session reports neither unless the page
  // is one of its own, so another tab's traffic stays out of its results.
  const found = navigation ? await popupAt(target.context, response.url()) : null;
  if (found && (await owned(found, target.root))) {
    egress.record(verdict, true, RESET_NOTE);
    resetPage(egress, found);
  } else if (!target.root) {
    egress.record(verdict, false);
  }
}

/** Layer 3 on one WebSocket. */
async function checkSocket(egress: EgressLog, ws: WebSocket, page: Page) {
  const verdict = await resolvedVerdict(ws.url(), egress.policy, egress.lookup).catch(() => null);
  if (!verdict) return;
  egress.record(verdict, false, RESET_NOTE);
  resetPage(egress, page);
}

const watched = new WeakSet<Page>();

/** Layers 1 and 3 on one page, once. */
async function watchPage(egress: EgressLog, page: Page, target: EgressGuardTarget) {
  if (watched.has(page)) return;
  watched.add(page);
  page.on("websocket", (ws) => void checkSocket(egress, ws, page).catch(() => undefined));
  if (!target.cdpFor) return;
  try {
    await preflight(egress, page, await target.cdpFor(page));
  } catch (err) {
    // The page may have closed under us. The other two layers still stand.
    log.warn(`egress-guard: pre-flight not installed: ${(err as Error).message}`);
  }
}

/** Whether `page` is the session's: in an attached session, the leased tab or
 *  a popup it opened (at any depth); otherwise every page in the context. */
async function owned(page: Page | null, root: Page | undefined): Promise<boolean> {
  if (!root) return true;
  for (let p = page, depth = 0; p && depth < 16; depth++) {
    if (p === root) return true;
    p = await p.opener().catch(() => null);
  }
  return false;
}

/** Install the guard on a session's browser. Resolves once every page open
 *  now is guarded; pages opened later are guarded as they appear. Responses
 *  are watched on the context, so a popup's first response is seen even
 *  before its page is reported. */
export async function installEgressGuard(
  egress: EgressLog,
  target: EgressGuardTarget,
): Promise<void> {
  const { context, root } = target;
  context.on("response", (r) => {
    const page = pageOf(r, context);
    void (async () => {
      // A frameless response is sorted out in `checkResponse`.
      if (!page || (await owned(page, root))) await checkResponse(egress, r, page, target);
    })().catch(() => undefined);
  });
  context.on("page", (p) => {
    void (async () => {
      if (await owned(p, root)) await watchPage(egress, p, target);
    })().catch(() => undefined);
  });
  const pages = root ? [root] : context.pages();
  await Promise.all(pages.map((p) => watchPage(egress, p, target)));
}
