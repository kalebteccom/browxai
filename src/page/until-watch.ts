// `await_human` detection, the Playwright side: `until:"auto"` and the
// structured conditions behind one entry point.
//
// `startUntilWatch(page, until)` returns a watch whose `settled` resolves once
// the wait looks done. `"auto"` goes to the sign-in watch (auth-surface-watch.ts).
// The structured form reads the asking page on a poll (its URL, cookie names in
// its context, selector visibility in its main frame) and completes through the
// same settle window, which restarts on every main-frame navigation and every
// document request.
//
// Nothing here reads a cookie value into a result or a log: cookies are matched
// by name (and domain) and dropped. Selectors run through Playwright's own
// locator engine, so this module ships no page-side function of its own.

import type { Page, Request } from "playwright-core";
import {
  AUTO_SETTLE_DEFAULT_MS,
  AUTO_SETTLE_MAX_MS,
  AUTO_SETTLE_MIN_MS,
  startAuthAutoWatch,
} from "./auth-surface-watch.js";
import { AutoDetector, type Detection, type DetectorState } from "./auth-surface-settle.js";
import { followDocumentActivity } from "./document-activity.js";
import {
  UntilRules,
  UntilSpecError,
  cookieDomainInSite,
  cookieDomainMatches,
  type DetectionWatch,
  type UntilConditions,
  type UntilSnapshot,
  type UntilSpec,
} from "./until-conditions.js";
import { withDeadline } from "../util/deadline.js";

type UntilWatch = DetectionWatch;

const POLL_MS = 500;
const PROBE_TIMEOUT_MS = 1_000;

export interface UntilWatchOptions {
  /** Probe interval while armed. Tests only shorten it. */
  pollMs?: number;
}

function clampSettle(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return AUTO_SETTLE_DEFAULT_MS;
  return Math.min(AUTO_SETTLE_MAX_MS, Math.max(AUTO_SETTLE_MIN_MS, Math.round(ms)));
}

async function visibleCount(page: Page, selector: string): Promise<number> {
  return page.locator(selector).filter({ visible: true }).count();
}

/** One read of the asking page against the named conditions. */
async function probeConditions(page: Page, c: UntilConditions): Promise<UntilSnapshot> {
  const currentUrl = page.url();
  let cookiePresent: boolean | null = null;
  if (c.cookie) {
    const { name, domain } = c.cookie;
    // Only the cookies a request to the current page would carry, so the
    // condition is no oracle over the rest of the profile's cookie jar.
    const inSite = domain === undefined || cookieDomainInSite(domain, currentUrl);
    const cookies = inSite ? await page.context().cookies(currentUrl) : [];
    cookiePresent = cookies.some(
      (k) => k.name === name && (domain === undefined || cookieDomainMatches(k.domain, domain)),
    );
  }
  const selectorVisible =
    c.selectorVisible !== undefined ? (await visibleCount(page, c.selectorVisible)) > 0 : null;
  const selectorGone =
    c.selectorGone !== undefined ? (await visibleCount(page, c.selectorGone)) === 0 : null;
  if (page.url() !== currentUrl) throw new Error("until: the page moved under the probe");
  return { currentUrl, cookiePresent, selectorVisible, selectorGone };
}

/** Refuse a selector Playwright cannot parse, and a cookie domain outside the
 *  asking page's site. Any other failure (the page is navigating) is left to
 *  the poll, which treats it as "not yet". */
async function checkSpec(page: Page, c: UntilConditions): Promise<void> {
  if (c.cookie?.domain !== undefined && !cookieDomainInSite(c.cookie.domain, page.url())) {
    throw new UntilSpecError(
      "await_human: until.cookie.domain must be the asking page's site or a subdomain of it",
    );
  }
  for (const [field, selector] of [
    ["selectorVisible", c.selectorVisible],
    ["selectorGone", c.selectorGone],
  ] as const) {
    if (selector === undefined) continue;
    try {
      await visibleCount(page, selector);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/selector|parse|unexpected token|unknown engine/i.test(msg)) {
        throw new UntilSpecError(`await_human: until.${field} is not a valid selector`);
      }
    }
  }
}

class ConditionWatch implements UntilWatch {
  readonly armed = true;
  readonly settled;
  private readonly detector: AutoDetector<UntilSnapshot>;
  private readonly requests = new Set<Request>();
  private readonly unfollow: () => void;

  constructor(page: Page, conditions: UntilConditions, pollMs: number) {
    this.detector = new AutoDetector(new UntilRules(conditions, page.url()), {
      probe: () => withDeadline(probeConditions(page, conditions), PROBE_TIMEOUT_MS, "until-probe"),
      settleMs: clampSettle(conditions.settleMs),
      pollMs,
      rule: "until",
    });
    this.settled = this.detector.settled;
    this.unfollow = followDocumentActivity(page, {
      navigated: () => this.detector.navigated(),
      requestStarted: (req) => {
        this.requests.add(req);
        this.detector.requestStarted();
      },
      requestEnded: (req) => {
        if (this.requests.delete(req)) this.detector.requestEnded();
      },
    });
    this.detector.start();
  }

  inspect(): DetectorState {
    return this.detector.inspect();
  }

  holds(): boolean {
    return this.detector.holds();
  }

  next(): Promise<Detection> {
    return this.detector.next();
  }

  stop(): Promise<void> {
    this.detector.stop();
    this.unfollow();
    this.requests.clear();
    return Promise.resolve();
  }
}

/**
 * Start detection for a wait asked on `page`. `"auto"` resolves once the
 * ask-time probe has run, so `armed` is final when it returns. Throws
 * `UntilSpecError` for a selector that cannot be parsed.
 */
export async function startUntilWatch(
  page: Page,
  until: UntilSpec,
  opts: UntilWatchOptions = {},
): Promise<UntilWatch> {
  const pollMs = opts.pollMs ?? POLL_MS;
  if (until === "auto")
    return startAuthAutoWatch(page, { settleMs: AUTO_SETTLE_DEFAULT_MS, pollMs });
  await checkSpec(page, until);
  return new ConditionWatch(page, until, pollMs);
}
