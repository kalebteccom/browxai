// `until:"auto"` sign-in detection: the Playwright side.
//
// `startAuthAutoWatch(page)` probes the asking page and the popups it opened
// (transitively) for a sign-in surface, decides whether detection arms, and
// while armed resolves `settled` once the person looks signed in. The caller
// (`await_human`) races `settled` against a person's answer and calls `stop()`
// when the wait ends either way.
//
// The probe runs in an isolated world of its own, made per page through CDP, so
// page script cannot patch the DOM methods it calls. It returns counts and
// booleans only. Engines with no CDP never arm: detection fails closed to "the
// person clicks Done".

import { randomBytes } from "node:crypto";
import type { CDPSession, Page, Request, Response } from "playwright-core";
import { openPageCdp } from "../util/cdp-open.js";
import { withDeadline, teardownCall } from "../util/deadline.js";
import { AUTH_SURFACE_FN, type AuthSurfaceCounts } from "./auth-surface.js";
import { AuthAutoRules, type PageSurface, type SurfaceSnapshot } from "./auth-surface-rules.js";
import { AutoDetector, type AutoDetection, type DetectorState } from "./auth-surface-settle.js";
import { followDocumentActivity } from "./document-activity.js";
import { CHALLENGE_MARKERS_FN } from "./challenge-page.js";
import { classifyChallenge } from "./challenge.js";
import type { ChallengeDocumentSignal, ChallengeMarkers } from "./challenge-types.js";

export type { AutoDetection, DetectorState } from "./auth-surface-settle.js";

export const AUTO_SETTLE_DEFAULT_MS = 2_000;
export const AUTO_SETTLE_MIN_MS = 500;
export const AUTO_SETTLE_MAX_MS = 30_000;
const POLL_DEFAULT_MS = 500;
const POLL_MIN_MS = 50;
const PROBE_TIMEOUT_MS = 1_000;
const OPENER_DEPTH = 8;
/** Consecutive failed probe calls before a page's prober gives up for good. */
const MAX_PROBE_FAILURES = 8;

export interface AuthAutoWatchOptions {
  /** Settle window in ms, clamped to 500..30000. Default 2000. */
  settleMs?: number;
  /** Probe interval in ms while armed, at least 50. Default 500. */
  pollMs?: number;
}

export interface AuthAutoWatch {
  /** Whether a sign-in surface was on a session page at ask time. When false,
   *  `settled` never resolves and `"auto"` behaves as `"none"`. */
  readonly armed: boolean;
  /** Resolves once on a detected completion; never rejects; never resolves
   *  when not armed or after `stop()`. */
  readonly settled: Promise<AutoDetection>;
  /** True while the last detection still holds. */
  holds(): boolean;
  /** The next detection after now. */
  next(): Promise<AutoDetection>;
  inspect(): DetectorState;
  /** Stop probing, drop listeners and CDP sessions. Idempotent. */
  stop(): Promise<void>;
}

