// Whether a failed action is known to have stopped before it reached the page.
// Only such a failure may be sent again by `onError: retry`. The evidence is
// Playwright's call log, carried in the error message, and the click refusals
// browxai words itself. Anything else counts as possibly dispatched.

/** A timeout of one element action. `page.*` and keyboard calls never match. */
export const ELEMENT_ACTION_TIMEOUT =
  /^locator\.(?:click|fill|hover|press|selectOption): Timeout \d+ms exceeded/;
/** Call log lines Playwright writes once it starts the input itself. */
export const DISPATCH_MARKER = /performing [\w ]*action|action done/;
export const RESOLVED_MARKER = /locator resolved to/;
/** The rest of that line is the element's own markup, which proves nothing. */
export const RESOLVED_MARKUP = /locator resolved to .*/g;
/** The selector text on the waiting line is also user/page controlled. */
export const WAITING_LINE = /waiting for .*/g;
export const NOT_READY_MARKER =
  /element is not (?:enabled|editable|visible|stable)|element is outside of the viewport|intercepts pointer events|did not find some options/;
/** The messages `click` fails with when it did not click. */
const CLICK_REFUSALS =
  /^click: (?:the element is disabled|another element \(<[\w-]+>\) covers the target), so it was not clicked\./;

export function failedBeforeDispatch(message: string): boolean {
  if (CLICK_REFUSALS.test(message)) return true;
  if (!ELEMENT_ACTION_TIMEOUT.test(message) || DISPATCH_MARKER.test(message)) return false;
  // Never found, or found and never ready.
  const log = message.replace(RESOLVED_MARKUP, "").replace(WAITING_LINE, "");
  return !RESOLVED_MARKER.test(message) || NOT_READY_MARKER.test(log);
}
