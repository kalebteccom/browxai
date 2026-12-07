// Which apps a desktop session may open on, launch or quit (RFC 0016 G1, G3,
// G4, section 2.4). A pure decision over the allowlist and the high-reach list,
// so every row tests without a desktop.
//
//                              open, launch                quit
//   Browxai itself             refuse (desktop-app-self)   refuse
//   built-in block list        refuse (permabanned)        refuse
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
// The built-in block list (desktop-permaban.ts) is checked first, so listing
// one of its apps on BROWX_DESKTOP_APPS changes nothing. Browxai's own family
// refuses as `desktop-app-self`: a session on the companion window could
// otherwise click the controls that set what the agent may do. The helper
// refuses input to the app and its helper again on its side. Every other entry
// refuses as `desktop-app-permabanned`.

import type { DesktopAppVerb, DesktopAppVerdict, DesktopPlatform } from "../../desktop-types.js";
import { APPS_ENV, notAllowlistedError, onDesktopList } from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { highReachCategory } from "./desktop-high-reach.js";
import { formatIdentity, type DesktopIdentity } from "./desktop-identity.js";
import { builtInBan, permabanRefusal } from "./desktop-permaban.js";

/** Browxai's own bundle ids that ship today: the app with the companion window,
 *  and the desktop helper. The app's Swift settings model copies this list.
 *  The policy refuses the whole `com.kalebtec.browxai` family, of which these
 *  are two members. */
export const BROWXAI_SELF_BUNDLE_IDS: readonly string[] = [
  "com.kalebtec.browxai",
  "com.kalebtec.browxai.desktop-helper",
];

/** Whether `id` names one of Browxai's own processes: any id in the
 *  `com.kalebtec.browxai` family on macOS, the desktop helper elsewhere. */
export function isBrowxaiSelf(id: DesktopIdentity): boolean {
  return builtInBan(id)?.self === true;
}

/** Whether `id` is on the built-in block list, Browxai's own family included. */
export function isBuiltInBanned(id: DesktopIdentity): boolean {
  return builtInBan(id) !== undefined;
}

function refuse(identity: string, error: DesktopError): DesktopAppVerdict {
  return {
    kind: "refuse",
    identity,
    code: error.code,
    error: error.message,
    ...(error.detail ? { detail: error.detail } : {}),
  };
}

export function desktopAppVerdict(
  verb: DesktopAppVerb,
  id: DesktopIdentity,
  apps: readonly DesktopIdentity[],
  platform: DesktopPlatform,
): DesktopAppVerdict {
  const identity = formatIdentity(id);
  const listed = onDesktopList(apps, id);
  const ban = builtInBan(id);
  if (ban) return refuse(identity, permabanRefusal(ban, id, verb, listed));
  if (apps.length === 0) return refuse(identity, notAllowlistedError(platform));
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
