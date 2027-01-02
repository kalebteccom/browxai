// Property-name lookup inside one element, for an `extract` scope that is a
// Locator with no accessibility subtree behind it: an item of a CSS
// `collection`, or the `scope` selector. The snapshot does not say which of its
// nodes sit under a CSS match, so the lookup asks the browser, scoped to the
// element. It never widens to the page: a name that matches nothing inside the
// element is a miss.

import type { Frame, Locator, Page } from "playwright-core";
import type { RefRegistry } from "./refs.js";
import { refFrameOf } from "./ref-frames.js";
import { locatorRole } from "./aria-role.js";

/** The one DOM method the attribute read needs; this module compiles without the DOM lib. */
interface HasAttributes {
  getAttribute(name: string): string | null;
}

/** The best match for `query` in `scope`, or undefined. In order: a test
 *  attribute equal to it (the element's own included), one that contains it, an
 *  `aria-label` that contains it, text that contains it, and an element with
 *  that role. Case is ignored. `byText: false` leaves the text step out, for a
 *  read of an attribute, which the element around a piece of text rarely has. */
export async function findInElement(
  scope: Locator,
  query: string,
  testAttributes: readonly string[],
  byText: boolean,
): Promise<Locator | undefined> {
  if (await ownTestIdIs(scope, query, testAttributes)) return scope;
  const value = JSON.stringify(query);
  const byAttribute = (op: "=" | "*="): string =>
    testAttributes.map((attr) => `[${attr}${op}${value} i]`).join(", ");
  const tiers = [
    ...(testAttributes.length > 0
      ? [scope.locator(byAttribute("=")), scope.locator(byAttribute("*="))]
      : []),
    scope.locator(`[aria-label*=${value} i]`),
    ...(byText ? [scope.getByText(query)] : []),
    ...(/^[a-z]+$/i.test(query)
      ? [scope.getByRole(query.toLowerCase() as Parameters<Page["getByRole"]>[0])]
      : []),
  ];
  // Counted together, so a miss costs one round trip and not one per tier.
  const counts = await Promise.all(tiers.map((tier) => tier.count().catch(() => 0)));
  const hit = counts.findIndex((count) => count > 0);
  return hit < 0 ? undefined : tiers[hit]!.first();
}

/** The one element on the page a snapshot ref stands for, or undefined when its
 *  record fits none or several. Rows of a list often share a role, a name and a
 *  test id, and taking the first match would read every row from the first one. */
export async function uniqueElementForRef(
  page: Page,
  refs: RefRegistry,
  ref: string,
): Promise<Locator | undefined> {
  const inputs = refs.locatorOf(ref);
  if (!inputs) return undefined;
  const root: Page | Frame = refFrameOf(refs, ref) ?? page;
  const role = locatorRole(inputs.role) as Parameters<Page["getByRole"]>[0];
  const candidates = [
    ...(inputs.cssPath ? [root.locator(inputs.cssPath)] : []),
    ...(inputs.testId
      ? [root.locator(`[${inputs.testIdAttr ?? "data-testid"}=${JSON.stringify(inputs.testId)}]`)]
      : []),
    // A cut name is not the element's name, so it cannot identify it.
    ...(inputs.cut
      ? []
      : [
          inputs.name
            ? root.getByRole(role, { name: inputs.name, exact: true })
            : root.getByRole(role),
        ]),
  ];
  const counts = await Promise.all(candidates.map((c) => c.count().catch(() => 0)));
  return candidates[counts.indexOf(1)];
}

async function ownTestIdIs(
  scope: Locator,
  query: string,
  testAttributes: readonly string[],
): Promise<boolean> {
  // `evaluateAll` does not wait for the element, so a row that has gone is a miss at once.
  const own = await scope
    .evaluateAll(
      (els, attrs) =>
        els.flatMap((el) => attrs.map((a) => (el as unknown as HasAttributes).getAttribute(a))),
      [...testAttributes],
    )
    .catch(() => []);
  return own.some((v) => v?.toLowerCase() === query.toLowerCase());
}
