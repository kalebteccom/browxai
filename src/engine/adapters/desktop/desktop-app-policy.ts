// Which apps a desktop session may open on, launch or quit (RFC 0016 G1, G3,
// G4, section 2.4). A pure decision over the allowlist and the high-reach list,
// so every row tests without a desktop.
//
//                              open, launch                quit
//   list empty                 refuse (not allowlisted)    refuse
//   listed, not high-reach     allow                       allow
//   listed, high-reach         a person, every time        allow
//   not listed, high-reach     refuse (high-reach)         refuse
//   not listed, otherwise      a person, every time        refuse
//
// "A person" is the `native_desktop_app` confirm hook. `approve_actions` cannot
// grant it, and with no human channel it refuses. Quit is polite only, and only
// for an app on the list.

import type { DesktopAppVerb, DesktopAppVerdict, DesktopPlatform } from "../../desktop-types.js";
import { APPS_ENV, notAllowlistedError, onDesktopList } from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { highReachCategory } from "./desktop-high-reach.js";
import { formatIdentity, type DesktopIdentity } from "./desktop-identity.js";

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
  if (apps.length === 0) return refuse(identity, notAllowlistedError(platform));
  const listed = onDesktopList(apps, id);
  const category = highReachCategory(id);
  if (listed && (category === undefined || verb === "quit")) return { kind: "allow", identity };
  if (listed) {
    return {
      kind: "confirm",
      identity,
      why: `on the built-in high-reach list (${category}), so every session open asks a person`,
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
