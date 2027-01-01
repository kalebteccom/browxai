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
// that returns false (no control shown), the wait ends at once. The operator
// channel has no countdown: the app's card is the only control there.
//
// A countdown that runs out ends the wait only when the detection still holds
// (`stillHolds`, the watch's own view: no navigation, document request or
// failing probe since it fired). A login that moved on to an MFA step during
// the countdown is `lapsed`: the wait stays open and the watch looks again.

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
 *  - `lapsed`: the countdown ran out but the page no longer looks done; the
 *    wait stays open and detection goes on.
 *  - `refused`: the wait is not an `acknowledge`.
 *  - `no-wait`: no wait with that ticket is pending, or it ended first. */
export type DetectionOutcome = "completed" | "vetoed" | "lapsed" | "refused" | "no-wait";

/** How `complete` runs. `countdown` is false on the operator channel, where no
 *  in-page control is shown. `stillHolds` is asked when a countdown ends. */
export interface CompleteOptions {
  countdown: boolean;
  stillHolds?: () => boolean;
}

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
  onEnd: Set<() => void>;
  ended: boolean;
  vetoed: boolean;
  counting: Promise<DetectionOutcome | null> | null;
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
    const wait: DetectableWait = {
      humanKind,
      complete,
      onEnd: new Set(),
      ended: false,
      vetoed: false,
      counting: null,
    };
    this.waits.set(ticket, wait);
    return {
      end: () => {
        if (wait.ended) return;
        wait.ended = true;
        if (this.waits.get(ticket) === wait) this.waits.delete(ticket);
        const cbs = [...wait.onEnd];
        wait.onEnd.clear();
        for (const cb of cbs) cb();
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

  /** End the wait with `ticket` as detected. */
  async complete(
    ticket: string,
    detected: HumanDetection,
    opts: CompleteOptions,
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
      if (wait.counting) {
        const activeOutcome = await wait.counting;
        if (wait.vetoed) return "vetoed";
        if (activeOutcome !== null) return activeOutcome;
        return "no-wait";
      }
      const active = this.countdown(ticket, wait, detected, opts.stillHolds);
      wait.counting = active;
      let outcome: DetectionOutcome | null;
      try {
        outcome = await active;
      } finally {
        if (wait.counting === active) wait.counting = null;
      }
      if (wait.vetoed) return "vetoed";
      if (outcome !== null) return outcome;
    }
    if (this.waits.get(ticket) !== wait) return "no-wait";
    if (wait.vetoed) return "vetoed";
    wait.complete(detected);
    return "completed";
  }

  /** Run a countdown when a listener shows one. Null means "go ahead". */
  private async countdown(
    ticket: string,
    wait: DetectableWait,
    detected: HumanDetection,
    stillHolds?: () => boolean,
  ): Promise<DetectionOutcome | null> {
    if (this.listeners.size === 0) return null;
    let settled = false;
    let vetoedSync = false;
    let resolveVeto!: () => void;
    const vetoed = new Promise<"vetoed">((r) => (resolveVeto = () => r("vetoed")));
    let resolveOutcome!: (o: DetectionOutcome) => void;
    const outcome = new Promise<DetectionOutcome>((r) => (resolveOutcome = r));
    const settle = (o: DetectionOutcome): void => {
      if (settled) return;
      settled = true;
      resolveOutcome(o);
    };
    const veto = (): void => {
      if (settled) return;
      vetoedSync = true;
      wait.vetoed = true;
      resolveVeto();
    };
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
    if (vetoedSync || wait.vetoed) {
      wait.vetoed = true;
      settle("vetoed");
      return "vetoed";
    }
    if (wait.ended || this.waits.get(ticket) !== wait) {
      settle("no-wait");
      return "no-wait";
    }
    if (!shown) {
      settle("completed");
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onEnded!: () => void;
    const ended = new Promise<"no-wait">((r) => {
      onEnded = () => r("no-wait");
      wait.onEnd.add(onEnded);
    });
    const elapsed = new Promise<"elapsed">((r) => {
      timer = setTimeout(() => r("elapsed"), DETECTION_COUNTDOWN_MS);
    });
    let first: "vetoed" | "elapsed" | "no-wait";
    try {
      first = await Promise.race([vetoed, elapsed, ended]);
    } finally {
      clearTimeout(timer);
      wait.onEnd.delete(onEnded);
    }
    if (first === "vetoed" || wait.vetoed) {
      wait.vetoed = true;
      settle("vetoed");
      return "vetoed";
    }
    if (first === "no-wait" || wait.ended || this.waits.get(ticket) !== wait) {
      settle("no-wait");
      return "no-wait";
    }
    if (stillHolds) {
      let holds = false;
      try {
        holds = stillHolds();
      } catch (e) {
        log.warn("browx-bridge: stillHolds check threw; treating detection as lapsed", {
          error: e instanceof Error ? e.message : String(e),
        });
        holds = false;
      }
      if (!holds) {
        settle("lapsed");
        return "lapsed";
      }
    }
    settle("completed");
    return null;
  }
}
