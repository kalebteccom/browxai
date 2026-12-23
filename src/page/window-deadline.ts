// One deadline over a whole action window.
//
// The body of an action has its own anti-wedge deadline. The reads around it
// (the accessibility tree before and after, the network tap, a new tab's title)
// need an answer from the page too, and neither `CDPSession.send` nor
// `page.title()` times out. A page that starts a busy loop after the click would
// otherwise hold the tool call open for ever. Each read here gets a cap of
// its own, and none runs past the window's end.

import { DeadlineError, withDeadline } from "../util/deadline.js";

/** Longest wait for one accessibility-tree read. A page with tens of thousands of
 *  nodes takes seconds to answer and is healthy, so this is far above that. A
 *  call that raised its own `timeoutMs` knows its page is slow, and gets as long
 *  as that for each read, up to the maximum. */
export const TREE_READ_MIN_MS = 15_000;
export const TREE_READ_MAX_MS = 30_000;
/** Longest wait for the network tap to open. */
export const TAP_OPEN_MS = 2_000;
/** Longest wait for the network tap to close, response probes included. */
export const TAP_CLOSE_MS = 3_000;
/** Longest wait for one new tab's title. */
export const TITLE_READ_MS = 1_000;
/** Longest wait for the challenge probe, which has a 1 s cap of its own. */
export const CHALLENGE_READ_MS = 1_500;
/** Longest wait for the network to go idle after the settle delay. */
export const NETWORK_IDLE_MS = 1_500;

/** What a window gets for its other reads: the tap, the titles, the probe. */
const WINDOW_OTHER_READS_MS = 7_500;

/** The limit on each tree read of a window whose body has `bodyMs`. */
export function treeReadMs(bodyMs: number): number {
  return Math.min(TREE_READ_MAX_MS, Math.max(TREE_READ_MIN_MS, bodyMs));
}

/** The length of a whole window: the body, the settle wait, a tree read on each
 *  side, and the other reads. */
export function windowMs(bodyMs: number, settleMs: number): number {
  return bodyMs + settleMs + NETWORK_IDLE_MS + 2 * treeReadMs(bodyMs) + WINDOW_OTHER_READS_MS;
}

/** One bounded read: its value, or `timedOut`. */
export type BoundedRead<T> = { timedOut: false; value: T } | { timedOut: true };

export class WindowDeadline {
  private readonly endsAt: number;
  /** The limit on each accessibility-tree read. */
  readonly treeMs: number;

  constructor(bodyMs: number, settleMs: number) {
    this.treeMs = treeReadMs(bodyMs);
    this.endsAt = Date.now() + windowMs(bodyMs, settleMs);
  }

  /** Wait for `p` for at most `capMs`, or what is left of the window when that
   *  is less. A rejection other than the deadline passes through. A read that
   *  times out keeps running in the background, and its result is dropped. */
  async read<T>(p: Promise<T>, capMs: number, label: string): Promise<BoundedRead<T>> {
    // At least 1 ms, so a read that is already settled still counts.
    const ms = Math.max(1, Math.min(capMs, this.endsAt - Date.now()));
    try {
      return { timedOut: false, value: await withDeadline(p, ms, label) };
    } catch (e) {
      if (e instanceof DeadlineError) return { timedOut: true };
      throw e;
    }
  }
}