function clamp(n: number | undefined, fallback: number, min: number, max: number): number {
  if (n === undefined || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Probes one page through its own CDP session and isolated world. */
class PageProber {
  private contextId: number | null = null;
  /** Probe calls that failed in a row, after the one retry each gets. */
  private failures = 0;
  /** The latest main-frame document response, replaced on each one. */
  signal: ChallengeDocumentSignal = {};

  private constructor(
    readonly page: Page,
    private readonly cdp: CDPSession,
    private readonly world: string,
  ) {}

  static async open(page: Page, world: string): Promise<PageProber | null> {
    try {
      return new PageProber(page, await openPageCdp(page), world);
    } catch {
      return null;
    }
  }

  /** The world's context dies with its document. */
  invalidate(): void {
    this.contextId = null;
  }

  async close(): Promise<void> {
    await teardownCall(this.cdp.detach());
  }

  /** One read of the page: its URL and whether it shows a sign-in surface,
   *  null when unknown (the URL moved under the probe, or the probe failed). */
  async read(): Promise<PageSurface> {
    const url = this.page.url();
    try {
      const surface = await withDeadline(this.surface(), PROBE_TIMEOUT_MS, "auth-surface-probe");
      return { url, surface: this.page.url() === url ? surface : null };
    } catch {
      return { url, surface: null };
    }
  }

  private async surface(): Promise<boolean> {
    const counts = await this.call<AuthSurfaceCounts>(AUTH_SURFACE_FN);
    if (counts.password + counts.oneTimeCode + counts.identifier > 0) return true;
    // A walk cut at its node bound saw only part of the page: "no field" is
    // unknown there, so the probe fails (null) and nothing completes.
    if (counts.truncated) throw new Error("auth-surface probe truncated");
    const markers = await this.call<ChallengeMarkers>(CHALLENGE_MARKERS_FN);
    return classifyChallenge(markers, this.signal) !== undefined;
  }

  /** Run `fn` in the probe world. A cached context id goes stale with its
   *  document, so a failed call makes the world again and retries once. */
  private async call<T>(fn: () => T): Promise<T> {
    if (this.failures >= MAX_PROBE_FAILURES) throw new Error("auth-surface: probe gave up");
    try {
      const value = await this.callOnce(fn).catch(() => {
        this.contextId = null;
        return this.callOnce(fn);
      });
      this.failures = 0;
      return value;
    } catch (e) {
      // A page that breaks every probe would have a world made for it twice a
      // poll. After MAX_PROBE_FAILURES in a row the prober stops: every later
      // read is unknown, so detection never arms or completes on this page.
      this.failures++;
      throw e;
    }
  }

  private async callOnce<T>(fn: () => T): Promise<T> {
    const contextId = this.contextId ?? (await this.createWorld());
    const res = await this.cdp.send("Runtime.callFunctionOn", {
      functionDeclaration: fn.toString(),
      executionContextId: contextId,
      returnByValue: true,
    });
    if (res.exceptionDetails) throw new Error("auth-surface probe threw in the page");
    return res.result.value as T;
  }

  private async createWorld(): Promise<number> {
    const { frameTree } = await this.cdp.send("Page.getFrameTree");
    const { executionContextId } = await this.cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: this.world,
    });
    this.contextId = executionContextId;
    return executionContextId;
  }
}

/** True when `candidate` was opened, directly or through other popups, by `root`. */
async function openedBy(candidate: Page, root: Page): Promise<boolean> {
  let p: Page | null = candidate;
  // cap: OPENER_DEPTH hops up the opener chain.
  for (let i = 0; i < OPENER_DEPTH; i++) {
    p = p ? await p.opener().catch(() => null) : null;
    if (!p) return false;
    if (p === root) return true;
  }
  return false;
}

class Watch implements AuthAutoWatch {
  armed = false;
  settled: Promise<AutoDetection> = new Promise<AutoDetection>(() => undefined);
  private readonly world = `browxai-auth-${randomBytes(6).toString("hex")}`;
  private readonly probers = new Map<Page, PageProber>();
  private readonly order: Page[] = [];
  private readonly requests = new Map<Request, Page>();
  private readonly cleanups: (() => void)[] = [];
  private detector: AutoDetector<SurfaceSnapshot> | null = null;
  private stopped = false;
  private noCdp = false;

  constructor(
    private readonly page: Page,
    private readonly opts: { settleMs: number; pollMs: number },
  ) {}

  async begin(): Promise<void> {
    if (!(await this.track(this.page))) {
      this.noCdp = true;
      return;
    }
    for (const p of this.page.context().pages()) {
      if (p !== this.page && (await openedBy(p, this.page))) await this.track(p);
    }
    const initial = await this.snapshot();
    const rules = new AuthAutoRules(this.page.url(), initial);
    const detector = new AutoDetector(rules, {
      probe: () => this.snapshot(),
      settleMs: this.opts.settleMs,
      pollMs: this.opts.pollMs,
    });
    this.armed = rules.armed;
    this.settled = detector.settled;
    this.detector = detector;
    for (let i = 0; i < this.requests.size; i++) detector.requestStarted();
    if (!this.armed || this.stopped) {
      await this.stop();
      return;
    }
    detector.start();
  }

