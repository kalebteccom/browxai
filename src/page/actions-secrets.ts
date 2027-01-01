// Secrets / mask plumbing for the action primitives — dispatch-side
// materialisation of `<NAME>` aliases into registered real strings, post-probe
// masking of any real value that leaked into a probe, and the clean
// ActionResult-shaped failure envelopes a materialisation rejection returns.
// Split out of actions.ts so that file stays focused on the verb primitives;
// behaviour-identical.
//
// This is the second reason-to-change separated from the verbs: the verbs are
// about *dispatching* a Playwright op, this is about keeping registered secrets
// out of every descriptor / probe / result the agent sees. `fill` and `press`
// (and the multi-field `fill-form`) compose these helpers.

import type {
  ActionContext,
  DispatchedAction,
  ActionResult,
  ElementProbe,
  HitPoint,
  SnapshotMode,
} from "./actionresult.js";
import type { ElementHandle, Frame, Locator, Page } from "playwright-core";
import { refOrSelector, type ActionTarget } from "./locator.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";

/** Which frame receives a value. A thunk yields the target locator (the value
 *  lands in the frame that owns its element); `"focused"` is a targetless
 *  keyboard press (the value lands in the focused frame); `undefined` means no
 *  frame is involved and the main frame stands in. */
export type SecretReceiver = (() => Locator) | "focused" | undefined;

/** The receiver a scoped value was checked against, kept so the dispatch
 *  goes to that same receiver. `handle` is the element the check ran on (absent
 *  for a focused-frame press). `recheck` re-reads the receiving frame's URL and
 *  returns an error when the scope no longer allows it. */
export interface BoundReceiver {
  handle?: ElementHandle;
  recheck(): Promise<string | undefined>;
  dispose(): Promise<void>;
}

export type Materialised =
  { ok: true; value: string; alias?: string; bound?: BoundReceiver } | { ok: false; error: string };

/** How deep the focused-frame walk descends before it stops. */
const MAX_FRAME_DEPTH = 16;

/** Dispatch-side secret materialisation. Wraps `SecretRegistry.materialize`
 *  with a no-registry fallback so non-secrets callers don't need to feature-
 *  detect. A scoped alias is checked against the URL of the frame that
 *  receives it, resolved from `receiver`; the result then carries `bound`,
 *  which the caller dispatches through (`fillChecked` / `pressChecked`) and
 *  disposes when done. Exported for composing primitives (e.g. multi-field
 *  fill). */
