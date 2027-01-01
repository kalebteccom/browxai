// ActionResult builder. Wraps a single action with the action-window machinery
// (network tap, console slice, navigation detection, structure diff, post-snapshot)
// and emits the structured result.
//
//  simplification: `snapshotDelta.mode = "scoped_snapshot"` (default) currently
// returns the *full* a11y tree with a warning noting that scope-down is pending.
// The always-on cheap signals (navigation / structure / console / pageErrors / element)
// are real. `tree_diff` is a follow-on.

import { estimateTokens } from "../util/tokens.js";
import { withDeadline, DeadlineError, DEFAULT_ACTION_TIMEOUT_MS } from "../util/deadline.js";
import { invariant } from "../util/invariant.js";
import { classifyFailure } from "../util/failure.js";
import { type DialogRecord, UNHANDLED_DIALOG_HINT } from "../session/dialog.js";
import { type PermissionRecord, UNHANDLED_PERMISSION_HINT } from "../session/permission.js";
import { type NotificationRecord, UNHANDLED_NOTIFICATION_HINT } from "../session/notification.js";
import { type FsPickerRecord, UNHANDLED_FS_PICKER_HINT } from "../session/fs-picker.js";
import { challengeDeadlineFailure, type ChallengeBlock } from "./challenge.js";
import {
  type ActionOutcome,
  applyPolicyRaise,
  assembleOptionalBlocks,
  buildDialogsBlock,
  buildDownloadsBlock,
  buildFsPickerRequestsBlock,
  buildNetworkBlock,
  buildNotificationsBlock,
  buildPermissionRequestsBlock,
  maybeRecord,
} from "./actionresult-blocks.js";

// The snapshot/navigation/console shape helpers + their types live in
// `actionresult-shape.ts`; `SnapshotMode` + `Region` are re-exported here so the
// public surface (callers importing `SnapshotMode` from `./actionresult.js`) is
// unchanged.
export type { SnapshotMode } from "./actionresult-shape.js";
import type { SnapshotMode, Region, RegionDiff } from "./actionresult-shape.js";
import {
  buildSnapshotDelta,
  describeNavigation,
  diffRegions,
  summariseConsoleErrors,
  capPageErrors,
} from "./actionresult-shape.js";
import type { WindowNetwork } from "./network-window.js";
import { capRegions } from "./actionresult-caps.js";
import { ringUrl } from "./network-types.js";
import { sanitizeElementProbe } from "./actions-secrets.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";
import { CHALLENGE_READ_MS, WindowDeadline } from "./window-deadline.js";
import {
  closeTap,
  openActionWindow,
  readNewTabs,
  readTree,
  settleAfterDispatch,
  stateUnavailable,
  type PageState,
} from "./actionresult-window.js";

/** Playwright's own timeout shape — the inner-op half of a deadline expiry. */
const TIMEOUT_MESSAGE = /timeout( \d+ms)? exceeded|timeouterror/i;

// The ActionResult type surface lives in `actionresult-types.ts`; re-exported
// here so callers import the types from `./actionresult.js` unchanged.
export type {
  DispatchedAction,
  ElementProbe,
  HitPoint,
  ActionResult,
  ActionWindowOptions,
} from "./actionresult-types.js";
export type { ActionContext } from "./action-context.js";
import type {
  ActionResult,
  ActionWindowOptions,
  DispatchedAction,
  ElementProbe,
} from "./actionresult-types.js";
import type { ActionContext } from "./action-context.js";

/**
 * Run an action inside the action-window machinery.
 *
 *   await runInActionWindow(ctx, descriptor, opts, async () => locator.click());
 *
 * The caller's body dispatches the action; this function records pre-state,
 * waits for settle, records post-state, and builds the ActionResult.
 */
/** The window's seed warnings: the resolved deadline warning plus any caller
 *  extras, in order. Returned as a fresh array the dispatch/policy phases append
 *  to in place (same mutation flow as before the extraction). */
