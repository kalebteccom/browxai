// Resolve a `ref` (from snapshot()/find()) or a `selector` (raw CSS / Playwright
// locator string) into a Playwright Locator we can act on. Refs are the preferred
// path: they're stable across snapshots and built from role+name(+testId), which
// gives Playwright auto-waiting + strict-match for free.

import type { Frame, Locator, Page } from "playwright-core";
import type { RefLocatorInputs, RefRegistry } from "./refs.js";
import { refFrameOf } from "./ref-frames.js";
import { locatorRole } from "./aria-role.js";
import { withDeadline } from "../util/deadline.js";

// `ActionTarget` (the ref / selector / coords descriptor) is engine-blind
// argument vocabulary and lives on `actions-types.ts` with the rest of it;
// re-exported here because this module is the resolution home and every caller
// imports it by this path. `ResolvedTarget` stays — it carries a `Locator`.
export type { ActionTarget } from "./actions-types.js";
import type { ActionTarget } from "./actions-types.js";

export type ResolvedTarget =
  { kind: "locator"; loc: Locator } | { kind: "coords"; x: number; y: number };

/** Project an `ActionTarget` onto the advisory `{ ref?, selector? }` metadata a
 *  `DispatchedAction` records. Coords targets carry no ref/selector. Shared by
 *  every action primitive's descriptor build (and the secrets failure
 *  builders), so it lives here on the target leaf rather than in any one
 *  primitive module — keeps the verb files cycle-free. */
export function refOrSelector(t: ActionTarget): { ref?: string; selector?: string } {
  if (t.ref) return { ref: t.ref };
  if (t.selector) return { selector: t.selector };
  return {};
}

/** Same projection as `refOrSelector`, named for the descriptor sites that want
 *  to spell out the intent (the recording layer treats these fields as advisory
 *  metadata; coords targets simply omit them). */
export function targetDescriptor(t: ActionTarget): { ref?: string; selector?: string } {
  return refOrSelector(t);
}

export function resolveTarget(page: Page, refs: RefRegistry, target: ActionTarget): ResolvedTarget {
  if (target.coords) {
    return { kind: "coords", x: target.coords.x, y: target.coords.y };
  }
  return { kind: "locator", loc: locatorFor(page, refs, target) };
}

/**
 * Ambiguity-aware target resolution for the *acting* path. A ref built from a
 * signal that is shared across repeated / hover-revealed items (e.g. a
 * `data-testid` reused on every row's edit button) resolves via `.first()` to
 * whatever instance is first in the DOM — which can be a *different* visible
 * element than the one the agent found, so the action silently lands at the
 * wrong visual location. When the primary locator matches more than one node
 * and the ref carries the concrete structural path it was discovered as,
 * re-resolve to that concrete element and surface a warning. Verify-before-
 * dispatch: a loud "I re-resolved" beats a silent wrong-place click.
 */
export async function resolveTargetChecked(
  page: Page,
  refs: RefRegistry,
  target: ActionTarget,
): Promise<{ resolved: ResolvedTarget; warning?: string }> {
  if (target.coords || !target.ref) {
    return { resolved: resolveTarget(page, refs, target) };
  }
  const primary = locatorFor(page, refs, target);
  const inputs = refs.locatorOf(target.ref);
  if (inputs?.cut) await refuseSharedHead(primary, target.ref);
  if (!inputs?.cssPath) return { resolved: { kind: "locator", loc: primary } };
  let count: number;
  try {
    count = await countWithin(primary);
  } catch {
    count = 1; // can't tell → don't second-guess the primary path
  }
  if (count <= 1) return { resolved: { kind: "locator", loc: primary } };
  const concrete = page.locator(inputs.cssPath).first();
  let concreteCount: number;
  try {
    concreteCount = await countWithin(concrete);
  } catch {
    concreteCount = 0;
  }
  if (concreteCount >= 1) {
    return {
      resolved: { kind: "locator", loc: concrete },
      warning:
        `ref "${target.ref}": the primary locator matched ${count} nodes ` +
        `(ambiguous — likely a shared test-id across repeated/overlay items). ` +
        `Re-resolved to the concrete element captured when the ref was found, ` +
        `to avoid acting at the wrong visual location.`,
    };
  }
  return {
    resolved: { kind: "locator", loc: primary },
    warning:
      `ref "${target.ref}": the primary locator is ambiguous (${count} matches) ` +
      `and the concrete path captured at discovery no longer resolves; acting ` +
      `on .first() — verify the result, the element may have moved or re-rendered.`,
  };
}

