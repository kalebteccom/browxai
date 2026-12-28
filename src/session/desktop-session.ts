// The desktop-app BrowserSession constructor (RFC 0016 section 1.2), the
// desktop counterpart of `buildNativeSession`.
//
// It OMITS `page`, `cdp`, `targetId` and `native`. `port-conformance.test.ts`
// holds every engine's session shape to its declaration: the desktop kinds
// declare no `page`, so the session carries no `page()` to throw from. What it
// carries instead is `desktop()`.

import type { DesktopSessionHandle } from "../engine/index.js";
import type { BrowserSession } from "./types.js";

/** `mode` is `"managed"` because the session owns its lease on the app process,
 *  the sense in which a managed browser session owns its profile. It does not
 *  mean browxai started the app, and `ownsBrowser` is false: closing a session
 *  leaves the app it attached to running. With BROWX_DESKTOP_QUIT_ON_CLOSE=1 it
 *  also asks an app the session launched to quit. */
export function buildDesktopSession(handle: DesktopSessionHandle): BrowserSession {
  return {
    mode: "managed",
    ownsBrowser: false,
    engine: handle.engine,
    desktop: () => handle,
    close: () => handle.close(),
  };
}
