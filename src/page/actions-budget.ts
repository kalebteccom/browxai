// The time an inner Playwright call may take inside an action window. The
// window races the whole body against the same deadline, so an inner call given
// all of it loses that race, and the caller gets the generic deadline error
// without Playwright's own reason (disabled, covered, not found).

const REPORT_MARGIN_MS = 250;

/** Call at the start of the window body. The returned function gives what is
 *  left of `deadlineMs`, less a margin for the inner call to report its failure. */
export function innerBudget(deadlineMs: number): () => number {
  const end = Date.now() + deadlineMs - Math.min(REPORT_MARGIN_MS, Math.floor(deadlineMs / 10));
  return () => Math.max(1, end - Date.now());
}
