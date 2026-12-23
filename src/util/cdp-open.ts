// Opening a CDP session with a limit.
//
// Playwright's `newCDPSession` waits for the browser with no timeout of its own, so
// a browser that stops answering would hold `open_session`, or an attach that asks
// every open tab for its target, for as long as the server runs.

import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { DeadlineError, teardownCall, withDeadline } from "./deadline.js";

/** How long the browser may take to open a CDP session or name a page's target. */
export const CDP_OPEN_MS = 10_000;

/** The session `open` returns, or a `DeadlineError` after `CDP_OPEN_MS`. One that
 *  arrives later is detached, since nobody holds it by then. */
export async function openCdp(open: () => Promise<CDPSession>): Promise<CDPSession> {
  const opening = open();
  try {
    return await withDeadline(opening, CDP_OPEN_MS, "cdp-open");
  } catch (err) {
    if (err instanceof DeadlineError) {
      void opening.then(
        (late) => teardownCall(late.detach()),
        () => undefined,
      );
    }
    throw err;
  }
}

/** `openCdp` for a page, on its own context. */
export function openPageCdp(page: Page): Promise<CDPSession> {
  return openCdp(() => page.context().newCDPSession(page));
}

/** What the browser says about a page's target.. */
export interface PageTargetInfo {
  targetId: string;
  type?: string;
  url?: string;
  browserContextId?: string;
}

/** The CDP target of `page`, read over a session of its own that is then detached. */
export async function targetInfoOf(context: BrowserContext, page: Page): Promise<PageTargetInfo> {
  const cdp = await openCdp(() => context.newCDPSession(page));
  try {
    const { targetInfo } = await withDeadline(
      cdp.send("Target.getTargetInfo"),
      CDP_OPEN_MS,
      "cdp-target-info",
    );
    return targetInfo;
  } finally {
    await teardownCall(cdp.detach());
  }
}
