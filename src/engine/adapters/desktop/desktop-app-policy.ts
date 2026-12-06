// Which apps a desktop session may open on, launch or quit (RFC 0016 G1, G3,
// G4, section 2.4). A pure decision over the allowlist and the high-reach list,
// so every row tests without a desktop.
//
//                              open, launch                quit
//   Browxai itself             refuse (desktop-app-self)   refuse
//   list empty                 refuse (not allowlisted)    refuse
//   listed, not high-reach     allow                       allow
//   listed, high-reach         a person, every time        allow
//   not listed, high-reach     refuse (high-reach)         refuse
//   not listed, otherwise      a person, every time        refuse
//
// "A person" is the `native_desktop_app` confirm hook. `approve_actions` cannot
// grant it, and with no human channel it refuses. Quit is polite only, and only
// for an app on the list.
//
// "Browxai itself" is the app's own bundle id and its desktop helper's. It is
// checked first, so listing it on BROWX_DESKTOP_APPS changes nothing: a session
// on the companion window could otherwise click the controls that set what the
// agent may do. The helper refuses input to both ids again on its side.

import type { DesktopAppVerb, DesktopAppVerdict, DesktopPlatform } from "../../desktop-types.js";
import { APPS_ENV, notAllowlistedError, onDesktopList } from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { highReachCategory } from "./desktop-high-reach.js";
import { formatIdentity, type DesktopIdentity } from "./desktop-identity.js";

/** Browxai's own bundle ids: the app with the companion window, and the desktop
 *  helper. Exact ids, compared without case, as every bundle id is. */
export const BROWXAI_SELF_BUNDLE_IDS: readonly string[] = [
  "com.kalebtec.browxai",
  "com.kalebtec.browxai.desktop-helper",
];

/** Whether `id` names Browxai's own app or its desktop helper. */
export function isBrowxaiSelf(id: DesktopIdentity): boolean {
  if (id.form !== "bundle") return false;
  const value = id.value.toLowerCase();
  return BROWXAI_SELF_BUNDLE_IDS.some((self) => self.toLowerCase() === value);
}

function selfRefusal(identity: string, verb: DesktopAppVerb): DesktopError {
  return new DesktopError(
    DESKTOP_EXTRA_CODES.selfApp,
    `"${identity}" is Browxai itself, so ${verb} is refused. A desktop session never reaches ` +
      `Browxai's own windows, even when ${APPS_ENV} lists it.`,
  );
}

function refuse(identity: string, error: DesktopError): DesktopAppVerdict {
  return { kind: "refuse", identity, code: error.code, error: error.message };
}

export function desktopAppVerdict(
  verb: DesktopAppVerb,
  id: DesktopIdentity,
  apps: readonly DesktopIdentity[],
  platform: DesktopPlatform,
): DesktopAppVerdict {
  const identity = formatIdentity(id);
  if (isBrowxaiSelf(id)) return refuse(identity, selfRefusal(identity, verb));
  if (apps.length === 0) return refuse(identity, notAllowlistedError(platform));
  const listed = onDesktopList(apps, id);
  const category = highReachCategory(id);
  if (listed && (category === undefined || verb === "quit")) return { kind: "allow", identity };
  if (listed) {
    // The trusted `why` names the verb the person is asked about: the prompt,
    // the log line and a refusal all quote it.
    const asks =
      verb === "launch" ? "every launch asks a person" : "every session open asks a person";
    return {
      kind: "confirm",
      identity,
      why: `on the built-in high-reach list (${category}), so ${asks}`,
      category,
    };
  }
  if (category !== undefined) {
    return refuse(
      identity,
      new DesktopError(
        DESKTOP_EXTRA_CODES.highReach,
        `"${identity}" is on the built-in high-reach list (${category}) and not on ${APPS_ENV}, ` +
          `so ${verb} is refused. The operator can list it there exactly; every session open ` +
          "on it still asks a person.",
      ),
    );
  }
  if (verb === "quit") {
    return refuse(
      identity,
      new DesktopError(
        DESKTOP_CODES.notAllowlisted,
        `"${identity}" is not on ${APPS_ENV}, and a desktop session only quits apps on it.`,
      ),
    );
  }
  return { kind: "confirm", identity, why: `not on ${APPS_ENV}` };
}
