// Why Playwright's actionability path gave up on a click, read from the call log
// in its timeout error. A disabled control, or another element over the target,
// is the page refusing the click: forcing past either reports a click that did
// nothing, or one that landed on something else.

import type { Locator } from "playwright-core";

const DISABLED_CLICK = "click: the element is disabled, so it was not clicked.";

const CHECK_FAILURE =
  /element is not (enabled|stable|visible)|element is outside of the viewport|<([a-zA-Z][\w-]*)[^\n]*intercepts pointer events/g;

/** Whether Playwright logged `entry` with no interception after it. It logs an
 *  interception after the click it stopped. Only a whole log line counts, because
 *  other lines quote the page's markup. */
function reached(message: string, entry: RegExp): boolean {
  const lines = message.split("\n");
  const at = lines.map((line) => entry.test(line)).lastIndexOf(true);
  return at >= 0 && !lines.slice(at).some((line) => line.includes("intercepts pointer events"));
}

const CLICK_STARTED = /^\s*(?:-\s+)?(?:\d+ × )?performing click action\s*$/;
const CLICK_DONE = /^\s*(?:-\s+)?(?:\d+ × )?click action done\s*$/;

/** The click was sent and nothing blocked it. What timed out came later, such as
 *  a slow navigation it started. */
export function clickLanded(message: string): boolean {
  return reached(message, CLICK_DONE);
}

/** The click was started and Playwright did not see it blocked. */
export function mayHaveClicked(message: string): boolean {
  return reached(message, CLICK_STARTED);
}

/** The message to fail the click with, or null when the last check Playwright
 *  reported is one a forced click may skip. The page's own markup is reduced to
 *  a tag name, because attributes and text are page-controlled. */
export function blockedClickCause(message: string): string | null {
  let last: RegExpMatchArray | undefined;
  for (const m of message.matchAll(CHECK_FAILURE)) last = m;
  if (!last) return null;
  if (last[1] === "enabled") return DISABLED_CLICK;
  if (last[2])
    return (
      `click: another element (<${last[2].toLowerCase()}>) covers the target, so it was not clicked. ` +
      "Close or scroll past what covers it, or pass `force: true` to click at that point anyway."
    );
  return null;
}

/** Read the enabled state before a forced click. Playwright stops at the first
 *  failing check, so an element that never holds still has not had it read. An
 *  error here means unknown, and the recovery goes on. */
export async function refuseDisabled(
  loc: Pick<Locator, "isEnabled">,
  recoveryMs: number,
  cause: unknown,
): Promise<void> {
  // At least 1 ms: Playwright reads 0 as no limit.
  const timeout = Math.max(1, Math.min(500, Math.floor(recoveryMs / 2)));
  const enabled = await loc.isEnabled({ timeout }).catch(() => undefined);
  if (enabled === false) throw new Error(DISABLED_CLICK, { cause });
}
