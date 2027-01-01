// Action primitives. Each wraps a Playwright `Locator` action in the
// action-window machinery from actionresult.ts so callers always get a
// structured `ActionResult` instead of a bare "ok".

import type { Locator, Page } from "playwright-core";
import {
  runInActionWindow,
  type ActionContext,
  type DispatchedAction,
  type ActionResult,
  type ElementProbe,
} from "./actionresult.js";
import { locatorFor, resolveTargetChecked, refOrSelector, targetDescriptor } from "./locator.js";
import { preProbe, probe, captureHit, captureFocusedRef } from "./actions-probe.js";
import {
  materialiseValue,
  maskProbe,
  failedFill,
  failedPress,
  fillChecked,
  pressChecked,
} from "./actions-secrets.js";
import { directClick } from "./actions-direct-dispatch.js";
import { gotoWithinDeadline, navigateWarnings } from "./navigate-commit.js";
import { invariant } from "../util/invariant.js";
import { textCutFor } from "../util/frame-cap.js";
// The eleven verb argument shapes live on the vendor-free leaf
// `actions-types.ts`, above both this Playwright adapter and the Safari one, so
// the ActionSubstrate port can name them without reaching playwright-core
// through this module. Re-exported so existing importers are unchanged.
export type {
  ActionTarget,
  ClickDispatch,
  ClickArgs,
  FillArgs,
  NavigateArgs,
  PressArgs,
  HoverArgs,
  SelectArgs,
  WaitForArgs,
  SetViewportArgs,
  ChooseOptionArgs,
  GoBackArgs,
  GoForwardArgs,
} from "./actions-types.js";
import type {
  ClickArgs,
  FillArgs,
  NavigateArgs,
  PressArgs,
  HoverArgs,
  SelectArgs,
  WaitForArgs,
  SetViewportArgs,
  ChooseOptionArgs,
  GoBackArgs,
  GoForwardArgs,
} from "./actions-types.js";
import {
  blockedClickCause,
  clickLanded,
  mayHaveClicked,
  refuseDisabled,
} from "./actions-click-block.js";
import { innerBudget } from "./actions-budget.js";

// aligned with the anti-wedge default (5s). Inner Playwright ops use
// the per-call `deadlineMs` when provided so a raised `timeoutMs` is honoured
// by the inner op too (not just the outer race in runInActionWindow).
const DEFAULT_TIMEOUT_MS = 5_000;

const ACTIONABILITY_TIMEOUT =
  /Timeout|exceeded|element is not stable|element is not visible|element is outside of the viewport|element is not enabled|intercepts pointer events|did not receive/i;

async function clickCoords(
  ctx: ActionContext,
  coords: { x: number; y: number },
  args: ClickArgs,
  cut: ReturnType<typeof textCutFor>,
): Promise<ElementProbe> {
  const omitText = args.mode === "none";
  const hitBefore = omitText ? null : await captureHit(ctx.page, coords.x, coords.y, cut);
  const focusBefore = await captureFocusedRef(ctx.page);
  await ctx.page.mouse.click(coords.x, coords.y, args.button ? { button: args.button } : undefined);
  const hitAfter = omitText ? null : await captureHit(ctx.page, coords.x, coords.y, cut);
  const focusAfter = await captureFocusedRef(ctx.page);
  return {
    stillAttached: true,
    hit: {
      before: hitBefore,
      after: hitAfter,
      focusChanged: focusBefore !== focusAfter,
    },
  };
}

