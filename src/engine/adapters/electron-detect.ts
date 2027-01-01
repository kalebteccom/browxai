// Which application is on the other end of an attached CDP endpoint, answered by
// the PROTOCOL rather than by asking the operator to declare it.
//
// The desktop CDP-attach lane (`session/byob-attach.ts`) reaches one loopback
// endpoint and cannot know from the URL whether it leads to the operator's Chrome
// or to their Slack. The difference is not cosmetic: an Electron app refuses
// `Target.createTarget`, and loading a URL into its renderer destroys the running
// application. Both are engine-level facts, so the attach lane resolves the
// engine here and the rest of the server gates on the declaration as usual.
//
// THE SIGNAL. `Browser.getVersion` at the browser level returns a `userAgent`
// carrying `Electron/<version>`, and an app token before the Chrome token
// (`Code/1.122.1 Chrome/142.0.7444.265 Electron/39.8.8`). Measured against VS
// Code 1.122.1 / Electron 39.8.8. The `product` field does NOT carry it — it
// reads `Chrome/142.0.7444.265`, identical to desktop Chrome — and neither does
// Playwright's `browser.version()`, which is that same string. So the UA is the
// one place the protocol says it.
//
// THE LIMIT, written down. An app that overrides its default user agent
// (`app.userAgentFallback = …`) erases the marker, and this returns `chromium`
// for it. That is the safe direction to be wrong in: the operator gets today's
// behaviour. The attach pool still refuses structurally when
// `Target.createTarget` turns out to be unavailable; forcing the engine on a
// custom-UA app via `open_session` requires `byob-attach` support (it currently
// trusts `profileAttachedBrowser` over the caller's hint). Probing by CALLING
// `Target.createTarget`
// would be the stronger oracle and is rejected on purpose: on real Chrome it
// succeeds, and succeeding means opening an unwanted tab in the operator's
// browser to learn something.

import type { Browser } from "playwright-core";
import { browserAnswer, openCdp } from "../../util/cdp-open.js";
import { DeadlineError, teardownCall } from "../../util/deadline.js";
import { docsUrl } from "../../util/docs-links.js";
import { log } from "../../util/logging.js";

/** `Electron/39.8.8`. Anchored on the token boundary so a page title or a path
 *  segment containing the word cannot match. */
const ELECTRON_UA = /\bElectron\/([0-9][\w.]*)/;
/** The app's own token, which Electron splices between the Gecko comment and the
 *  Chrome token: `… (KHTML, like Gecko) Code/1.122.1 Chrome/142.0.7444.265 …`.
 *  Present on every Electron app that has not replaced its UA; absent is not
 *  fatal — the banner then says "an Electron app". */
const APP_UA = /\(KHTML, like Gecko\)\s+([A-Za-z][\w.-]*\/[\w.]+)\s+Chrome\//;

/** What the attach lane needs to know about the far end, resolved once per
 *  connection. Carries the engine AND the two behaviours that differ with it, so
 *  the attach lane consumes a record instead of re-deriving either from the
 *  engine name — which would put an `engine === "electron"` branch back in the
 *  session layer, where the closed core forbids it. */
export interface AttachedBrowserProfile {
  /** The two engines one loopback CDP endpoint can turn out to be. Narrower than
   *  `EngineKind` on purpose: firefox / webkit / safari have no CDP endpoint to
   *  attach to, and android is discovered over adb, never over a URL. */
  readonly engine: "chromium" | "electron";
  /** Whether the pool may mint a target. False on Electron: `Target.createTarget`
   *  answers "Not supported" (measured), at the page session and the browser
   *  session alike. */
  readonly canCreateTargets: boolean;
  /** Structured fields for the attach log line. */
  readonly detail: Readonly<Record<string, string>>;
  /** The operator-facing banner this attach prints. Engine-specific because the
   *  hazards are: an attached Electron app is one logged-in application with no
   *  URL bar, not a browser holding many origins. */
  readonly warning: string;
}

