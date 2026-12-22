// One CDP session per page for re-applying an override after a navigation.
//
// `network_emulate`, `cpu_emulate` and `clock` push their override again on
// every main-frame navigation, and Playwright fires that event for a
// same-document `pushState` too, as often as the page likes. Opening a session
// per navigation and leaving it attached (detaching drops the overrides it set)
// grew the daemon and the browser without bound. A page keeps one session here:
// it is opened on the first re-apply, reused after that, replaced once when a
// send on it fails (its target went away), and detached when the page closes.
// A tool call that changes or resets an override sends the new state on it
// too, so the override it set earlier does not outlive the reset.

import type { CDPSession, Page } from "playwright-core";

export class ReapplySessions {
  private readonly sessions = new WeakMap<Page, Promise<CDPSession | null>>();
  private readonly watched = new WeakSet<Page>();
  /** The sessions that finished opening. */
  private readonly open = new WeakMap<Page, CDPSession>();

  /** Run `send` on the page's re-apply session. When it throws, the session is
   *  dropped and `send` runs once more on a fresh one. Never throws. */
  async run(page: Page, send: (cdp: CDPSession) => Promise<void>): Promise<void> {
    const first = await this.session(page);
    if (!first) return;
    try {
      await send(first);
      return;
    } catch {
      // The session is stale (a closed target, a swapped renderer).
      if ((await this.sessions.get(page)) === first) {
        this.sessions.delete(page);
        this.open.delete(page);
      }
      first.detach().catch(() => undefined);
    }
    const second = await this.session(page);
    if (second) await send(second).catch(() => undefined);
  }

  /** Run `send` on the page's session only when one is already open. A
   *  `network_emulate`, `cpu_emulate` or `clock` call sends its new state on
   *  the tool's own session; an override the re-apply session set earlier
   *  must change with it, or a reset would not reach it. Never throws. */
  async runIfOpen(page: Page, send: (cdp: CDPSession) => Promise<void>): Promise<void> {
    // A session still opening is skipped: the re-apply waiting on it reads
    // the overrides after it opens, so it sends the new state anyway.
    const cdp = this.open.get(page);
    if (cdp) await send(cdp).catch(() => undefined);
  }

  private session(page: Page): Promise<CDPSession | null> {
    let s = this.sessions.get(page);
    if (!s) {
      const opening = page
        .context()
        .newCDPSession(page)
        .then((c) => {
          if (this.sessions.get(page) === opening) this.open.set(page, c);
          return c;
        })
        .catch(() => {
          // Not cached: the next navigation tries again.
          if (this.sessions.get(page) === opening) this.sessions.delete(page);
          return null;
        });
      s = opening;
      this.sessions.set(page, s);
    }
    if (!this.watched.has(page)) {
      this.watched.add(page);
      page.on("close", () => {
        const held = this.sessions.get(page);
        this.sessions.delete(page);
        this.open.delete(page);
        void held?.then((c) => c?.detach().catch(() => undefined));
      });
    }
    return s;
  }
}