export async function click(ctx: ActionContext, args: ClickArgs): Promise<ActionResult> {
  const descriptor: DispatchedAction = { type: "click", ...targetDescriptor(args.target) };
  const { resolved, warning } = await resolveTargetChecked(ctx.page, ctx.refs, args.target);
  const opts = warning
    ? { ...args, extraWarnings: [...(args.extraWarnings ?? []), warning] }
    : args;
  const cut = textCutFor(ctx.secrets);
  const omitText = args.mode === "none";
  return runInActionWindow(ctx, descriptor, opts, async () => {
    if (resolved.kind === "coords") return clickCoords(ctx, resolved, args, cut);
    const fullTimeout = args.deadlineMs ?? DEFAULT_TIMEOUT_MS;
    const left = innerBudget(fullTimeout);
    if (args.dispatch === "direct") {
      const cdp = ctx.cdp?.();
      invariant(
        cdp,
        'click({dispatch:"direct"}) reached the CDP dispatch path on a session with no CDP ' +
          "handle; the action substrate refuses this combination before dispatch",
      );
      // No pre-probe on this path: it resolves through the locator engine, the
      // very cost the mode exists to skip, and it would delay the dispatch.
      return directClick(ctx.page, cdp, resolved.loc, {
        target: args.target,
        refs: ctx.refs,
        button: args.button,
        cut,
        omitText,
      });
    }
    const pre = omitText ? undefined : await preProbe(resolved.loc, cut);
    // Click strategy: try the standard actionability path first with a
    // SHORTER budget than the outer action deadline, so the auto-recovery
    // pass with `force: true` has headroom. The recovery surfaces a
    // warning so the caller knows the click-only pre-dispatch path was
    // bypassed. Explicit `force:true` from the caller skips the strategy
    // entirely.
    //
    // RCA (adopter, 2026-06-08): the busy-SPA cost is Playwright's
    // mousedown hit-target interceptor — the one pre-dispatch check
    // `click` does that `hover` does not (~500ms hover vs ~4s click on
    // the same provably-actionable static element). Visibility /
    // stability / receives-events / bbox aren't the culprit. `force: true`
    // skips the interceptor.
    if (args.force) {
      await resolved.loc.click({ timeout: left(), button: args.button, force: true });
      return probe(resolved.loc, args.target, undefined, pre, cut);
    }
    // Reserve ~30% of the deadline for the recovery click; the rest is
    // the actionability budget. Floor at 500ms each so neither path is
    // unreasonably short on tiny custom deadlines.
    const recoveryMs = Math.max(500, Math.floor(fullTimeout * 0.3));
    const actionabilityMs = Math.min(Math.max(500, fullTimeout - recoveryMs), left());
    try {
      await resolved.loc.click({ timeout: actionabilityMs, button: args.button });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!ACTIONABILITY_TIMEOUT.test(msg)) throw e;
      if (clickLanded(msg)) {
        const landed = await probe(resolved.loc, args.target, undefined, pre, cut);
        landed.warnings = [
          `click: the click was sent, but the page did not settle within ${actionabilityMs}ms. It was not sent again.`,
        ];
        return landed;
      }
      // A click that may have landed keeps Playwright's own error: the element can
      // be disabled, covered or gone because of that click.
      const sent = mayHaveClicked(msg);
      const blocked = sent ? null : blockedClickCause(msg);
      if (blocked) throw new Error(blocked, { cause: e });
      // Auto-recovery: the actionability check timed out. Try once with
      // `force: true` — common on busy SPAs (perpetual rAF / WS keepalives /
      // re-renders) where the stability check thrashes forever but the
      // element IS clickable. Surface the recovery via an extra warning so
      // the caller doesn't silently get a force-click they didn't opt into.
      try {
        await refuseDisabled(resolved.loc, Math.min(recoveryMs, left()), e);
        const timeout = Math.min(recoveryMs, left());
        await resolved.loc.click({ timeout, button: args.button, force: true });
      } catch (recoveryError) {
        throw sent ? e : recoveryError;
      }
      const probed = await probe(resolved.loc, args.target, undefined, pre, cut);
      // Stamp the recovery warning on the probe — `runInActionWindow`
      // splices probe.warnings[] onto the result's top-level warnings.
      probed.warnings = [
        `click: actionability path exceeded ${actionabilityMs}ms — recovered via \`force: true\` (bypasses Playwright's mousedown hit-target interceptor, the click-specific pre-dispatch check that loops/retries on busy SPAs). The page-side click event DID fire (trusted). Pass \`force: true\` explicitly on known-clickable targets to skip the auto-recovery and dispatch immediately. RCA reference: \`hover\` on the same element takes ~500ms vs \`click\` ~4s — the cost is entirely the click-only interceptor, not stability/visibility/receives-events.`,
      ];
      return probed;
    }
    return probe(resolved.loc, args.target, undefined, pre, cut);
  });
}

