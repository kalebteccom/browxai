/// <reference lib="dom" />
// Persistent-launch startup-tab replacement and launch-page settle helper for
// the three Playwright adapters.
//
// Playwright starts a persistent browser with `about:blank` as a launch URL so
// the browser itself creates the startup tab. Opening a fresh page first and
// closing any blank startup tab(s) afterwards avoids driving a potentially
// wedged browser-created startup tab while keeping the browser open (never
// dropping to zero tabs) and preserving any restored or extension tabs.
//
// Scope is strictly the three `launchPersistent` paths (browsers browxai
// launched itself). Incognito, attached, BYOB, Android and Electron paths never
// call this helper so a user's own tabs are never closed.

import type { BrowserContext, Page } from "playwright-core";
import { log } from "../../util/logging.js";
import type { EngineKind } from "../types.js";

/** Maximum time to wait for each blank startup tab to close before moving on. */
export const CLOSE_STARTUP_TIMEOUT_MS = 1500;

/** Maximum time to wait for each step of the unproven post-launch settle pass. */
export const SETTLE_PAGE_TIMEOUT_MS = 1500;

/** Race a best-effort async operation against a bounded timeout, swallowing
 *  errors and clearing the timer once settled so no handle leaks. */
export async function boundedBestEffort(op: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      op.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function safePageUrl(page: Page): string | undefined {
  try {
    return page.url();
  } catch {
    return undefined;
  }
}

/** Open a fresh page on a newly launched persistent context, then close any
 *  other `about:blank` startup tabs best-effort within a bounded timeout.
 *
 *  Must never throw once the context exists: a thrown error would leave the
 *  context open holding the profile lock during channel/sandbox retries. If
 *  `newPage()` rejects, falls back to the existing first page (or a retry). */
export async function freshPersistentPage(
  context: BrowserContext,
  engine: EngineKind,
): Promise<Page> {
  const startedAt = Date.now();
  let fresh: Page;
  try {
    fresh = await context.newPage();
  } catch (err) {
    const existing = context.pages()[0];
    if (existing) {
      log.info("engine.launch: fresh page failed, using existing startup tab", {
        engine,
        ms: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
      return existing;
    }
    fresh = await context.newPage();
  }

  // Re-read `context.pages()` after `newPage()` because the browser's startup
  // tab may not have attached yet when `launchPersistentContext` resolved.
  const blanks = context.pages().filter((p) => p !== fresh && safePageUrl(p) === "about:blank");

  await Promise.all(
    blanks.map((p) =>
      boundedBestEffort(p.close({ runBeforeUnload: false }), CLOSE_STARTUP_TIMEOUT_MS),
    ),
  );

  log.info("engine.launch: opened fresh startup page", {
    engine,
    closedBlankTabs: blanks.length,
    ms: Date.now() - startedAt,
  });
  return fresh;
}

/** Unproven mitigation for intermittent first-navigate stalls (including
 *  ephemeral / Firefox incognito launches where no browser startup tab exists):
 *  wait briefly for the new page to reach `domcontentloaded`, then complete one
 *  `document.readyState` round trip. Every error is swallowed and each step is
 *  bounded so launch never blocks or throws. */
export async function settlePage(page: Page): Promise<void> {
  await boundedBestEffort(
    page.waitForLoadState("domcontentloaded", { timeout: SETTLE_PAGE_TIMEOUT_MS }),
    SETTLE_PAGE_TIMEOUT_MS,
  );
  await boundedBestEffort(
    page.evaluate(() => document.readyState),
    SETTLE_PAGE_TIMEOUT_MS,
  );
}
