// `until:"auto"` timing: the poll loop and the settle window.
//
// "Signed in" counts only after the rules (auth-surface-rules.ts) held without
// a break for `settleMs`, with no main-frame navigation and no document request
// in flight during that window, and held again on a probe taken at its end. A
// redirect chain (an OAuth callback, SSO hops) restarts the window on every hop,
// so detection completes on the last page only.
//
// The probe is injected, so this module runs on plain timers and unit tests
// drive it with fake ones.

import {
  redactUrl,
  type AuthAutoRules,
  type HoldReason,
  type SurfaceSnapshot,
} from "./auth-surface-rules.js";

/** What a detected completion reports. The URL is origin plus path only. */
export interface AutoDetection {
  rule: "auto";
  url: string;
}

export type DetectorReason =
  HoldReason | "request-in-flight" | "settling" | "not-armed" | "no-cdp" | "stopped" | "detected";

/** A read-only view for logs and tests. Rule names and counts only. */
export interface DetectorState {
  armed: boolean;
  probes: number;
  reason: DetectorReason | null;
}

export interface AutoDetectorOptions {
  /** Read every session page. Rejections count as a failed probe. */
  probe: () => Promise<SurfaceSnapshot>;
  settleMs: number;
  pollMs: number;
}

interface SettleWindow {
  generation: number;
  timer: ReturnType<typeof setTimeout>;
}

export class AutoDetector {
  /** Resolves once, on a detected completion. Never rejects. Never resolves
   *  when detection did not arm or was stopped, so racing it against a
   *  person's answer is always safe. */
  readonly settled: Promise<AutoDetection>;
  private resolveSettled!: (d: AutoDetection) => void;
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
    private readonly rules: AuthAutoRules,
    private readonly opts: AutoDetectorOptions,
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
    this.generation++;
    this.closeWindow();
    this.kick();
  }

  /** A document request started on any session page. */
  requestStarted(): void {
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

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.rules.armed) this.state.reason = "stopped";
    this.closeWindow();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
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

  private async snapshot(): Promise<SurfaceSnapshot | null> {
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
      } else {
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
    const detection: AutoDetection = { rule: "auto", url: redactUrl(snap.currentUrl) };
    this.stop();
    this.state.reason = "detected";
    this.resolveSettled(detection);
  }
}
