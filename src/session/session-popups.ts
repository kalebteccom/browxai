// The open popups of an attached session, for a setting that changes mid-session.
//
// The context holds tabs of other sessions and of the person, so a popup is listed
// when it opens, by its opener chain. A later look would miss one whose opener has
// closed since. Each comes with the CDP session its overrides were set through:
// Chromium lets only that session change or clear a locale override.

import type { CDPSession, Page } from "playwright-core";
import { boundPageCall } from "../util/deadline.js";

export class SessionPopups {
  private readonly open = new Map<Page, Promise<CDPSession>>();

  /** List a popup until it closes. Call before reading the settings it starts
   *  with, so a change made in between still reaches it. */
  track(page: Page, cdp: Promise<CDPSession>): void {
    if (page.isClosed()) return;
    this.open.set(page, cdp);
    page.once("close", () => this.open.delete(page));
  }

  /** Run `update` on every open popup. Best effort: a popup that fails or does not
   *  answer in time does not stop the others or the caller. */
  async each(update: (page: Page, cdp: Promise<CDPSession>) => Promise<void>): Promise<void> {
    await Promise.all(
      [...this.open].map(([page, cdp]) => boundPageCall(update(page, cdp), "popup-update")),
    );
  }

  clear(): void {
    this.open.clear();
  }
}
