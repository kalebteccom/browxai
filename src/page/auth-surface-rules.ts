// `until:"auto"` arming and completion rules, pure and clock-free.
//
// The watcher (auth-surface-watch.ts) feeds one snapshot per probe: for each of
// the session's pages, its URL and whether it shows a sign-in surface. These
// rules decide whether detection arms at ask time and whether "signed in" holds
// right now. Timing (the settle window) lives in auth-surface-settle.ts.

/** One page as one probe saw it. `surface` is null when the probe could not
 *  read the page (navigating, closed, wedged): unknown, so never "signed in". */
export interface PageSurface {
  url: string;
  surface: boolean | null;
}

export interface SurfaceSnapshot {
  pages: PageSurface[];
  /** URL of the page the wait is about: the asking page, or the newest open
   *  page of the session once that one closed. */
  currentUrl: string;
}

/** Why "signed in" does not hold yet. Rule names only, never a URL. */
export type HoldReason =
  "surface-present" | "probe-failed" | "url-seen-with-surface" | "site-saw-surface";

export type RuleVerdict = { holds: true } | { holds: false; reason: HoldReason };

const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;
// Second-level labels that sit under a two-letter country code as a public
// suffix (example.co.uk, example.com.au). An approximation of the public suffix
// list: see siteOf.
const COUNTRY_SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "edu", "ac", "ne", "or"]);

/**
 * The site of a URL: scheme plus an approximation of the registrable domain.
 * IP literals and single-label hosts are their own site. browxai ships no
 * public suffix list, so two hosts under one multi-tenant suffix
 * (a.github.io, b.github.io) read as one site. That only matters for rule 3,
 * and rules 1 and 2 still hold a wait on any page that showed a surface.
 */
export function siteOf(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return u.protocol;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (IP_HOST.test(host)) return `${u.protocol}//${host}`;
  const labels = host.split(".");
  if (labels.length <= 2) return `${u.protocol}//${host}`;
  const tld = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  const keep = tld.length === 2 && COUNTRY_SECOND_LEVEL.has(second) ? 3 : 2;
  return `${u.protocol}//${labels.slice(-keep).join(".")}`;
}

/** Origin plus path, query and fragment dropped. Non-web URLs keep their
 *  scheme only, so a `data:` body never becomes a key or a result. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return u.protocol;
    return `${u.origin}${u.pathname}`;
  } catch {
    return "invalid-url";
  }
}

/** True when the page shows any sign-in surface. */
export function anySurface(snapshot: SurfaceSnapshot): boolean {
  return snapshot.pages.some((p) => p.surface === true);
}

/**
 * The rule state for one armed wait. Records every origin + path and every
 * site seen with a sign-in surface, and answers whether the completion rules
 * hold for a snapshot:
 *
 *  1. no sign-in surface on any of the session's pages, popups included;
 *  2. the current page's origin + path never showed one during this wait;
 *  3. the current page's site is the starting site, or one where no sign-in
 *     surface was seen (an identity provider's consent page stays pending).
 */
export class AuthAutoRules {
  readonly armed: boolean;
  private readonly startSite: string;
  private readonly surfaceUrls = new Set<string>();
  private readonly surfaceSites = new Set<string>();

  /** `initial` is the snapshot taken at ask time; it decides arming. */
  constructor(startUrl: string, initial: SurfaceSnapshot) {
    this.startSite = siteOf(startUrl);
    this.armed = anySurface(initial);
    this.record(initial);
  }

  observe(snapshot: SurfaceSnapshot): RuleVerdict {
    this.record(snapshot);
    if (snapshot.pages.some((p) => p.surface === null))
      return { holds: false, reason: "probe-failed" };
    if (anySurface(snapshot)) return { holds: false, reason: "surface-present" };
    const current = snapshot.currentUrl;
    if (this.surfaceUrls.has(redactUrl(current))) {
      return { holds: false, reason: "url-seen-with-surface" };
    }
    const site = siteOf(current);
    if (site !== this.startSite && this.surfaceSites.has(site)) {
      return { holds: false, reason: "site-saw-surface" };
    }
    return { holds: true };
  }

  private record(snapshot: SurfaceSnapshot): void {
    for (const p of snapshot.pages) {
      if (p.surface !== true) continue;
      this.surfaceUrls.add(redactUrl(p.url));
      this.surfaceSites.add(siteOf(p.url));
    }
  }
}