function initialWarnings(opts: ActionWindowOptions): string[] {
  const warnings: string[] = [];
  if (opts.deadlineWarning) warnings.push(opts.deadlineWarning);
  if (opts.extraWarnings) warnings.push(...opts.extraWarnings);
  return warnings;
}

export async function runInActionWindow(
  ctx: ActionContext,
  descriptor: DispatchedAction,
  opts: ActionWindowOptions,
  body: () => Promise<ElementProbe | void>,
): Promise<ActionResult> {
  // mode / maxResultTokens / networkRequestCap defaults are resolved inside
  // shapeActionResult (the only consumer); the orchestrator needs only the
  // dispatch-phase knobs.
  const deadlineMs = opts.deadlineMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  const settleMs = opts.settleMs ?? 400;
  const warnings = initialWarnings(opts);

  // The body has `deadlineMs`; every page read around it is bounded by this.
  const window = new WindowDeadline(deadlineMs, settleMs);

  // --- pre-state ---
  const pre = await openActionWindow(ctx, window, warnings);
  const { urlBefore, tabsBefore, tBefore } = pre;

  // --- dispatch ---
  const dispatch = await dispatchActionBody(body, deadlineMs, descriptor.type, warnings);
  let { ok, error, failure } = dispatch;
  const elementProbe = dispatch.elementProbe;

  // --- settle ---
  await settleAfterDispatch(ctx, settleMs);

  // --- post-state ---
  const frameNavigatedMain = pre.detach();
  const urlAfter = ctx.page.url();
  const post = await readTree(ctx, window);
  if (post.timedOut) warnings.push(stateUnavailable("after", window.treeMs));
  const network = await closeTap(pre.net, window, warnings);

  // anti-bot gate detection — reported, never solved. A deadline that expired
  // behind a detected gate is re-explained: the generic anti-wedge message would
  // send the caller into a retry loop that cannot clear a challenge.
  const probed = await window.read(pre.challenge.detect(), CHALLENGE_READ_MS, "challenge");
  const challenge = probed.timedOut ? undefined : probed.value;
  if (challenge && dispatch.timedOut) ({ error, failure } = challengeDeadlineFailure(challenge));

  // policy capture — dialogs / permission requests / notifications / fs-picker
  // calls that fired in the window; a `raise` flips ok→false (see capturePolicy).
  const policy = capturePolicy(ctx, tBefore, { ok, error, failure });
  ({ ok, error, failure } = policy.outcome);

  // --- shape ---
  const shaped = await shapeActionResult({
    ctx,
    descriptor,
    opts,
    window,
    warnings,
    tBefore,
    urlBefore,
    urlAfter,
    frameNavigatedMain,
    pre: pre.state,
    post,
    tabsBefore,
    network,
    policy,
    challenge,
  });
  // append to recording when the action succeeded, recording is active, and the
  // action is replayable as a flow-file step (see maybeRecord for the coord-mode
  // escape-hatch handling).
  maybeRecord(
    ctx.recorder,
    ok,
    { descriptor, urlAfter, recordingHint: opts.recordingHint },
    warnings,
  );

  return finalizeActionResult({ ctx, descriptor, opts, shaped, policy, elementProbe, warnings });
}

function finalizeWarnings(warnings: string[], ctx: ActionContext, policyRaised: boolean): string[] {
  const secrets = ctx.secrets;
  const out: string[] = [];
  for (const w of warnings) {
    if (policyRaised && w.includes("elementFromPoint")) continue;
    const afterSession = secrets ? secrets.applyMaskInText(w) : w;
    out.push(redactKnownSecrets(afterSession));
  }
  return out;
}

function finalizeActionResult(a: {
  ctx: ActionContext;
  descriptor: DispatchedAction;
  opts: ActionWindowOptions;
  shaped: ShapedResult;
  policy: ReturnType<typeof capturePolicy>;
  elementProbe: ElementProbe | undefined;
  warnings: string[];
}): ActionResult {
  const { ok, error, failure } = a.policy.outcome;
  const element = sanitizeElementProbe(a.elementProbe, a.ctx, {
    mode: a.opts.mode,
    policyRaised: a.policy.raised,
  });
  const warnings = finalizeWarnings(a.warnings, a.ctx, a.policy.raised);
  return {
    ok,
    action: a.descriptor,
    navigation: a.shaped.navigation,
    structure: a.shaped.structure,
    console: a.shaped.consoleSlice,
    pageErrors: a.shaped.pageErrors,
    element,
    snapshotDelta: a.shaped.snapshotDelta,
    network: a.shaped.networkBlock,
    ...a.shaped.blocks,
    tokensEstimate: a.shaped.tokensEstimate,
    warnings,
    error,
    ...(failure ? { failure } : {}),
  };
}

