// Desktop-handle assertion: the one legal caller of `BrowserSession.desktop?()`
// from above the substrate seam. It mirrors `requireNative`.
//
// The `desktop_*` tools list apps, launch and quit them, and list and focus
// windows. None of that has a browser or phone analogue, so the tools reach the
// handle directly, through this function, and any other engine gets one sentence
// naming it instead of an `engine === "macos-app"` branch in each handler.

import { capabilitiesAssignment } from "../util/capabilities.js";
import type { DesktopSessionHandle } from "./desktop-types.js";

/** A session shape carrying the optional desktop accessor plus its engine tag. */
export interface DesktopCapable {
  readonly engine: string;
  desktop?(): DesktopSessionHandle;
}

/** The greppable reason a caller matches on instead of the prose. */
export const DESKTOP_ENGINE_REQUIRED = "desktop-engine-required";

/** Return the session's desktop handle, or throw a structured error naming the engine. */
export function requireDesktop(session: DesktopCapable): DesktopSessionHandle {
  if (!session.desktop) {
    throw new Error(
      `${DESKTOP_ENGINE_REQUIRED}: engine "${session.engine}" is not a desktop-app engine, and ` +
        "this tool drives a desktop app. Open a desktop session with " +
        '`open_session({engine:"macos-app"})`, `"windows-app"` or `"linux-app"`, the one for ' +
        "this server's OS. Each needs the `native-desktop` capability, which is off by default " +
        `(${capabilitiesAssignment("native-desktop")}), and the app on BROWX_DESKTOP_APPS.`,
    );
  }
  return session.desktop();
}
