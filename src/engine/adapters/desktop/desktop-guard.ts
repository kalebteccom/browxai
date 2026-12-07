// The session's policy, bound once at session open to the operator's allowlist
// and limits: the `DesktopGuard` a desktop handle carries. The tools ask it
// before they reach the helper.

import type {
  DesktopAppVerb,
  DesktopAppVerdict,
  DesktopGuard,
  DesktopLimitKind,
  DesktopPlatform,
} from "../../desktop-types.js";
import { desktopAppVerdict, isBuiltInBanned } from "./desktop-app-policy.js";
import { onDesktopList } from "./desktop-config.js";
import { formatIdentity, parseIdentity, type DesktopIdentity } from "./desktop-identity.js";
import { DesktopRateLimiter, type DesktopLimits } from "./desktop-limits.js";

export class SessionDesktopGuard implements DesktopGuard {
  private readonly limiter: DesktopRateLimiter;

  constructor(
    private readonly platform: DesktopPlatform,
    private readonly apps: readonly DesktopIdentity[],
    limits: DesktopLimits,
    now?: () => number,
  ) {
    this.limiter = new DesktopRateLimiter(limits, now);
  }

  canonical(raw: string): string {
    return formatIdentity(parseIdentity(this.platform, raw));
  }

  /** An identity that does not parse is not on the list, and neither is an app
   *  on the built-in block list (Browxai itself included), whatever the list
   *  says. */
  listed(identity: string): boolean {
    try {
      const id = parseIdentity(this.platform, identity);
      return !isBuiltInBanned(id) && onDesktopList(this.apps, id);
    } catch {
      return false;
    }
  }

  verdict(verb: DesktopAppVerb, identity: string): DesktopAppVerdict {
    return desktopAppVerdict(
      verb,
      parseIdentity(this.platform, identity),
      this.apps,
      this.platform,
    );
  }

  take(kind: DesktopLimitKind): void {
    this.limiter.take(kind);
  }
}