interface ShapeInput {
  ctx: ActionContext;
  descriptor: DispatchedAction;
  opts: ActionWindowOptions;
  window: WindowDeadline;
  warnings: string[];
  tBefore: number;
  urlBefore: string;
  urlAfter: string;
  frameNavigatedMain: boolean;
  pre: PageState;
  post: PageState;
  tabsBefore: Set<object>;
  network: WindowNetwork;
  policy: ReturnType<typeof capturePolicy>;
  challenge: ChallengeBlock | undefined;
}

interface ShapedResult {
  navigation: ReturnType<typeof describeNavigation>;
  structure: ReturnType<typeof diffRegions>;
  consoleSlice: ReturnType<typeof buildConsoleSlice>;
  pageErrors: string[];
  snapshotDelta: ReturnType<typeof computeSnapshotDelta>;
  networkBlock: ReturnType<typeof buildNetworkBlock>;
  blocks: ReturnType<typeof assembleOptionalBlocks>;
  tokensEstimate: number;
}

/** The regions that appeared and went between the two tree reads. A read that
 *  timed out says nothing about the page, so a diff against it would report
 *  every region of the other side as appeared or removed. */
function compareStates(p: ShapeInput): RegionDiff {
  const diff =
    p.pre.timedOut || p.post.timedOut
      ? diffRegions(new Map(), new Map())
      : diffRegions(p.pre.regions, p.post.regions);
  return capRegions(diff, p.ctx.secrets, p.warnings);
}

/** Assemble the post-state result blocks (navigation, structure, console,
 *  snapshotDelta, network, the optional policy/download blocks, token estimate).
 *  Pure shaping over already-captured window data — pulled out of
 *  `runInActionWindow` to keep the orchestrator under budget. */
async function shapeActionResult(p: ShapeInput): Promise<ShapedResult> {
  const { ctx, warnings, tBefore } = p;
  const navigation = describeNavigation(
    p.urlBefore,
    p.urlAfter,
    p.frameNavigatedMain,
    p.descriptor.url,
  );
  // `pushState` takes a URL of any length. The diff above used the whole one.
  navigation.from = ringUrl(navigation.from, ctx.secrets ?? null).url;
  navigation.to = ringUrl(navigation.to, ctx.secrets ?? null).url;
  const structure = compareStates(p);
  structure.newTabs = await readNewTabs(p);
  const consoleSlice = buildConsoleSlice(ctx, tBefore, warnings);
  const pageErrors = capPageErrors(ctx.console.pageErrorsSince(tBefore), warnings);

  const secrets = ctx.secrets;
  const snapshotDelta = computeSnapshotDelta({
    mode: p.policy.raised ? "none" : (p.opts.mode ?? "scoped_snapshot"),
    descriptor: p.descriptor,
    structure,
    pre: p.pre,
    post: p.post,
    urlBefore: p.urlBefore,
    urlAfter: p.urlAfter,
    maxTokens: p.opts.maxResultTokens ?? 600,
    warnings,
    maskText: (t) => redactKnownSecrets(secrets ? secrets.applyMaskInText(t) : t),
  });
  const networkBlock = buildActionNetworkBlock(
    ctx,
    p.network,
    p.opts.networkRequestCap ?? 10,
    tBefore,
    warnings,
  );
  const blocks = assembleOptionalBlocks({
    dialogs: buildDialogsBlock(p.policy.dialogSlice),
    permissionRequests: buildPermissionRequestsBlock(p.policy.permissionSlice),
    notifications: buildNotificationsBlock(p.policy.notificationSlice),
    fsPickerRequests: buildFsPickerRequestsBlock(p.policy.fsPickerSlice),
    downloads: buildDownloadsBlock(ctx.downloads ? ctx.downloads.since(tBefore) : []),
    challenge: p.challenge,
  });

  const tokensEstimate = estimateTokens(
    JSON.stringify({
      navigation,
      structure,
      console: consoleSlice,
      pageErrors,
      snapshotDelta,
      network: networkBlock,
      ...blocks,
    }),
  );
  return {
    navigation,
    structure,
    consoleSlice,
    pageErrors,
    snapshotDelta,
    networkBlock,
    blocks,
    tokensEstimate,
  };
}

