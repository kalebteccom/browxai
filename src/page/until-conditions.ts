// The structured `until` conditions of `await_human`, pure and clock-free.
//
// The watcher (until-watch.ts) reads the asking page once per probe into an
// `UntilSnapshot`: its URL, whether a named cookie is in the session's context,
// and whether the selectors match a visible element. These rules say whether
// every condition the agent named holds right now (AND). Timing, the settle
// window, lives in auth-surface-settle.ts, shared with `until:"auto"`.

import { redactUrl } from "./auth-surface-rules.js";
import type { Detection, DetectorState } from "./auth-surface-settle.js";

/** A detection watch for one wait, engine-blind. `"auto"` may not arm (no
 *  sign-in surface at ask time); structured conditions always arm. */
export interface DetectionWatch {
  readonly armed: boolean;
  /** Resolves once on a detected completion; never rejects; never resolves
   *  when not armed or after `stop()`. */
  readonly settled: Promise<Detection>;
  inspect(): DetectorState;
  /** Stop probing and drop listeners. Idempotent. */
  stop(): Promise<void>;
}

/** What `await_human` watches for: `"auto"` or the structured conditions. */
export type UntilSpec = "auto" | UntilConditions;

/** Starts a watch on the session's page. Set by the engine's post-wire; a
 *  session without one gets no detection. Rejects with `UntilSpecError` for a
 *  selector that cannot be parsed. */
export type DetectionWatchFactory = (until: UntilSpec) => Promise<DetectionWatch>;

/** A `until` the page cannot evaluate (a selector that does not parse). The
 *  message names the field, never the page. */
export class UntilSpecError extends Error {}

/** The structured form of `until`. Every condition named must hold. */
export interface UntilConditions {
  /** Glob on the page's origin plus path; query and fragment are ignored. */
  urlMatches?: string;
  /** The page's origin plus path differs from the one at ask time. */
  urlLeft?: true;
  /** A cookie with this name is in the session's context. `domain` narrows it
   *  to that domain or a subdomain of it. Names only: no value is read out. */
  cookie?: { name: string; domain?: string };
  /** An element matching this selector is visible in the main frame. */
  selectorVisible?: string;
  /** No element matching this selector is visible in the main frame. */
  selectorGone?: string;
  /** How long the conditions must hold, in ms. Default 2000, 500 to 30000. */
  settleMs?: number;
}

/** What one probe saw. `null` fields are conditions the agent did not name. */
export interface UntilSnapshot {
  currentUrl: string;
  cookiePresent: boolean | null;
  selectorVisible: boolean | null;
  selectorGone: boolean | null;
}

/** Why the conditions do not hold yet. Rule names only, never a URL or value. */
export type UntilHoldReason =
  | "url-not-matched"
  | "url-not-left"
  | "cookie-missing"
  | "selector-not-visible"
  | "selector-visible";

/** True when the agent named at least one condition. */
export function namesACondition(c: UntilConditions): boolean {
  return (
    c.urlMatches !== undefined ||
    c.urlLeft === true ||
    c.cookie !== undefined ||
    c.selectorVisible !== undefined ||
    c.selectorGone !== undefined
  );
}

/**
 * A URL glob as a regular expression over the whole of origin plus path.
 * `**` matches any run of characters, `*` any run without a `/`, `?` one
 * character that is not a `/`. Everything else is literal.
 */
export function urlGlobToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** True when a cookie's domain is `want` or a subdomain of it. A leading dot
 *  on either side is ignored, and the compare is case-insensitive. */
export function cookieDomainMatches(cookieDomain: string, want: string): boolean {
  const have = cookieDomain.replace(/^\./, "").toLowerCase();
  const target = want.replace(/^\./, "").toLowerCase();
  return have === target || have.endsWith(`.${target}`);
}

/** The rule state for one wait on structured conditions. Always armed: the
 *  agent named what done means, so there is nothing to decide at ask time. */
export class UntilRules {
  readonly armed = true;
  private readonly startKey: string;
  private readonly urlPattern: RegExp | null;

  constructor(
    private readonly conditions: UntilConditions,
    startUrl: string,
  ) {
    this.startKey = redactUrl(startUrl);
    this.urlPattern =
      conditions.urlMatches !== undefined ? urlGlobToRegExp(conditions.urlMatches) : null;
  }

  observe(s: UntilSnapshot): { holds: true } | { holds: false; reason: UntilHoldReason } {
    const key = redactUrl(s.currentUrl);
    if (this.urlPattern && !this.urlPattern.test(key))
      return { holds: false, reason: "url-not-matched" };
    if (this.conditions.urlLeft && key === this.startKey)
      return { holds: false, reason: "url-not-left" };
    if (s.cookiePresent === false) return { holds: false, reason: "cookie-missing" };
    if (s.selectorVisible === false) return { holds: false, reason: "selector-not-visible" };
    if (s.selectorGone === false) return { holds: false, reason: "selector-visible" };
    return { holds: true };
  }
}
