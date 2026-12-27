// Playwright-handle assertion: the single legal caller of
// `BrowserSession.playwright?()` from above the substrate seam.
//
// RFC 0009 P5 deleted `BrowserSession.page?()` and replaced it with the
// engine-named optional escape hatch `BrowserSession.playwright?()`, mirroring
// `safari?()`, `native?()` and `desktop?()`. Engines that declare the `"page"`
// sub-interface (chromium, firefox, webkit, android, electron) supply this
// handle; every other engine omits it completely, and
// `test/architecture/port-conformance.test.ts` holds declaration and runtime
// session shape in agreement for every registered engine.
//
// Both helpers below throw the structured engine-naming refusal when called on
// a session backed by an engine with no Playwright Page. On the Playwright
// engines `playwright` is always present, so this stays a single truthiness
// check and a direct delegate on the hot path.
//
// NO NEW BYPASS CALLERS. A new read of the session's target belongs on a
// capability substrate (TargetSubstrate / CaptureSubstrate / ElementSubstrate /
// EventSubstrate / ...), and page-availability is declared once as
// `caps.subInterfaces.has("page")` (read via `engineDeclares`) - never probed
// by calling this and catching.

import type { Page } from "playwright-core";
import type { PlaywrightSessionHandle } from "../session/playwright-handle.js";

/** A session shape carrying the optional Playwright handle accessor plus its
 *  engine tag. The full `BrowserSession` satisfies this; the narrow shape keeps
 *  this module from pulling the whole session interface into the engine layer. */
export interface PlaywrightCapable {
  readonly engine: string;
  playwright?(): PlaywrightSessionHandle;
}

/** Return the session's Playwright handle (`{ page, context }`). Throws a
 *  structured error naming the engine when the session's engine backs no
 *  Playwright Page (it declares no `"page"` sub-interface). */
export function requirePlaywright(session: PlaywrightCapable): PlaywrightSessionHandle {
  if (!session.playwright) {
    throw new Error(
      `engine "${session.engine}" has no browser page. This operation needs one. ` +
        "Use a chromium, firefox, webkit or android session.",
    );
  }
  return session.playwright();
}

/** Return the session's Playwright `Page` through the `playwright?()` escape
 *  hatch. Convenience wrapper for Playwright-only callers that only need the
 *  `Page` handle. */
export function requirePlaywrightPage(session: PlaywrightCapable): Page {
  return requirePlaywright(session).page;
}

/** Return the session's current page URL through the `playwright?()` escape
 *  hatch, or `null` when the session has no Playwright handle. Keeps URL-only
 *  policy checks from taking a Playwright `Page` handle above the seam. */
export function playwrightPageUrl(session: PlaywrightCapable): string | null {
  if (!session.playwright) return null;
  return session.playwright().page.url();
}