/** Fold the WS slice into the `network` result block, and add the egress guard's
 *  refusals to `warnings`. The off-allowlist count is the tap's own. */
function buildActionNetworkBlock(
  ctx: ActionContext,
  network: WindowNetwork,
  requestCap: number,
  tBefore: number,
  warnings: string[],
): ReturnType<typeof buildNetworkBlock> {
  const wsSlice = ctx.ws ? ctx.ws.since(tBefore) : [];
  // The egress guard's refusals in this window, one line each.
  if (ctx.egress) warnings.push(...ctx.egress.since(tBefore));
  // A HAR recording its budget stopped since the last action.
  if (ctx.harNotices) warnings.push(...ctx.harNotices());
  return buildNetworkBlock(network, wsSlice, requestCap, warnings);
}

/** Run the action body, raced against the hard anti-wedge deadline. A wedged
 *  page op (evaluate/CDP ignoring timeouts) becomes a clean ok:false within the
 *  deadline instead of an infinite stall. Body-side mid-action warnings (e.g.
 *  click auto-recovery) are spliced onto the result warnings and removed from
 *  the probe so they don't leak into the `element` block. */
async function dispatchActionBody(
  body: () => Promise<ElementProbe | void>,
  deadlineMs: number,
  descriptorType: string,
  warnings: string[],
): Promise<{
  ok: boolean;
  error: string | undefined;
  failure: import("../util/failure.js").FailureClass | undefined;
  elementProbe: ElementProbe | undefined;
  timedOut: boolean;
}> {
  // L7/L8: the action window is bounded — the body is raced against `deadlineMs`
  // (the anti-wedge bound, deadline.ts) so a wedged page op cannot stall forever.
  // The bound is only meaningful if positive: a non-positive deadline would make
  // `withDeadline` fire instantly (or never), defeating the anti-wedge guarantee.
  // Callers resolve `deadlineMs` from the clamped config timeout (>= 1ms) or the
  // 5000ms default, so it is always positive; the invariant pins the anti-wedge
  // bound's positivity as an asserted contract at the point it is consumed.
  invariant(deadlineMs > 0, `action deadline must be positive, got ${deadlineMs}`);
  try {
    const probe = await withDeadline(Promise.resolve().then(body), deadlineMs, descriptorType);
    let elementProbe: ElementProbe | undefined;
    if (probe) {
      elementProbe = probe;
      if (probe.warnings && probe.warnings.length > 0) {
        warnings.push(...probe.warnings);
        delete probe.warnings;
      }
    }
    return { ok: true, error: undefined, failure: undefined, elementProbe, timedOut: false };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // The outer race and the inner Playwright op share `deadlineMs`, so either
    // can be the one that fires — both are the same deadline expiry to a caller.
    const timedOut = e instanceof DeadlineError || TIMEOUT_MESSAGE.test(error);
    return { ok: false, error, failure: classifyFailure(error), elementProbe: undefined, timedOut };
  }
}

/** Slice the four per-session policy buffers since `tBefore` and apply each
 *  `raise` to the outcome (first raise wins, in dialog → permission →
 *  notification → fs-picker order). Returns the slices for block-building plus
 *  the possibly-flipped outcome. */
