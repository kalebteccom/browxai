// Ending an `await_human` wait because detection saw it done (RFC 0029).
//
// The bridge registers every human wait here by ticket, with the prompt's kind
// and how to end it as detected. `complete` ends one, and only an `acknowledge`
// wait: an acknowledge carries no decision, so a page or an agent that makes
// detection fire ends a wait early and answers nothing. `confirm`, `choose`,
// `input`, the confirm hooks and every `ask-human` policy are refused, whatever
// asks.
//
// The countdown hook. The in-page control shows "Sign-in detected, continuing
// in 3 s" with a Not yet button. It subscribes with `onPending` for as long as
// it is shown (`withHumanControl`). When detection fires on the DevTools path and a listener says it
// is showing a countdown (returns true), the wait ends only after
// `DETECTION_COUNTDOWN_MS`, and `veto()` in that time keeps it open: detection
// stays off for the rest of that wait, so only the person's Done ends it. A
// person's answer during the countdown wins as usual. With no listener, or one
// that returns false (headless, no control shown), the wait ends at once. The
// operator channel has no countdown: the app's card is the only control there.

import { log } from "../util/logging.js";

/** What a detection reports: the rule that fired and the page's origin plus
 *  path. Never a query, a fragment, a cookie or a field value. */
export interface HumanDetection {
  rule: "auto" | "until";
  url: string;
}

/** How long a shown countdown runs before the wait ends as detected. */
export const DETECTION_COUNTDOWN_MS = 3_000;

/** How a detection attempt ended.
 *  - `completed`: the wait ended as detected.
 *  - `vetoed`: the person pressed Not yet; detection is off for this wait.
 *  - `refused`: the wait is not an `acknowledge`.
 *  - `no-wait`: no wait with that ticket is pending, or it ended first. */
export type DetectionOutcome = "completed" | "vetoed" | "refused" | "no-wait";

/** A detection waiting out its countdown. Handed to `onPending` listeners. */
export interface PendingDetection {
  readonly ticket: string;
  readonly detected: HumanDetection;
  /** How long the countdown runs, in ms. */
  readonly countdownMs: number;
  /** Not yet: keep the wait open, and turn detection off for the rest of it. */
  veto(): void;
  /** Settles when the countdown is over, for whatever reason. A control hides
   *  its countdown then. */
  readonly outcome: Promise<DetectionOutcome>;
}

/** Called once per detection that would end a wait on the DevTools path.
 *  Returns true when it is showing the person a countdown. */
export type DetectionListener = (pending: PendingDetection) => boolean;

interface DetectableWait {
  humanKind: string;
  /** End the wait as detected. */
  complete: (d: HumanDetection) => void;
  ended: Promise<void>;
  vetoed: boolean;
}

/** The registration handle a wait holds. `end()` runs when it ends any way. */
export interface DetectableHandle {
  end(): void;
}

export class DetectionDesk {
  private readonly waits = new Map<string, DetectableWait>();
  private readonly listeners = new Set<DetectionListener>();

  /** Register a pending wait. `humanKind` is the prompt's kind, or the
   *  operator prompt kind (`approval`) for the hooks and policies. */
  register(
    ticket: string,
    humanKind: string,
    complete: (d: HumanDetection) => void,
  ): DetectableHandle {
    let markEnded!: () => void;
    const ended = new Promise<void>((r) => (markEnded = r));
    const wait: DetectableWait = { humanKind, complete, ended, vetoed: false };
    this.waits.set(ticket, wait);
    return {
      end: () => {
        if (this.waits.get(ticket) === wait) this.waits.delete(ticket);
        markEnded();
      },
    };
  }

  /** Subscribe to pending detections. Returns the unsubscribe. */
  onPending(listener: DetectionListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** The kind of the pending wait with this ticket, for tests and logs. */
  kindOf(ticket: string): string | undefined {
    return this.waits.get(ticket)?.humanKind;
  }

  /** End the wait with `ticket` as detected. `countdown` is false on the
   *  operator channel, where no in-page control is shown. */
  async complete(
    ticket: string,
    detected: HumanDetection,
    opts: { countdown: boolean },
  ): Promise<DetectionOutcome> {
    const wait = this.waits.get(ticket);
    if (!wait) return "no-wait";
    if (wait.humanKind !== "acknowledge") {
      log.warn("browx-bridge: refused to end a non-acknowledge prompt as detected", {
        humanKind: wait.humanKind,
      });
      return "refused";
    }
    if (wait.vetoed) return "vetoed";
    if (opts.countdown) {
      const outcome = await this.countdown(ticket, wait, detected);
      if (outcome !== null) return outcome;
    }
    if (this.waits.get(ticket) !== wait) return "no-wait";
    wait.complete(detected);
    return "completed";
  }

  /** Run a countdown when a listener shows one. Null means "go ahead". */
  private async countdown(
    ticket: string,
    wait: DetectableWait,
    detected: HumanDetection,
  ): Promise<DetectionOutcome | null> {
    if (this.listeners.size === 0) return null;
    let veto!: () => void;
    const vetoed = new Promise<"vetoed">((r) => (veto = () => r("vetoed")));
    let settle!: (o: DetectionOutcome) => void;
    const outcome = new Promise<DetectionOutcome>((r) => (settle = r));
    const pending: PendingDetection = {
      ticket,
      detected: { ...detected },
      countdownMs: DETECTION_COUNTDOWN_MS,
      veto,
      outcome,
    };
    let shown = false;
    for (const listener of [...this.listeners]) {
      try {
        shown = listener(pending) || shown;
      } catch (e) {
        log.warn("browx-bridge: a detection listener threw", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    if (!shown) {
      settle("completed");
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const elapsed = new Promise<"elapsed">((r) => {
      timer = setTimeout(() => r("elapsed"), DETECTION_COUNTDOWN_MS);
    });
    const ended = wait.ended.then(() => "no-wait" as const);
    const first = await Promise.race([vetoed, elapsed, ended]);
    clearTimeout(timer);
    if (first === "vetoed") {
      wait.vetoed = true;
      settle("vetoed");
      return "vetoed";
    }
    if (first === "no-wait" || this.waits.get(ticket) !== wait) {
      settle("no-wait");
      return "no-wait";
    }
    settle("completed");
    return null;
  }
}
