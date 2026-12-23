// Close sessions and collect the HAR warnings their teardown left: a HAR that
// was deleted because it could not be scrubbed, or a recording its budget
// stopped. The teardown runs inside the registry, so the entries are taken
// before they are closed and their warnings read after.

import type { SessionRegistry } from "../session/registry.js";
import { drainHarWarnings } from "../page/har.js";

/** `{ warnings }` when there are any, else nothing, for a result spread. */
function warningsField(warnings: string[]): { warnings?: string[] } {
  return warnings.length > 0 ? { warnings } : {};
}

/** Close one session: the `close_session` result fields. */
export async function closeOneWithHarWarnings(
  registry: SessionRegistry,
  id: string,
): Promise<{ wasOpen: boolean; warnings?: string[] }> {
  const entry = registry.list().find((x) => x.id === id);
  const wasOpen = await registry.close(id);
  return { wasOpen, ...warningsField(entry ? drainHarWarnings(entry.har) : []) };
}

/** Close the sessions `sel` matches: the `close_sessions` result fields. Each
 *  warning is prefixed with its session id. */
export async function closeMatchingWithHarWarnings(
  registry: SessionRegistry,
  sel: Parameters<SessionRegistry["closeMatching"]>[0],
): Promise<{ closed: string[]; count: number; warnings?: string[] }> {
  const before = registry.list();
  const closed = await registry.closeMatching(sel);
  const warnings = before
    .filter((x) => closed.includes(x.id))
    .flatMap((x) => drainHarWarnings(x.har).map((w) => `${x.id}: ${w}`));
  return { closed, count: closed.length, ...warningsField(warnings) };
}