const CHROMIUM_ATTACH_WARNING = [
  "================================================================",
  "  browxai is attaching to an external Chrome over CDP (BYOB).",
  "  browxai does not own this Chrome. On shutdown it detaches and does",
  "  not close the browser or reset its storage.",
  "",
  "  You accepted these risks by setting BROWX_ATTACH_CDP:",
  "  - The browser may have --disable-web-security (same-origin policy off).",
  "  - The browser holds your real profile, so every cookie, password and",
  "    signed-in tab is reachable from any page the agent visits.",
  "  - The CDP port has no authentication, so any local process can attach.",
  "",
  "  Managed mode (the default) avoids all of this. See " + docsUrl.threatModelCapabilities + ".",
  "================================================================",
].join("\n");

function electronAttachWarning(app: string, electron: string): string {
  return [
    "================================================================",
    "  browxai is attaching to a running Electron app over CDP (BYOB).",
    `  Detected: ${app} on Electron ${electron}.`,
    "",
    "  This is a live, signed-in desktop application, not a test browser.",
    "  - Everything the signed-in user can reach in that app, the agent can",
    "    reach: messages, files, tokens in localStorage. There is no URL bar",
    "    and no second origin, so the origin allowlist has nothing to fence.",
    "  - browxai does not own the app. On shutdown it detaches and leaves",
    "    the app running.",
    "  - The CDP port has no authentication. Any local process can attach to",
    "    it while the app runs, because browxai does not hold it exclusively.",
    "  - `navigate` is refused on this session: it would run a web page inside",
    "    the app's own privileged renderer and wipe its in-memory state. Drive",
    "    the app by clicking. `go_back` and `go_forward` still work.",
    "",
    "  Starting an app with --remote-debugging-port alongside --user-data-dir",
    "  matches endpoint-detection rules for cookie theft (MITRE T1539), so",
    "  expect your endpoint agent to flag it.",
    "",
    "  Managed mode (the default) avoids all of this. See " + docsUrl.threatModelCapabilities + ".",
    "================================================================",
  ].join("\n");
}

const CHROMIUM_PROFILE: AttachedBrowserProfile = {
  engine: "chromium",
  canCreateTargets: true,
  detail: { owner: "external", engine: "chromium" },
  warning: CHROMIUM_ATTACH_WARNING,
};

/** Read the far end's identity off the protocol. Best-effort by construction:
 *  any failure to reach `Browser.getVersion` yields the chromium profile, which
 *  is byte-identical to the pre-detection attach path — a probe that cannot
 *  answer must not change what an ordinary Chromium attach does. The exception is an
 *  endpoint that says nothing within the limit: it may be an Electron app, whose
 *  `navigate` refusal rests on this answer, so the attach fails. */
export async function profileAttachedBrowser(browser: Browser): Promise<AttachedBrowserProfile> {
  const ua = await browserUserAgent(browser);
  if (typeof ua !== "string") return CHROMIUM_PROFILE;
  const electron = ELECTRON_UA.exec(ua);
  if (!electron) return CHROMIUM_PROFILE;
  const electronVersion = electron[1] ?? "unknown";
  const app = APP_UA.exec(ua)?.[1] ?? "an Electron app";
  return {
    engine: "electron",
    canCreateTargets: false,
    detail: { owner: "external", engine: "electron", app, electron: electronVersion },
    warning: electronAttachWarning(app, electronVersion),
  };
}

async function browserUserAgent(browser: Browser): Promise<string | undefined> {
  try {
    const cdp = await openCdp(() => browser.newBrowserCDPSession());
    try {
      const result = (await browserAnswer(cdp.send("Browser.getVersion"))) as
        { userAgent?: unknown } | null | undefined;
      return typeof result?.userAgent === "string" ? result.userAgent : undefined;
    } finally {
      await teardownCall(cdp.detach());
    }
  } catch (err) {
    if (err instanceof DeadlineError) throw err;
    // No browser-level CDP session, or the endpoint answered nothing usable.
    // Undefined means "the protocol did not say", which the caller reads as
    // chromium — never as electron.
    log.warn("electron-detect: Browser.getVersion probe failed; assuming chromium", {
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
