// PlaywrightSessionHandle: the concrete Playwright escape hatch exposed by
// BrowserSession.playwright?(), mirroring SafariSessionHandle (safari?()),
// NativeSessionHandle (native?()) and DesktopSessionHandle (desktop?()).
//
// RFC 0009 P5 deletes BrowserSession.page?(): every Playwright-backed engine
// (chromium, firefox, webkit, android, electron) exposes its live Page and
// BrowserContext through this optional engine-named handle instead, and every
// non-Playwright engine omits it completely.

import type { BrowserContext, Page } from "playwright-core";

export interface PlaywrightSessionHandle {
  readonly page: Page;
  readonly context: BrowserContext;
}