  holds(): boolean {
    return this.detector?.holds() ?? false;
  }

  next(): Promise<AutoDetection> {
    return this.detector?.next() ?? new Promise<AutoDetection>(() => undefined);
  }

  inspect(): DetectorState {
    if (this.detector) return this.detector.inspect();
    return { armed: false, probes: 0, reason: this.noCdp ? "no-cdp" : "not-armed" };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.detector?.stop();
    for (const off of this.cleanups.splice(0)) off();
    const probers = [...this.probers.values()];
    this.probers.clear();
    this.requests.clear();
    await Promise.all(probers.map((p) => p.close()));
  }

  private async snapshot(): Promise<SurfaceSnapshot> {
    const open = this.order.filter((p) => !p.isClosed() && this.probers.has(p));
    if (open.length === 0) throw new Error("auth-surface: no session page left to probe");
    const pages = await Promise.all(open.map((p) => this.probers.get(p)!.read()));
    const current = this.page.isClosed() ? open[open.length - 1]! : this.page;
    return { pages, currentUrl: current.url() };
  }

  /** Start probing a page and following its navigations, requests and popups. */
  private async track(page: Page): Promise<boolean> {
    if (this.stopped || this.probers.has(page) || page.isClosed()) return this.probers.has(page);
    const prober = await PageProber.open(page, this.world);
    if (!prober || this.stopped) {
      await prober?.close();
      return false;
    }
    this.probers.set(page, prober);
    this.order.push(page);
    this.listen(page, prober);
    return true;
  }

  private listen(page: Page, prober: PageProber): void {
    const unfollow = followDocumentActivity(page, {
      navigated: () => {
        prober.invalidate();
        this.detector?.navigated();
      },
      requestStarted: (req) => {
        this.requests.set(req, page);
        this.detector?.requestStarted();
      },
      requestEnded: (req) => {
        if (this.requests.delete(req)) this.detector?.requestEnded();
      },
    });
    const onResponse = (res: Response): void => {
      if (res.frame() !== page.mainFrame() || res.request().resourceType() !== "document") return;
      const mitigated = res.headers()["cf-mitigated"];
      prober.signal = {
        status: res.status(),
        ...(mitigated ? { cfMitigated: mitigated.toLowerCase() } : {}),
      };
    };
    const onPopup = (popup: Page): void => void this.track(popup);
    const onClose = (): void => this.untrack(page);
    page.on("response", onResponse);
    page.on("popup", onPopup);
    page.on("close", onClose);
    this.cleanups.push(() => {
      unfollow();
      page.off("response", onResponse);
      page.off("popup", onPopup);
      page.off("close", onClose);
    });
  }

  /** A closed page: its requests end, and the snapshot changes shape. */
  private untrack(page: Page): void {
    const prober = this.probers.get(page);
    this.probers.delete(page);
    void prober?.close();
    for (const [req, owner] of this.requests) {
      if (owner !== page) continue;
      this.requests.delete(req);
      this.detector?.requestEnded();
    }
    this.detector?.navigated();
  }
}

/**
 * Start `until:"auto"` detection for a wait asked on `page`. Resolves once the
 * ask-time probe has run, so `armed` is final when it returns.
 */
export async function startAuthAutoWatch(
  page: Page,
  opts: AuthAutoWatchOptions = {},
): Promise<AuthAutoWatch> {
  const watch = new Watch(page, {
    settleMs: clamp(opts.settleMs, AUTO_SETTLE_DEFAULT_MS, AUTO_SETTLE_MIN_MS, AUTO_SETTLE_MAX_MS),
    pollMs: clamp(opts.pollMs, POLL_DEFAULT_MS, POLL_MIN_MS, AUTO_SETTLE_MAX_MS),
  });
  try {
    await watch.begin();
  } catch {
    // The ask-time probe could not run: fail closed, never armed.
    await watch.stop();
    watch.armed = false;
  }
  return watch;
}