function capturePolicy(
  ctx: ActionContext,
  tBefore: number,
  start: ActionOutcome,
): {
  outcome: ActionOutcome;
  raised: boolean;
  dialogSlice: DialogRecord[];
  permissionSlice: PermissionRecord[];
  notificationSlice: NotificationRecord[];
  fsPickerSlice: FsPickerRecord[];
} {
  const dialogSlice = ctx.dialog ? ctx.dialog.since(tBefore) : [];
  const permissionSlice = ctx.permission ? ctx.permission.since(tBefore) : [];
  const notificationSlice = ctx.notification ? ctx.notification.since(tBefore) : [];
  const fsPickerSlice = ctx.fsPicker ? ctx.fsPicker.since(tBefore) : [];
  const dialogRaised = ctx.dialog?.raisedSince(tBefore) ?? false;
  const permissionRaised = ctx.permission?.raisedSince(tBefore) ?? false;
  const notificationRaised = ctx.notification?.raisedSince(tBefore) ?? false;
  const fsPickerRaised = ctx.fsPicker?.raisedSince(tBefore) ?? false;
  let outcome = applyPolicyRaise(start, dialogRaised, UNHANDLED_DIALOG_HINT);
  outcome = applyPolicyRaise(outcome, permissionRaised, UNHANDLED_PERMISSION_HINT);
  outcome = applyPolicyRaise(outcome, notificationRaised, UNHANDLED_NOTIFICATION_HINT);
  outcome = applyPolicyRaise(outcome, fsPickerRaised, UNHANDLED_FS_PICKER_HINT);
  const raised = [dialogRaised, permissionRaised, notificationRaised, fsPickerRaised].some(Boolean);
  return { outcome, raised, dialogSlice, permissionSlice, notificationSlice, fsPickerSlice };
}

/** Summarise long console errors inline. A single React stack-trace is routinely
 *  ~50 lines / ~1500 tokens; the agent rarely needs the full thing in an
 *  ActionResult, so each error is truncated to its first line + a token-budget
 *  cap, and a warning points at `console_read` for the full text. */
function buildConsoleSlice(
  ctx: ActionContext,
  tBefore: number,
  warnings: string[],
): ReturnType<typeof summariseConsoleErrors> {
  const consoleSlice = summariseConsoleErrors(ctx.console.errorsSince(tBefore), warnings);
  consoleSlice.warnings = ctx.console.warningCountSince(tBefore);
  return consoleSlice;
}

/** Compute the snapshotDelta: promote `scoped_snapshot` to `none` when the
 *  action produced no nav/structure change (the adopter's common case), then
 *  serialise just the action's subtree + appeared regions (scope-down). */
function computeSnapshotDelta(args: {
  mode: SnapshotMode;
  descriptor: DispatchedAction;
  structure: { appeared: Region[]; removed: Region[] };
  pre: PageState;
  post: PageState;
  urlBefore: string;
  urlAfter: string;
  maxTokens: number;
  warnings: string[];
  maskText?: (text: string) => string;
}): ActionResult["snapshotDelta"] {
  const navigationChanged = args.urlBefore !== args.urlAfter;
  const structureChanged =
    !!args.post.tree &&
    !!args.pre.tree &&
    (args.structure.appeared.length > 0 || args.structure.removed.length > 0);
  // With a side unread, "no change" is not known, so nothing is omitted for it.
  const compared = !args.pre.timedOut && !args.post.timedOut;
  let effectiveMode = args.mode;
  if (args.mode === "scoped_snapshot" && compared && !navigationChanged && !structureChanged) {
    effectiveMode = "none";
    args.warnings.push(
      'snapshotDelta auto-omitted (mode: scoped_snapshot) — no nav/structure change; pass mode:"full" if you need the post-action tree anyway',
    );
  }
  const scopeRefs: string[] = [];
  if (args.descriptor.ref) scopeRefs.push(args.descriptor.ref);
  for (const r of args.structure.appeared) {
    if (!scopeRefs.includes(r.ref)) scopeRefs.push(r.ref);
  }
  return buildSnapshotDelta(effectiveMode, args.post.tree, args.maxTokens, args.warnings, {
    refs: scopeRefs,
    maskText: args.maskText,
  });
}
