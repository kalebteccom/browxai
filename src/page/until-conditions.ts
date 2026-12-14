// The structured `until` conditions of `await_human`, pure and clock-free.
//
// The watcher (until-watch.ts) reads the asking page once per probe into an
// `UntilSnapshot`: its URL, whether a named cookie is in the session's context,
// and whether the selectors match a visible element. These rules say whether
// every condition the agent named holds right now (AND). Timing, the settle
// window, lives in auth-surface-settle.ts, shared with `until:"auto"`.

import { redactUrl, siteOf } from "./auth-surface-rules.js";
import type { Detection, DetectorState } from "./auth-surface-settle.js";

/** A detection watch for one wait, engine-blind. `"auto"` may not arm (no
 *  sign-in surface at ask time); structured conditions always arm. */
export interface DetectionWatch {
  readonly armed: boolean;
  /** Resolves once on a detected completion; never rejects; never resolves
   *  when not armed or after `stop()`. */
  readonly settled: Promise<Detection>;
  /** True while the last detection still holds (nothing moved since). */
  holds(): boolean;
  /** The next detection after now, once the page settles again. */
  next(): Promise<Detection>;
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

/** The longest origin plus path a URL glob is matched against. The page
 *  controls its path (`pushState` can set megabytes), so a longer one counts
 *  as not matching. */
export const URL_GLOB_MAX_INPUT = 8_192;

/** One token of a compiled URL glob. */
type GlobToken = { lit: string } | "?" | "*" | "**";

/** A compiled URL glob. `**` matches any run of characters, `*` any run
 *  without a `/`, `?` one character that is not a `/`. Everything else is
 *  literal. */
export type UrlGlob = readonly GlobToken[];

export function compileUrlGlob(glob: string): UrlGlob {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      // `***` and longer collapse into one `**`. cap: glob.length (i only grows).
      while (glob[i + 1] === "*") i++;
      tokens.push("**");
    } else if (ch === "*") tokens.push("*");
    else if (ch === "?") tokens.push("?");
    else tokens.push({ lit: ch });
  }
  return tokens;
}

/**
 * Match a compiled glob against the whole of `input`. A state-set simulation
 * of the glob as an automaton, with no backtracking: one pass over the input,
 * each step touching every pattern position at most twice, so the cost is
 * input length times pattern length whatever the input holds. Input over
 * `URL_GLOB_MAX_INPUT` does not match.
 */
export function urlGlobMatches(glob: UrlGlob, input: string): boolean {
  if (input.length > URL_GLOB_MAX_INPUT) return false;
  const m = glob.length;
  let states = new Uint8Array(m + 1);
  let next = new Uint8Array(m + 1);
  const close = (s: Uint8Array): void => {
    // A star matches the empty run: reaching it also reaches the token after.
    for (let j = 0; j < m; j++)
      if (s[j] && typeof glob[j] === "string" && glob[j] !== "?") s[j + 1] = 1;
  };
  states[0] = 1;
  close(states);
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    next.fill(0);
    let alive = false;
    for (let j = 0; j < m; j++) {
      if (!states[j]) continue;
      const t = glob[j]!;
      if (t === "**" || (t === "*" && c !== "/")) next[j] = 1;
      else if ((t === "?" && c !== "/") || (typeof t === "object" && t.lit === c)) next[j + 1] = 1;
      else continue;
      alive = true;
    }
    if (!alive) return false;
    close(next);
    [states, next] = [next, states];
  }
  return states[m] === 1;
}

/** True when a cookie's domain is `want` or a subdomain of it. A leading dot
 *  on either side is ignored, and the compare is case-insensitive. */
export function cookieDomainMatches(cookieDomain: string, want: string): boolean {
  const have = cookieDomain.replace(/^\./, "").toLowerCase();
  const target = want.replace(/^\./, "").toLowerCase();
  return have === target || have.endsWith(`.${target}`);
}

/** True when a cookie domain is the page's site (registrable domain, or the
 *  host for an IP or a single-label name) or a subdomain of it. False for a
 *  page with no web origin. */
export function cookieDomainInSite(domain: string, pageUrl: string): boolean {
  let host: string;
  try {
    host = new URL(siteOf(pageUrl)).hostname;
  } catch {
    return false;
  }
  return host !== "" && cookieDomainMatches(domain, host);
}

/** The rule state for one wait on structured conditions. Always armed: the
 *  agent named what done means, so there is nothing to decide at ask time. */
export class UntilRules {
  readonly armed = true;
  private readonly startKey: string;
  private readonly urlPattern: UrlGlob | null;

  constructor(
    private readonly conditions: UntilConditions,
    startUrl: string,
  ) {
    this.startKey = redactUrl(startUrl);
    this.urlPattern =
      conditions.urlMatches !== undefined ? compileUrlGlob(conditions.urlMatches) : null;
  }

  observe(s: UntilSnapshot): { holds: true } | { holds: false; reason: UntilHoldReason } {
    const key = redactUrl(s.currentUrl);
    if (this.urlPattern && !urlGlobMatches(this.urlPattern, key))
      return { holds: false, reason: "url-not-matched" };
    if (this.conditions.urlLeft && key === this.startKey)
      return { holds: false, reason: "url-not-left" };
    if (s.cookiePresent === false) return { holds: false, reason: "cookie-missing" };
    if (s.selectorVisible === false) return { holds: false, reason: "selector-not-visible" };
    if (s.selectorGone === false) return { holds: false, reason: "selector-visible" };
    return { holds: true };
  }
}
