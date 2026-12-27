// Egress guard layers 2 and 3 for every Playwright engine: the address each
// response came from, and each page's WebSockets. Split from
// `egress-guard.ts`, which holds the CDP pre-flight; this module needs only
// Playwright.

import type { BrowserContext, Page, Response, WebSocket } from "playwright-core";
import type { EgressLog } from "../policy/egress-log.js";
import { connectionVerdict } from "../policy/egress-policy.js";

export const RESET_NOTE = "; the page was reset to about:blank";

/** What the response and socket checks need from the guard. */
export interface PosthocDeps {
  egress: EgressLog;
  context: BrowserContext;
  /** An attached session: traffic it cannot tie to its own pages is not its. */
  attached: boolean;
  /** Whether a page is the session's. */
  owns(page: Page): Promise<boolean>;
  /** The session's pages, for a reset after a service worker read something. */
  pages(): Page[];
  /** Stop the session's service workers, where the engine can. */
  stopServiceWorkers(): Promise<void>;
}

/** Send `page` to about:blank and let the log wait for it. */
export function resetPage(egress: EgressLog, page: Page): void {
  if (page.isClosed()) return;
  egress.track(page.goto("about:blank", { timeout: 10_000 }));
}

/** The page a response belongs to, by its frame. Null for a service worker's
 *  response, and for a popup's first document, which Playwright reports
 *  before its frame exists. */
export function pageOfResponse(response: Response, context: BrowserContext): Page | null {
  let frame: ReturnType<Response["frame"]>;
  try {
    frame = response.frame();
  } catch {
    return null;
  }
  return context.pages().find((p) => p.frames().includes(frame)) ?? null;
}

/** The page a popup's first document went to, found by its URL. */
async function popupAt(context: BrowserContext, url: string): Promise<Page | null> {
  for (let i = 0; i < 40; i++) {
    const hit = context.pages().find((p) => p.url() === url);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

function isNavigation(response: Response, page: Page | null): boolean {
  const request = response.request();
  try {
    return request.isNavigationRequest() && (!page || request.frame() === page.mainFrame());
  } catch {
    return request.isNavigationRequest();
  }
}

/** Layer 2 on one response. `page` is the owning page found by frame, or null. */
export async function checkResponse(
  deps: PosthocDeps,
  response: Response,
  page: Page | null,
): Promise<void> {
  const { egress } = deps;
  if (page && !(await deps.owns(page))) return;
  const addr = await response.serverAddr().catch(() => null);
  if (!addr) return;
  const verdict = connectionVerdict(response.url(), addr.ipAddress, egress.policy);
  if (!verdict) return;
  const navigation = isNavigation(response, page);
  if (page) {
    egress.catchHost(response.url(), verdict);
    egress.record(verdict, navigation, RESET_NOTE, page);
    resetPage(egress, page);
    return;
  }
  if (!deps.attached && response.request().serviceWorker()) {
    // A service worker can hand what it read to any page it controls, so the
    // workers stop and the session's pages reset.
    egress.catchHost(response.url(), verdict);
    egress.record(verdict, false, "; the service workers were stopped and the pages reset");
    await deps.stopServiceWorkers();
    for (const p of deps.pages()) resetPage(egress, p);
    return;
  }
  const found = navigation ? await popupAt(deps.context, response.url()) : null;
  if (found && (await deps.owns(found))) {
    egress.catchHost(response.url(), verdict);
    egress.record(verdict, true, RESET_NOTE, found);
    resetPage(egress, found);
  } else if (!deps.attached) {
    egress.catchHost(response.url(), verdict);
    egress.record(verdict, false);
  }
}

/** Layer 3 on one page's WebSocket: by name and DNS, since no engine reports
 *  the address a WebSocket connected to. */
export async function checkSocket(egress: EgressLog, ws: WebSocket, page: Page): Promise<void> {
  const verdict = await egress.verdict(ws.url()).catch(() => null);
  if (!verdict) return;
  egress.record(verdict, false, RESET_NOTE, page);
  resetPage(egress, page);
}
