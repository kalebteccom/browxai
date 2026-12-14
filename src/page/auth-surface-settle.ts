// The poll loop and the settle window behind `await_human` detection, for
// `until:"auto"` and for the structured `until` conditions alike.
//
// "Done" counts only after the rules (auth-surface-rules.ts for "auto",
// until-conditions.ts for the structured form) held without a break for
// `settleMs`, with no main-frame navigation and no document request in flight
// during that window, and held again on a probe taken at its end. A redirect
// chain (an OAuth callback, SSO hops) restarts the window on every hop, so
// detection completes on the last page only.
//
// The probe is injected, so this module runs on plain timers and unit tests
// drive it with fake ones.
//
// A completion does not stop the loop. The in-page control can hold a
// detection for a countdown, and when the countdown ends the caller asks
// `holds()` whether the page still looks done: any navigation, document request
// or probe that no longer holds since the completion says no. Polling then goes
// on, and the next completion, after a fresh settle window, resolves `next()`.

import { redactUrl } from "./auth-surface-rules.js";
import { sanitizeUrl } from "../util/url-sanitizer.js";

/** What a detected completion reports. The URL is origin plus path only. */
export interface Detection {
  rule: "auto" | "until";
  url: string;
}

/** The `until:"auto"` form of a detection. */
export type AutoDetection = Detection;

/** Why detection has not completed, as a rule name, never a URL or a value: a
 *  rule's hold reason (`surface-present`, `cookie-missing`, ...) or one of
 *  `request-in-flight`, `settling`, `not-armed`, `no-cdp`, `stopped`,
 *  `detected`. */
export type DetectorReason = string;

/** A read-only view for logs and tests. Rule names and counts only. */
export interface DetectorState {
  armed: boolean;
  probes: number;
  reason: DetectorReason | null;
}

/** A rule set the settle loop drives: whether it armed at ask time, and
 *  whether it holds on one probe. */
export interface DetectorRules<S> {
  readonly armed: boolean;
  observe(snapshot: S): { holds: true } | { holds: false; reason: string };
}

export interface AutoDetectorOptions<S> {
  /** Read every watched page. Rejections count as a failed probe. */
  probe: () => Promise<S>;
  settleMs: number;
  pollMs: number;
  /** The rule a detection reports. Default `"auto"`. */
  rule?: Detection["rule"];
}

interface SettleWindow {
  generation: number;
  timer: ReturnType<typeof setTimeout>;
}

export class AutoDetector<S extends { currentUrl: string }> {
  /** Resolves once, on a detected completion. Never rejects. Never resolves
   *  when detection did not arm or was stopped, so racing it against a
   *  person's answer is always safe. */
  readonly settled: Promise<Detection>;
  private resolveSettled!: (d: Detection) => void;
  private waiters: ((d: Detection) => void)[] = [];
  private stopped = false;
  // Bumped on every navigation and document request start: a probe or a
  // window that began under an older generation says nothing about now.
  private generation = 0;
  private inflight = 0;
  private window: SettleWindow | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private ticking = false;
  private tickAgain = false;
  private readonly state: DetectorState;

  constructor(
    private readonly rules: DetectorRules<S>,
    private readonly opts: AutoDetectorOptions<S>,
  ) {
    this.settled = new Promise((resolve) => {
      this.resolveSettled = resolve;
    });
    this.state = { armed: rules.armed, probes: 0, reason: rules.armed ? null : "not-armed" };
  }

  /** Begin polling. A wait that did not arm never polls. */
  start(): void {
    if (!this.rules.armed || this.stopped) return;
    this.schedule(0);
  }

  /** A main-frame navigation on any session page, same-document ones included. */
  navigated(): void {
    this.lapse();
    this.generation++;
    this.closeWindow();
    this.kick();
  }

  /** A document request started on any session page. */
  requestStarted(): void {
    this.lapse();
    this.generation++;
    this.inflight++;
    this.closeWindow();
  }

  /** A document request finished or failed. */
  requestEnded(): void {
    this.inflight = Math.max(0, this.inflight - 1);
    if (this.inflight === 0) this.kick();
  }

  inspect(): DetectorState {
    return { ...this.state };
  }

  /** True while the last completion still holds: no navigation, no document
   *  request and no failing probe since. */
  holds(): boolean {
    return !this.stopped && this.state.reason === "detected";
  }

  /** The next completion after now. Never resolves after `stop()`. */
  next(): Promise<Detection> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.rules.armed) this.state.reason = "stopped";
    this.waiters = [];
    this.closeWindow();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** The page moved since the last completion, so it no longer holds. */
  private lapse(): void {
    if (this.state.reason === "detected") this.state.reason = "moved";
  }

  /** Probe as soon as possible, after the probe in flight if there is one. */
  private kick(): void {
    if (!this.rules.armed) return;
    if (this.ticking) this.tickAgain = true;
    else this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.tick(), delayMs);
  }

  private async snapshot(): Promise<S | null> {
    try {
      return await this.opts.probe();
    } catch {
      return null;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.ticking) {
      this.tickAgain = true;
      return;
    }
    this.ticking = true;
    const generation = this.generation;
    try {
      const snap = await this.snapshot();
      if (this.stopped) return;
      this.state.probes++;
      const verdict = snap
        ? this.rules.observe(snap)
        : ({ holds: false, reason: "probe-failed" } as const);
      // A navigation or document request during the probe makes it stale.
      if (generation !== this.generation) return;
      if (!verdict.holds) {
        this.closeWindow();
        this.state.reason = verdict.reason;
      } else if (this.inflight > 0) {
        this.closeWindow();
        this.state.reason = "request-in-flight";
      } else if (this.state.reason !== "detected") {
        this.state.reason = "settling";
        this.openWindow(generation);
      }
    } finally {
      this.ticking = false;
      const again = this.tickAgain;
      this.tickAgain = false;
      this.schedule(again ? 0 : this.opts.pollMs);
    }
  }

  private openWindow(generation: number): void {
    if (this.window) return;
    const timer = setTimeout(() => void this.finish(generation), this.opts.settleMs);
    this.window = { generation, timer };
  }

  private closeWindow(): void {
    if (this.window) clearTimeout(this.window.timer);
    this.window = null;
  }

  /** The end of a settle window: check once more before completing. */
  private async finish(generation: number): Promise<void> {
    if (this.stopped || this.window?.generation !== generation) return;
    const snap = await this.snapshot();
    if (this.stopped) return;
    this.state.probes++;
    const verdict = snap ? this.rules.observe(snap) : null;
    const quiet = generation === this.generation && this.inflight === 0;
    if (!snap || !verdict?.holds || !quiet) {
      if (this.window?.generation === generation) this.closeWindow();
      if (verdict && !verdict.holds) this.state.reason = verdict.reason;
      return;
    }
    this.complete(snap.currentUrl);
  }

  private complete(currentUrl: string): void {
    const detection: Detection = { rule: this.opts.rule ?? "auto", url: detectionUrl(currentUrl) };
    this.closeWindow();
    this.state.reason = "detected";
    this.resolveSettled(detection);
    for (const resolve of this.waiters.splice(0)) resolve(detection);
  }
}

/** The URL a detection reports: origin plus path, with token-shaped path
 *  segments (ids, UUIDs, long hex, opaque tokens) as `:id`. */
export function detectionUrl(url: string): string {
  return sanitizeUrl(redactUrl(url));
}
