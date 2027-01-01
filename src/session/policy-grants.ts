// What a session's permission policy grants in the browser, in the form
// `applyPermissions` (`emulation.ts`) needs to keep it in place when it replaces
// one origin's grants.

import { engineDeclaration } from "../engine/index.js";
import type { PolicyGrants } from "./emulation.js";
import { allowedByPolicy } from "./permission.js";
import type { SessionEntry } from "./registry.js";

/** A Chromium browser reads a grant for one origin as that origin's whole set,
 *  so there the names the policy allows go with every per-origin grant. */
export function policyGrantsOf(e: Pick<SessionEntry, "permission" | "session">): PolicyGrants {
  const everywhere = allowedByPolicy(e.permission);
  const chromium = engineDeclaration(e.session.engine)?.deep === true;
  return { everywhere, perOrigin: chromium ? everywhere : [] };
}
