// Close a session's browser with its egress guard on for as long as its page
// can send a request.

import type { SessionEntry } from "./session-entry-types.js";

/** Run a clean-up step whose failure must not stop the ones after it. */
export function bestEffort(step: () => void): void {
  try {
    step();
  } catch {
    // The teardown goes on.
  }
}

/** Close `e`'s browser and take its egress guard off. The page is live until
 *  the close, so the guard stays on it until then. An attached session gives
 *  its tab back to the user's browser, so there the guard comes off just before
 *  the close, and a re-lease never finds a second one on the tab. A browser
 *  browxai launched is guarded until it is gone, and the dispose then only
 *  clears the guard's state. Never throws. */
export async function closeGuarded(
  e: Pick<SessionEntry, "mode" | "session" | "egressGuard" | "unwire">,
): Promise<void> {
  const disposeGuard = async (): Promise<void> => {
    await e.egressGuard?.dispose().catch(() => undefined);
    e.egressGuard = undefined;
  };
  if (e.mode === "attached") {
    bestEffort(() => e.unwire?.());
    await disposeGuard();
  }
  await e.session.close().catch(() => undefined);
  await disposeGuard();
}