export async function materialiseValue(
  ctx: ActionContext,
  raw: string,
  receiver?: SecretReceiver,
  timeoutMs = 5_000,
): Promise<Materialised> {
  if (!ctx.secrets) return { ok: true, value: raw };
  const secrets = ctx.secrets;
  if (!secrets.needsScopeCheck(raw) || receiver === undefined) {
    const m = secrets.materialize(raw, ctx.page.url());
    if (!m.ok) return { ok: false, error: m.error! };
    return m.alias ? { ok: true, value: m.value, alias: m.alias } : { ok: true, value: m.value };
  }
  let bound: BoundReceiver | undefined;
  let url: string;
  try {
    bound = await bindReceiver(ctx.page, receiver, timeoutMs, (u) => {
      const m = secrets.materialize(raw, u);
      return m.ok ? undefined : m.error!;
    });
    url = await boundUrl(bound, ctx.page);
  } catch (e) {
    await bound?.dispose();
    return {
      ok: false,
      error:
        `secret "${raw}" is scoped, and the frame that would receive it could not be ` +
        `resolved: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const m = secrets.materialize(raw, url);
  if (!m.ok) {
    await bound.dispose();
    return { ok: false, error: m.error! };
  }
  return { ok: true, value: m.value, ...(m.alias ? { alias: m.alias } : {}), bound };
}

/** The URL `bound` currently reports, for the final materialise call. */
async function boundUrl(bound: BoundReceiver, page: Page): Promise<string> {
  if (bound.handle) return (await ownerFrameOf(bound.handle)).url();
  return (await focusedFrame(page)).url();
}

async function ownerFrameOf(handle: ElementHandle): Promise<Frame> {
  const frame = await handle.ownerFrame();
  if (!frame) throw new Error("the target element has no owner frame");
  return frame;
}

/** Resolve the receiver once and keep it. Everything read here comes from
 *  Playwright's frame tree and its isolated selector engine, never from a value
 *  the page's own scripts could rewrite. */
async function bindReceiver(
  page: Page,
  receiver: (() => Locator) | "focused",
  timeoutMs: number,
  check: (url: string) => string | undefined,
): Promise<BoundReceiver> {
  if (receiver === "focused") {
    return {
      recheck: async () => {
        try {
          return check((await focusedFrame(page)).url());
        } catch (e) {
          return `the focused frame could not be resolved: ${e instanceof Error ? e.message : String(e)}`;
        }
      },
      dispose: () => Promise.resolve(),
    };
  }
  const handle = await receiver().elementHandle({ timeout: timeoutMs });
  return {
    handle,
    recheck: async () => {
      try {
        return check((await ownerFrameOf(handle)).url());
      } catch (e) {
        return `the target element's frame could not be read: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
    dispose: () => handle.dispose().catch(() => undefined),
  };
}

/** Fill a materialised value. A scope-checked value goes through the element
 *  handle the check ran on, after re-reading its frame's URL: a frame that
 *  navigated away since the check is refused and nothing is typed. A handle
 *  whose document was replaced fails inside Playwright rather than typing into
 *  the new document. Any other value fills through the locator as before. */
export async function fillChecked(
  loc: Locator,
  mat: { value: string; bound?: BoundReceiver },
  timeoutMs: number,
): Promise<void> {
  const handle = mat.bound?.handle;
  if (!mat.bound || !handle) return loc.fill(mat.value, { timeout: timeoutMs });
  const refused = await mat.bound.recheck();
  if (refused) throw new Error(refused);
  await handle.fill(mat.value, { timeout: timeoutMs });
}

/** Press a materialised key, the `fillChecked` counterpart. With a target the
 *  scoped key goes through the checked handle; a targetless press re-checks the
 *  focused frame's URL right before the keyboard dispatch. An alias whose value
 *  is longer than one character is not a key name, so it is typed. */
export async function pressChecked(
  page: Page,
  loc: Locator | undefined,
  mat: { value: string; alias?: string; bound?: BoundReceiver },
  timeoutMs: number,
): Promise<void> {
  const text = mat.alias !== undefined && mat.value.length > 1;
  const opts = { timeout: timeoutMs };
  if (mat.bound) {
    const refused = await mat.bound.recheck();
    if (refused) throw new Error(refused);
    const handle = mat.bound.handle;
    if (handle) {
      return text ? typeSecret(() => handle.type(mat.value, opts)) : handle.press(mat.value, opts);
    }
  }
  if (loc) {
    return text
      ? typeSecret(() => loc.pressSequentially(mat.value, opts))
      : loc.press(mat.value, opts);
  }
  if (!text) return page.keyboard.press(mat.value);
  await typeFocused(page, mat);
}

/** Type into whatever has focus. A scoped value goes one character at a time,
 *  re-checking the focused frame before each, since focus can move meanwhile. */
async function typeFocused(
  page: Page,
  mat: { value: string; bound?: BoundReceiver },
): Promise<void> {
  for (const chunk of mat.bound ? Array.from(mat.value) : [mat.value]) {
    const refused = await mat.bound?.recheck();
    if (refused) throw new Error(refused);
    await typeSecret(() => page.keyboard.type(chunk));
  }
}

/** Playwright's error text can quote what it was typing, so a failure is
 *  replaced whole. */
async function typeSecret(type: () => Promise<void>): Promise<void> {
  try {
    await type();
  } catch (e) {
    const why = e instanceof Error && e.name === "TimeoutError" ? "timed out" : "failed";
    throw new Error(`typing the secret ${why}`);
  }
}

/** The frame a targetless key press lands in: descend from the main frame
 *  through each focused `<iframe>` / `<frame>` owner element. Throws when the
 *  focused frame cannot be reached, so an outer frame never stands in for it. */
async function focusedFrame(page: Page): Promise<Frame> {
  let frame = page.mainFrame();
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    const owner = frame.locator("iframe:focus, frame:focus");
    if ((await owner.count()) === 0) return frame;
    const handle = await owner.first().elementHandle({ timeout: 1_000 });
    const child = await handle.contentFrame();
    await handle.dispose().catch(() => undefined);
    if (!child) throw new Error("the focused child frame could not be resolved");
    frame = child;
  }
  if ((await frame.locator("iframe:focus, frame:focus").count()) > 0) {
    throw new Error(`the focused frame is nested more than ${MAX_FRAME_DEPTH} levels deep`);
  }
  return frame;
}

/** Build a clean ActionResult-shaped failure for a secrets-materialisation
 *  rejection (no Playwright op ever runs). Mirrors the action-window error
 *  envelope so the agent sees a consistent shape. */
export function failedFill(target: ActionTarget, value: string, message: string): ActionResult {
  return secretsFailure({ type: "fill", value, ...refOrSelector(target) }, message);
}
export function failedPress(
  target: ActionTarget | undefined,
  key: string,
  message: string,
): ActionResult {
  return secretsFailure(
    { type: "press", value: key, ...(target ? refOrSelector(target) : {}) },
    message,
  );
}
function secretsFailure(action: DispatchedAction, message: string): ActionResult {
  return {
    ok: false,
    action,
    navigation: { changed: false, from: "", to: "", kind: null },
    structure: { appeared: [], removed: [], newTabs: [] },
    console: { errors: [], warnings: 0 },
    pageErrors: [],
    network: { summary: { total: 0, byType: {}, failed: 0 } },
    tokensEstimate: 0,
    warnings: [],
    error: message,
  };
}