/** Longest wait for a match count. It runs before the action window opens, and a
 *  page stuck in a loop never answers. */
const COUNT_MS = 2_000;

function countWithin(loc: Locator): Promise<number> {
  return withDeadline(loc.count(), COUNT_MS, "match-count");
}

/** Refuse a ref whose record a size cap cut when what is left of it fits more
 *  than one element: the first of them may not be the one the agent saw. */
async function refuseSharedHead(loc: Locator, ref: string): Promise<void> {
  const matches = await countWithin(loc).catch(() => 1);
  if (matches <= 1) return;
  throw new Error(
    `ref "${ref}" is ambiguous: its accessible name or test id is too long to keep whole, and ` +
      `${matches} elements match the part that was kept. Nothing was done. Pass a \`selector\` ` +
      `or \`coords\` for the element you mean.`,
  );
}

/**
 * Derive a plain CSS selector for a target: the caller's own `selector`, else
 * the strongest test-attribute selector the ref carries, else the structural
 * path captured when the ref was discovered. Null when the element is only
 * reachable through the locator engine (a role/name-only ref) or is a coords
 * target.
 *
 * Shared by the paths that must query the DOM without Playwright's locator
 * engine — Safari's WebDriver client, and the direct-dispatch click, whose
 * whole point is that resolution through the engine is the cost.
 */
export function cssSelectorForTarget(refs: RefRegistry, target: ActionTarget): string | null {
  if (target.selector) return target.selector;
  if (!target.ref) return null;
  const inputs = refs.locatorOf(target.ref);
  if (!inputs) return null;
  if (inputs.testId && inputs.testIdAttr)
    return `[${inputs.testIdAttr}="${inputs.testId.replace(/(["\\])/g, "\\$1")}"]`;
  return inputs.cssPath ?? null;
}

/** `Page | Frame`: both expose the locator-builder surface this resolves through,
 *  and the element substrate resolves a frame-scoped query against the `Frame`
 *  directly rather than re-deriving it from a ref binding. Every pre-existing
 *  caller passes a `Page`, which satisfies the union unchanged. */
export function locatorFor(page: Page | Frame, refs: RefRegistry, target: ActionTarget): Locator {
  if (target.coords) {
    throw new Error(
      "locatorFor: coords target has no Locator — use resolveTarget() and switch on kind",
    );
  }
  if (target.ref) {
    const inputs = refs.locatorOf(target.ref);
    if (!inputs) {
      throw new Error(
        `unknown ref "${target.ref}". Refs reset when the page changes: call snapshot() or find() for fresh ones, or pass a selector.`,
      );
    }
    // Frame-aware resolution: refs minted inside a child frame
    // carry a bound Frame handle; route through it so `frame.locator(...)`
    // crosses the OOPIF / same-origin iframe boundary transparently. Main-
    // frame refs (no binding) resolve against the page — byte-identical to
    // pre-v0.5.0 behaviour.
    const frame = refFrameOf(refs, target.ref);
    return locatorFromInputs(frame ?? page, inputs);
  }
  if (target.selector) {
    if (target.contextRef) {
      const ctxInputs = refs.locatorOf(target.contextRef);
      if (!ctxInputs) {
        throw new Error(
          `unknown contextRef "${target.contextRef}". Refs reset when the page changes: call snapshot() or find() for fresh ones.`,
        );
      }
      const ctxFrame = refFrameOf(refs, target.contextRef);
      const ctxLoc = locatorFromInputs(ctxFrame ?? page, ctxInputs);
      return parseSelectorHint(ctxLoc, target.selector);
    }
    return parseSelectorHint(page, target.selector);
  }
  throw new Error(
    "locatorFor: requires { ref } or { selector } (with optional { contextRef } for scoped selectors) or { coords }",
  );
}