export async function fill(ctx: ActionContext, args: FillArgs): Promise<ActionResult> {
  // Secrets materialisation: a `<NAME>`-shaped `value` is swapped for the
  // registered real string AT dispatch. The descriptor records the alias
  // (`<NAME>`), NEVER the real value — so `ActionResult.action.value`, any
  // recorder appendage, and the post-probe's `valueRequested` echo the
  // alias. Plain strings pass through unchanged.
  const mat = await materialiseValue(
    ctx,
    args.value,
    () => locatorFor(ctx.page, ctx.refs, args.target),
    args.deadlineMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (!mat.ok) return failedFill(args.target, args.value, mat.error);
  const descriptorValue = mat.alias ? `<${mat.alias}>` : args.value;
  const descriptor: DispatchedAction = {
    type: "fill",
    value: descriptorValue,
    ...refOrSelector(args.target),
  };
  try {
    return await runInActionWindow(ctx, descriptor, args, async () => {
      const left = innerBudget(args.deadlineMs ?? DEFAULT_TIMEOUT_MS);
      const loc = locatorFor(ctx.page, ctx.refs, args.target);
      const pre = await preProbe(loc, textCutFor(ctx.secrets));
      // A scoped secret fills through the element its scope was checked on.
      await fillChecked(loc, mat, left());
      // pass the alias as `valueRequested` so `value === valueRequested`
      // comparison still works without the real secret reaching the probe.
      const probed = await probe(loc, args.target, descriptorValue, pre, textCutFor(ctx.secrets));
      // Defence-in-depth: the field's DOM value reflects what we typed, so
      // `probed.value` carries the secret. Mask before returning — the
      // action-window will surface it on the ActionResult otherwise.
      return maskProbe(probed, ctx);
    });
  } finally {
    await mat.bound?.dispose();
  }
}

export async function navigate(ctx: ActionContext, args: NavigateArgs): Promise<ActionResult> {
  const descriptor: DispatchedAction = { type: "navigate", url: args.url };
  return runInActionWindow(ctx, descriptor, args, async () => {
    const outcome = await gotoWithinDeadline(
      ctx.page,
      args.url,
      args.deadlineMs ?? DEFAULT_TIMEOUT_MS,
    );
    // The probe carries the warnings only; navigate has no element of its own.
    const warnings = navigateWarnings(outcome);
    return warnings.length > 0 ? { stillAttached: true, warnings } : undefined;
  });
}

export async function press(ctx: ActionContext, args: PressArgs): Promise<ActionResult> {
  // Secrets materialisation on `key` — mirrors `fill`. The realistic case is
  // a one-shot OTP/passphrase that the agent needs to "press" into a focused
  // field. Playwright's `press` accepts modifier+key strings ("Shift+A") and
  // single chars; the `<NAME>` shape doesn't collide with either, so the
  // alias detection in the registry is unambiguous.
  const target = args.target;
  const mat = await materialiseValue(
    ctx,
    args.key,
    target ? () => locatorFor(ctx.page, ctx.refs, target) : "focused",
    args.deadlineMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (!mat.ok) return failedPress(args.target, args.key, mat.error);
  const descriptorValue = mat.alias ? `<${mat.alias}>` : args.key;
  const descriptor: DispatchedAction = {
    type: "press",
    value: descriptorValue,
    ...(args.target ? refOrSelector(args.target) : {}),
  };
  try {
    return await runInActionWindow(ctx, descriptor, args, async () => {
      const left = innerBudget(args.deadlineMs ?? DEFAULT_TIMEOUT_MS);
      if (!args.target) return pressChecked(ctx.page, undefined, mat, left());
      const loc = locatorFor(ctx.page, ctx.refs, args.target);
      const pre = await preProbe(loc, textCutFor(ctx.secrets));
      await pressChecked(ctx.page, loc, mat, left());
      return maskProbe(await probe(loc, args.target, undefined, pre, textCutFor(ctx.secrets)), ctx);
    });
  } finally {
    await mat.bound?.dispose();
  }
}

export async function hover(ctx: ActionContext, args: HoverArgs): Promise<ActionResult> {
  const descriptor: DispatchedAction = { type: "hover", ...targetDescriptor(args.target) };
  const { resolved, warning } = await resolveTargetChecked(ctx.page, ctx.refs, args.target);
  const opts = warning
    ? { ...args, extraWarnings: [...(args.extraWarnings ?? []), warning] }
    : args;
  return runInActionWindow(ctx, descriptor, opts, async () => {
    const left = innerBudget(args.deadlineMs ?? DEFAULT_TIMEOUT_MS);
    if (resolved.kind === "coords") {
      const hitBefore = await captureHit(ctx.page, resolved.x, resolved.y, textCutFor(ctx.secrets));
      await ctx.page.mouse.move(resolved.x, resolved.y);
      const hitAfter = await captureHit(ctx.page, resolved.x, resolved.y, textCutFor(ctx.secrets));
      return { stillAttached: true, hit: { before: hitBefore, after: hitAfter } };
    }
    const pre = await preProbe(resolved.loc, textCutFor(ctx.secrets));
    await resolved.loc.hover({ timeout: left() });
    return probe(resolved.loc, args.target, undefined, pre, textCutFor(ctx.secrets));
  });
}

export async function select(ctx: ActionContext, args: SelectArgs): Promise<ActionResult> {
  const descriptor: DispatchedAction = {
    type: "select",
    value: args.values.join(", "),
    values: [...args.values],
    ...refOrSelector(args.target),
  };
  return runInActionWindow(ctx, descriptor, args, async () => {
    const left = innerBudget(args.deadlineMs ?? DEFAULT_TIMEOUT_MS);
    const loc = locatorFor(ctx.page, ctx.refs, args.target);
    const pre = await preProbe(loc, textCutFor(ctx.secrets));
    await loc.selectOption(args.values, { timeout: left() });
    return probe(loc, args.target, undefined, pre, textCutFor(ctx.secrets));
  });
}

export async function waitFor(ctx: ActionContext, args: WaitForArgs): Promise<ActionResult> {
  const timeout = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (args.text !== undefined) {
    const descriptor: DispatchedAction = { type: "waitFor", value: `text:${args.text}` };
    const wanted = args.text;
    return runInActionWindow(ctx, descriptor, args, async () => {
      // true substring match (case-insensitive, whitespace-trimmed)
      // — `getByText(string)` is substring by default. The earlier
      // `locator('text="…"')` form lowered to Playwright's quoted/exact-ish
      // engine, contradicting the documented "substring" contract (a short
      // token inside a longer string timed out). Visible-only, over every
      // match, so a hidden earlier copy does not decide it; throws on timeout
      // (caught by the action window → ok:false).
      await ctx.page
        .getByText(wanted)
        .filter({ visible: true })
        .first()
        .waitFor({ state: "visible", timeout });
      return { stillAttached: true };
    });
  }
  if (!args.target) {
    throw new Error("wait_for: pass a `target` (ref/selector/named/coords) or `text`");
  }
  const target = args.target;
  const descriptor: DispatchedAction = { type: "waitFor", ...refOrSelector(target) };
  return runInActionWindow(ctx, descriptor, args, async () => {
    const loc = locatorFor(ctx.page, ctx.refs, target);
    await loc.waitFor({ state: "visible", timeout });
    return probe(loc, target, undefined, undefined, textCutFor(ctx.secrets));
  });
}

/** mid-session viewport resize. `page.setViewportSize` re-lays-out and
 *  often triggers responsive re-render / lazy-load — wrapped in the action
 *  window so `structure` / `network` / `snapshotDelta` show what changed.
 *  Device emulation (isMobile/touch/UA/DPR) is creation-time only; this only
 *  changes the size. */
export async function setViewport(
  ctx: ActionContext,
  args: SetViewportArgs,
): Promise<ActionResult> {
  const descriptor: DispatchedAction = {
    type: "setViewport",
    value: `${args.width}x${args.height}`,
  };
  return runInActionWindow(ctx, descriptor, args, async () => {
    await ctx.page.setViewportSize({ width: args.width, height: args.height });
    return { stillAttached: true };
  });
}

/**
 * `choose_option` primitive. Generic combobox/listbox/menu selection
 * for custom controls that aren't native `<select>` (so the existing `select`
 * tool can't drive them). The pattern: open the target control, wait for a
 * visible listbox/menu/portal, find the option element by exact text, click
 * it, return the probe on the *trigger* so `ownerControl.displayText`
 * shows the committed selection.
 *
 * Waits for a visible `role=option` / `role=menuitem`, then falls back to
 * `getByText` so it works on any reasonable combobox shape. Does **not** simulate keyboard navigation
 * (type-and-press-Enter) — that's a different primitive and prone to picking
 * the wrong option in dense lists.
 */
export async function chooseOption(
  ctx: ActionContext,
  args: ChooseOptionArgs,
): Promise<ActionResult> {
  const descriptor: DispatchedAction = {
    type: "chooseOption",
    value: args.option,
    ...(args.exact === false ? { exact: false } : {}),
    ...targetDescriptor(args.target),
  };
  return runInActionWindow(ctx, descriptor, args, async () => {
    if (args.target.coords) {
      throw new Error(
        "choose_option requires a ref/selector/named target (the combobox/menu trigger), not coords",
      );
    }
    const trigger = locatorFor(ctx.page, ctx.refs, args.target);
    const pre = await preProbe(trigger, textCutFor(ctx.secrets));
    const budget = args.deadlineMs ?? DEFAULT_TIMEOUT_MS;
    const endsAt = Date.now() + budget;
    // Playwright reads a zero timeout as none, so never pass less than 100ms.
    const left = (reserve = 0): number => Math.max(100, endsAt - Date.now() - reserve);

    // Open the control if not already expanded. `aria-expanded` is the strongest
    // signal; absence isn't proof it's closed, so we still click if false-or-missing.
    const isExpanded = await trigger
      .evaluate(
        (el: { getAttribute?: (k: string) => string | null }) =>
          !!el.getAttribute && el.getAttribute("aria-expanded") === "true",
      )
      .catch(() => false);
    if (!isExpanded) {
      await trigger.click({ timeout: left() });
    }

    // The reserve leaves time for the text fallback and the option click.
    const optionWait = left(Math.max(500, Math.floor(budget * 0.3)));
    const optionLoc = await resolveOption(ctx.page, args.option, args.exact ?? true, optionWait);
    await optionLoc.click({ timeout: left() });

    return probe(trigger, args.target, undefined, pre, textCutFor(ctx.secrets));
  });
}

/** Resolve the option element by exact text. A portal listbox renders after the
 *  trigger click, so wait up to `waitMs` for a visible `option` or `menuitem`
 *  before falling back to visible text, which also matches unrelated page copy.
 *  The fallback is returned even if empty so the `click()` times out cleanly. */
async function resolveOption(
  page: Page,
  text: string,
  exact: boolean,
  waitMs: number,
): Promise<Locator> {
  // `getByRole` matches only what the accessibility tree exposes, so no hidden options.
  const option = page.getByRole("option", { name: text, exact });
  const menuitem = page.getByRole("menuitem", { name: text, exact });
  const appeared = await option
    .or(menuitem)
    .first()
    .waitFor({ state: "visible", timeout: waitMs })
    .then(
      () => true,
      () => false,
    );
  if (appeared) return (await option.count()) > 0 ? option.first() : menuitem.first();
  return page.getByText(text, { exact }).filter({ visible: true }).first();
}

export async function goBack(ctx: ActionContext, args: GoBackArgs = {}): Promise<ActionResult> {
  return runInActionWindow(ctx, { type: "goBack" }, args, async () => {
    await ctx.page.goBack({
      waitUntil: "domcontentloaded",
      timeout: args.deadlineMs ?? DEFAULT_TIMEOUT_MS,
    });
  });
}

export async function goForward(
  ctx: ActionContext,
  args: GoForwardArgs = {},
): Promise<ActionResult> {
  return runInActionWindow(ctx, { type: "goForward" }, args, async () => {
    await ctx.page.goForward({
      waitUntil: "domcontentloaded",
      timeout: args.deadlineMs ?? DEFAULT_TIMEOUT_MS,
    });
  });
}

// The post-action element-probe machinery (preProbe / probe / captureHit /
// captureFocusedRef + their in-page scripts) lives in `actions-probe.ts` to keep
// this file under the size budget; re-exported here so callers import unchanged.
export type { PreProbeData } from "./actions-probe.js";
export { preProbe, probe, captureHit, captureFocusedRef } from "./actions-probe.js";

// The secrets / mask plumbing (materialiseValue / maskProbe + the failure
// builders) lives in `actions-secrets.ts` — the second reason-to-change,
// separated from the verb primitives. Re-exported so `fill-form` and any other
// composer import `materialiseValue` / `maskProbe` from this path unchanged.
export { materialiseValue, maskProbe, fillChecked } from "./actions-secrets.js";

// The `scroll` action surface (scroll verb + scroll-behaviour types + the pure
// `scrollMode` dispatch resolver) lives in `actions-scroll.ts` next to its
// post-scroll geometry helpers. Re-exported so `plan` / `action-substrate` and
// the colocated tests import `scroll` / `ScrollArgs` / `scrollMode` from this
// path unchanged.
export { scroll, scrollMode } from "./actions-scroll.js";
export type { ScrollEdge, ScrollArgs, ScrollMode } from "./actions-scroll.js";
