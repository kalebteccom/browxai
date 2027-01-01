// A caller-supplied pattern run over text the page chose. A pattern like `(a+)+$` takes
// exponential time on the wrong text, on the thread every session shares, and no
// deadline can interrupt a running match. V8 can: a `vm` script with a timeout is
// stopped inside the regular expression engine too.

import { createContext, Script } from "node:vm";

/** Longest one match may hold the thread. */
export const REGEX_BUDGET_MS = 250;

export class RegexTimeoutError extends Error {
  constructor() {
    super(
      `the pattern took longer than ${REGEX_BUDGET_MS} ms on one text, so it was stopped. ` +
        "Use a pattern with no nested repetition.",
    );
    this.name = "RegexTimeoutError";
  }
}

const slot = createContext(Object.create(null) as { re?: RegExp; text?: string });
const match = new Script("re.test(text)");

/** `re.test(text)`, stopped after `REGEX_BUDGET_MS` with a `RegexTimeoutError`.
 *  Does not mutate the caller's `re.lastIndex` when `/g` or `/y` flags are set. */
export function testBounded(re: RegExp, text: string): boolean {
  const safeRe =
    re.global || re.sticky
      ? Object.assign(new RegExp(re.source, re.flags), { lastIndex: re.lastIndex })
      : re;
  slot.re = safeRe;
  slot.text = text;
  try {
    return match.runInContext(slot, { timeout: REGEX_BUDGET_MS }) === true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      throw new RegexTimeoutError();
    }
    throw err;
  } finally {
    // The text can be megabytes, and the slot outlives the call.
    slot.re = undefined;
    slot.text = undefined;
  }
}