/** Mask a single probe string with session secrets first (so `<NAME>` aliases
 *  win), then built-in high-confidence token patterns (Cloudflare `cfut_`/`cfat_`,
 *  etc.). */
function maskProbeText(text: string, ctx: ActionContext): string {
  const afterSession = ctx.secrets ? ctx.secrets.applyMaskInText(text) : text;
  return redactKnownSecrets(afterSession);
}

function maskHitPoint(point: HitPoint, ctx: ActionContext): HitPoint {
  const out: HitPoint = { ...point };
  if (out.text !== undefined) out.text = maskProbeText(out.text, ctx);
  if (out.ancestorText !== undefined) out.ancestorText = maskProbeText(out.ancestorText, ctx);
  return out;
}

function stripHitPointText(point: HitPoint): HitPoint {
  const out: HitPoint = { ...point };
  delete out.text;
  delete out.ancestorText;
  return out;
}

function suppressProbeFields(probed: ElementProbe, dropValue: boolean): ElementProbe {
  const out: ElementProbe = { ...probed };
  delete out.displayText;
  if (dropValue) delete out.value;
  if (out.ownerControl) {
    const oc = { ...out.ownerControl };
    delete oc.displayTextBefore;
    delete oc.displayTextAfter;
    delete oc.label;
    out.ownerControl = oc;
  }
  if (out.container) {
    const c = { ...out.container };
    delete c.rowText;
    delete c.rowKey;
    out.container = c;
  }
  if (out.hit) {
    const hit = { ...out.hit };
    if (hit.before) hit.before = stripHitPointText(hit.before);
    if (hit.after) hit.after = stripHitPointText(hit.after);
    out.hit = hit;
  }
  return out;
}

function maskOwnerControl(
  oc: NonNullable<ElementProbe["ownerControl"]>,
  ctx: ActionContext,
): NonNullable<ElementProbe["ownerControl"]> {
  const out = { ...oc };
  if (out.displayTextBefore) out.displayTextBefore = maskProbeText(out.displayTextBefore, ctx);
  if (out.displayTextAfter) out.displayTextAfter = maskProbeText(out.displayTextAfter, ctx);
  if (out.label) out.label = maskProbeText(out.label, ctx);
  return out;
}

function maskContainer(
  c: NonNullable<ElementProbe["container"]>,
  ctx: ActionContext,
): NonNullable<ElementProbe["container"]> {
  const out = { ...c };
  if (out.rowKey) out.rowKey = maskProbeText(out.rowKey, ctx);
  if (out.rowText) out.rowText = maskProbeText(out.rowText, ctx);
  return out;
}

/** Post-probe masking: replace any registered real value AND any built-in
 *  high-confidence token pattern (Cloudflare `cfut_`/`cfat_`, etc.) across
 *  the probe's `value` / `valueRequested` / `displayText` / `ownerControl` /
 *  `container` / `hit` string fields. Exported for composing primitives (e.g.
 *  multi-field fill). */
export function maskProbe(probed: ElementProbe | void, ctx: ActionContext): ElementProbe | void {
  if (!probed) return probed;
  const out: ElementProbe = { ...probed };
  if (typeof out.value === "string") out.value = maskProbeText(out.value, ctx);
  if (typeof out.valueRequested === "string") {
    out.valueRequested = maskProbeText(out.valueRequested, ctx);
  }
  if (typeof out.displayText === "string") out.displayText = maskProbeText(out.displayText, ctx);
  if (out.ownerControl) out.ownerControl = maskOwnerControl(out.ownerControl, ctx);
  if (out.container) out.container = maskContainer(out.container, ctx);
  if (out.hit) {
    const hit = { ...out.hit };
    if (hit.before) hit.before = maskHitPoint(hit.before, ctx);
    if (hit.after) hit.after = maskHitPoint(hit.after, ctx);
    out.hit = hit;
  }
  return out;
}

/** Final normalization for an `ElementProbe` leaving an action window.
 *  - When a dialog / permission / notification / fs-picker policy fired in
 *    `raise` mode, omit sibling/wrapper text AND `value` from the error result.
 *  - When `mode === "none"`, omit sibling/wrapper text (`displayText`,
 *    `ownerControl.{displayTextBefore,displayTextAfter,label}`,
 *    `container.{rowText,rowKey}`, `hit.*.{text,ancestorText}`).
 *  - Always pass remaining probe text through `maskProbe` (session secrets
 *    first, then built-in token patterns including `cfut_`/`cfat_`). */
export function sanitizeElementProbe(
  probed: ElementProbe | undefined,
  ctx: ActionContext,
  opts: { mode?: SnapshotMode; policyRaised?: boolean } = {},
): ElementProbe | undefined {
  if (!probed) return probed;
  const shaped =
    opts.policyRaised || opts.mode === "none"
      ? suppressProbeFields(probed, !!opts.policyRaised)
      : probed;
  return maskProbe(shaped, ctx) ?? undefined;
}