/** Page or Frame both expose the locator-builder surface we need
 *  (`locator`, `getByRole`); accept either so frame-scoped refs route through
 *  their bound Frame transparently. */
type LocatorRoot = Pick<Page, "locator" | "getByRole">;

function locatorFromInputs(root: LocatorRoot, inputs: RefLocatorInputs): Locator {
  // Tier 1: testId — strongest signal, works for any provenance. CSS attribute
  // form rather than Playwright's `getByTestId` so non-standard test attributes
  // (`data-type`, `data-cy`, etc.) work without per-context plumbing.
  if (inputs.testId) {
    const attr = inputs.testIdAttr ?? "data-testid";
    return root.locator(`[${attr}=${JSON.stringify(inputs.testId)}]`).first();
  }
  // Provenance-aware routing: refs discovered exclusively via the DOM walk
  // typically carry bare-tag roles (`td`, `div`, `generic`) whose role-locators
  // are ambiguous or don't actually resolve. Prefer the structural CSS path
  // captured at walk time.
  if (inputs.source === "dom" && inputs.cssPath) {
    return root.locator(inputs.cssPath).first();
  }
  const role = locatorRole(inputs.role) as Parameters<Page["getByRole"]>[0];
  // A cap cut this record, so role and name can fit other elements too. No
  // `.first()`: Playwright then refuses an action or a read that matches several.
  if (inputs.cut) {
    return inputs.name ? root.getByRole(role, { name: inputs.name }) : root.getByRole(role);
  }
  // Tier 2: role + name — strong when the a11y pass saw it.
  if (inputs.name) {
    return root.getByRole(role, { name: inputs.name }).first();
  }
  // Fallback: structural path (covers `source: "both"` refs where the a11y
  // pass produced no name, plus the rare migration case of legacy refs that
  // never got a name).
  if (inputs.cssPath) {
    return root.locator(inputs.cssPath).first();
  }
  // Last resort: role only. Often ambiguous; the agent saw stability=low.
  return root.getByRole(role).first();
}

/**
 * Parse a small subset of selector strings that find() emits as `selectorHint`
 * (so consumers can pass them straight back as `selector:`). Falls through to
 * a raw Playwright locator string for anything else.
 *
 * Accepts either a Page or a Locator as the resolution root — when the caller
 * supplies a `contextRef`, the scope is a Locator and selectors resolve inside
 * its subtree (Playwright's nested-locator semantics).
 *
 * Supported shapes:
 *   - `[<attr>="..."]`                   → locator(attr-CSS)
 *   - `role=<role>[name="..."]`          → getByRole({ name })
 *   - `role=<role>`                      → getByRole
 *   - anything else                      → locator(<raw>)
 */
interface SelectorRoot {
  locator: (selector: string) => Locator;
  getByRole: Page["getByRole"];
}
function parseSelectorHint(root: SelectorRoot, sel: string): Locator {
  const s = sel.trim();
  const attrMatch = s.match(/^\[([a-zA-Z][a-zA-Z0-9-]*)=("([^"]*)"|'([^']*)')\]$/);
  if (attrMatch) {
    return root.locator(s).first();
  }
  const roleWithNameMatch = s.match(
    /^role=([a-zA-Z][a-zA-Z0-9-]*)\[name=("((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\]$/,
  );
  if (roleWithNameMatch) {
    const role = locatorRole(roleWithNameMatch[1]!);
    const raw = roleWithNameMatch[3] ?? roleWithNameMatch[4] ?? "";
    const name = raw.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    return root.getByRole(role as Parameters<Page["getByRole"]>[0], { name }).first();
  }
  const roleOnlyMatch = s.match(/^role=([a-zA-Z][a-zA-Z0-9-]*)$/);
  if (roleOnlyMatch) {
    const role = locatorRole(roleOnlyMatch[1]!);
    return root.getByRole(role as Parameters<Page["getByRole"]>[0]).first();
  }
  return root.locator(s).first();
}
