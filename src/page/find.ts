// find(query) — natural-language element description → ranked candidate locators
// with structured evidence. First-consumer : selectorHint follows a
// fixed preference order with a stability flag; bbox is the visible-rect.

import type { CDPSession, Frame } from "playwright-core";
import { walk, type A11yNode, type StructuralContext } from "./a11y.js";
import type { RefRegistry } from "./refs.js";
import { composeSnapshotForFrame } from "./compose.js";
import type { SnapshotSubstrate } from "./snapshot-substrate.js";
import type { ElementQuery, ElementScope, ElementSubstrate } from "./element-substrate-types.js";
import { visibleRect, type VisibleRect } from "./bbox.js";
import { findByRef } from "./snapshot.js";
import { withMaskedContexts } from "./structural.js";
import type { TextCut } from "../util/frame-cap.js";
import { effectiveAriaRole } from "./aria-role.js";
import type { FeedbackMemory } from "./learning.js";
import type { Actionability, SelectorStability } from "../util/action-descriptor.js";
import {
  buildSelectorHint,
  hintBoundingBox,
  INTERACTIVE_ROLES,
  isCandidateRole,
  probeActionable,
  resolveHint,
  scoreNode,
  type BuiltHint,
} from "./find-helpers.js";

export { buildSelectorHint, isCandidateRole, isLikelyStableId, scoreNode } from "./find-helpers.js";

export interface FindCandidate {
  ref: string;
  role: string;
  name?: string;
  testId?: string;
  /** "high" = tier-1 testid, "medium" = role+name, "low" = tier 4-5 fallback. */
  stability: SelectorStability;
  /** Concrete selector string a consumer can transcribe into a flow-file. Disambiguated
   *  with `:visible` / `:nth-match(..., 1)` when the bare hint matched multiple DOM
   *  nodes (). */
  selectorHint: string;
  /** Which preference-order tier produced the hint (1–5). */
  selectorTier: 1 | 2 | 3 | 4 | 5;
  /** Visible-rect bbox; null when fully clipped. */
  bbox: VisibleRect | null;
  /** True when the element is fully clipped (bbox is null). */
  clipped: boolean;
  /** whether the element can be acted on right now. `true` = visible
   *  + enabled + on-screen. `"disabled"` / `"off-screen"` / `"covered"` describe *why*
   *  if not. Lets a calibration agent reject `<input disabled>`-shaped halts at
   *  write-time instead of at run-time. */
  actionable: Actionability;
  /** Internal score — higher = better match for the query. */
  score: number;
  /** structural neighbourhood when this candidate sits inside a repeated
   *  container (table row, listitem, repeated card). Lets the caller filter
   *  by row / column without re-walking the snapshot. Absent when the
   *  candidate isn't in a recognised repeated structure. */
  context?: StructuralContext;
}

export interface FindOptions {
  query: string;
  maxCandidates?: number;
  /** Configured test-attribute list (sourced from BROWX_TEST_ATTRIBUTES). */
  testAttributes: string[];
  /** emit a `warnings: ["no candidate scored confidently…"]` block
   *  on the result when no top candidate exceeds this score. Default 0 (off). */
  confidenceFloor?: number;
  /** limit ranking to descendants of this ref (from a prior
   *  snapshot/find). "The seconds input *under* the AI Voiceover panel" without
   *  encoding the relationship in natural language. Ignored if the ref isn't in
   *  the current snapshot. */
  contextRef?: string;
  /**  learned ranking: prior session feedback applied as a per-candidate
   *  score bonus. Skip / null = no learning bonus. */
  feedback?: FeedbackMemory;
  /** which fallback tools to *name* in the "no visible candidate"
   *  warning. Capability-aware so we never point an agent at a disabled tool
   *  (`coords` needs `action`; `eval_js` needs `eval`). */
  fallbackHints?: { coords: boolean; evalJs: boolean };
  /** drop non-actionable candidates (off-screen / clipped / covered /
   *  disabled) entirely instead of ranking them last. A confident hidden
   *  hit still lures agents into coordinate fallbacks despite the warning;
   *  `visibleOnly` returns an empty list + the same warning rather than a
   *  misleading hit. Default false (hidden candidates kept, ranked last). */
  visibleOnly?: boolean;
  /** when set, scope ranking + ref-binding to this child Frame.
   *  Refs minted are bound to the frame on the registry so subsequent
   *  actions land inside the iframe. The bbox/actionable probes resolve
   *  via the frame's own locator surface. Omitted = main frame (existing
   *  behaviour, byte-identical). */
  frame?: Frame;
  /** stable frame ID of `frame`, used for ref namespacing in the
   *  registry and for the snapshot warning. Required when `frame` is set. */
  frameId?: string;
  /** shadow DOM piercing.
   *  - `undefined` (default) — preserves pre-v0.5.0 behaviour. Playwright's
   *    a11y tree auto-pierces open shadow roots; the DOM-walk fallback does
   *    not recurse into shadow content.
   *  - `"open"` — additionally have the DOM-walk fallback recurse through
   *    every reachable open shadow root.
   *  - `"closed"` — open-walk + a CDP `pierce:true` pass that surfaces
   *    elements inside CLOSED shadow roots. Best-effort: when CDP refuses
   *    the pierce call (older Chromium, attached-mode quirks), falls back
   *    to open-only and the result carries a warning. Closed-shadow
   *    candidates carry a warning of their own — they're inspectable
   *    evidence, not actionable targets (Playwright's locator engine
   *    cannot reach them). Closed-shadow CDP harvesting only runs on the
   *    main frame; in a frame-scoped find, `"closed"` degrades to `"open"`.
   *  - `false` — neither path recurses into shadow content. */
  pierce?: "open" | "closed" | false;
  /** Secrets mask for page text a read cut (names, row context). */
  textCut?: TextCut;
}

export interface FindResult {
  candidates: FindCandidate[];
  warnings: string[];
}

// Non-interactive structural / layout / landmark wrappers. These *enclose* the
// thing an agent wants to act on; they are never themselves the click target.
// When a query is phrased loosely (a product alias rather than the test-attr
// tokens) one of these can outscore the actual control it contains, so we
// demote them below an actionable interactive match. Deliberately
// conservative: list/listitem/article/section are omitted because they can
// legitimately be the intended target in some UIs.
const CONTAINER_ROLES = new Set([
  "generic",
  "group",
  "region",
  "toolbar",
  "none",
  "presentation",
  "navigation",
  "complementary",
  "banner",
  "contentinfo",
  "main",
  "application",
  "document",
  "form",
  "search",
]);

/** The compose layer's shadow-DOM warnings, surfaced only when `pierce` was
 *  explicitly opted into (so a pierce-less caller's find() envelope stays
 *  byte-identical to pre-v0.5.0). The `low-content` warning is always skipped;
 *  it pre-dates this path and was surfaced through snapshot only. */
function pierceWarnings(composedWarnings: string[], pierce: unknown): string[] {
  if (pierce === undefined) return [];
  return composedWarnings.filter((w) => !w.startsWith("low-content"));
}

/** Walk the (scoped) tree, scoring each node and applying any feedback bonus;
 *  returns the score-descending candidate list. */
function scoreCandidates(
  walkRoot: A11yNode,
  q: string,
  qTokens: string[],
  opts: FindOptions,
): Array<{ node: A11yNode; score: number }> {
  if (!q.trim()) return [];
  const scored: Array<{ node: A11yNode; score: number }> = [];
  for (const { node } of walk(walkRoot)) {
    if (!isCandidateRole(node)) continue;
    let score = scoreNode(node, q, qTokens);
    if (score > 0 && opts.feedback) {
      const bonus = opts.feedback.bonusFor(opts.query, {
        testId: node.testId,
        testIdAttr: node.testIdAttr,
        role: node.role,
        name: node.name,
      });
      if (Number.isFinite(bonus)) score += bonus;
    }
    if (score > 0) scored.push({ node, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

/** Probe one candidate against the live page (hint disambiguation → bbox →
 *  actionability) into a `FindCandidate`. Each probe is independent so the pool
 *  runs in parallel; the steps within stay ordered (actionable needs bbox). */
async function probeCandidate(
  node: A11yNode,
  score: number,
  ctx: {
    elements: ElementSubstrate | null;
    scope: ElementScope | undefined;
    cdp?: CDPSession;
    frame?: Frame;
  },
): Promise<FindCandidate> {
  const { elements, scope, cdp, frame } = ctx;
  const built = buildSelectorHint(node);
  // needs an element port to check the hint against the live DOM; on safari there
  // is none, so use the bare hint as-is.
  const resolved: BuiltHint = elements
    ? await resolveHint(elements, scope, built, node.cssPath)
    : built;
  const { hint, tier, stability } = resolved;
  const query: ElementQuery = resolved.ambiguous
    ? { kind: "ref", ref: node.ref, shown: true }
    : { kind: "expression", expression: hint };
  // Frame-scoped finds skip the CDP visible-rect path (its backendDOMNodeIds are
  // rooted at the top target and don't resolve into OOPIFs); the portable
  // locator-bounding-box path is identical-behaviour.
  let bbox =
    frame === undefined && cdp !== undefined && node.backendDOMNodeId !== undefined
      ? await visibleRect(cdp, node.backendDOMNodeId)
      : null;
  // attached/BYOB: the CDP rect path can spuriously null out a rendered DOM-walk
  // node → fall back to Playwright's locator box before a bad signal classifies a
  // visible element off-screen (which `visibleOnly` would then drop entirely).
  if (bbox === null && elements) bbox = await hintBoundingBox(elements, scope, query);
  // No locator root (safari) → actionability can't be locator-probed, but the
  // DOM-walk PAGE_SCRIPT already filtered to VISIBLE interactive elements, so the
  // node is known-visible. Report `true` rather than fabricate a signal we can't
  // measure. bbox stays null (no protocol rect on safari).
  const actionable = elements ? await probeActionable(elements, scope, query, bbox) : true;
  return {
    ref: node.ref,
    role: node.role,
    name: node.name,
    testId: node.testId,
    stability,
    selectorHint: hint,
    selectorTier: tier,
    bbox,
    clipped: bbox === null,
    actionable,
    score,
    ...(node.context ? { context: node.context } : {}),
  };
}

export async function find(
  // `null` on an engine that declares no `element` sub-interface — the
  // disambiguation / bbox / actionability enrichment is skipped and candidates are
  // ranked from the substrate tree alone. It was `Page | null`; the probes name no
  // Playwright type now, so a native engine with a real ElementSubstrate gets the
  // enrichment instead of the degraded path. (RFC 0009 P2.)
  elements: ElementSubstrate | null,
  substrate: SnapshotSubstrate,
  refs: RefRegistry,
  opts: FindOptions,
  /** Raw CDP handle for the visible-rect bbox fast path — present only on
   *  chromium (where a11y nodes carry `backendDOMNodeId`). Off Chromium the
   *  walker mints no `backendDOMNodeId`, so this is unused and the portable
   *  `locatorBoundingBox` fallback computes the box. Optional so the engine
   *  type never enters the find tool path. */
  cdp?: CDPSession,
): Promise<FindResult> {
  // Use the composed tree (a11y + DOM-walk fallback) so we can find candidates that
  // only exist on the DOM-walk side — the  #7 win on heavy-SPA targets.
  // when `frame` is set, scope to that frame's DOM-walk-only compose
  // path and bind refs to the frame on the registry so subsequent actions land
  // inside the iframe.
  // `pierce` propagates through to the dom-walk + (when "closed",
  // main-frame only) the CDP pierce path. Omitting `pierce` preserves
  // byte-identical pre-v0.5.0 output.
  const composed =
    opts.frame && opts.frameId
      ? await composeSnapshotForFrame(opts.frame, refs, opts.testAttributes, opts.frameId, {
          pierce: opts.pierce,
          textCut: opts.textCut,
        })
      : await substrate.compose(refs, opts.testAttributes, {
          pierce: opts.pierce,
          textCut: opts.textCut,
        });
  const { tree } = composed;
  if (!tree) {
    return { candidates: [], warnings: pierceWarnings(composed.warnings, opts.pierce) };
  }
  // The scope the probes resolve in: the session's main target, or the child
  // frame a frame-scoped find named. `opts.frame` (the live `Frame`) stays for
  // `composeSnapshotForFrame` above, which is the snapshot port's business; the
  // probes carry the frame's stable id instead, so they name no Playwright object.
  const scope: ElementScope | undefined =
    opts.frame && opts.frameId ? { frameId: opts.frameId } : undefined;
  const q = opts.query.toLowerCase();
  const qTokens = q.split(/\s+/).filter(Boolean);
  const rawMax = opts.maxCandidates ?? 5;
  const max = Number.isNaN(rawMax) ? 0 : Math.max(0, rawMax);
  const warnings: string[] = [...pierceWarnings(composed.warnings, opts.pierce)];

  // limit walk to subtree rooted at contextRef.
  let walkRoot: A11yNode = tree;
  if (opts.contextRef) {
    const sub = findByRef(tree, opts.contextRef);
    if (sub) walkRoot = sub;
    else
      warnings.push(`contextRef=${opts.contextRef} not found; ranking over the full tree instead.`);
  }

  const scored = scoreCandidates(walkRoot, q, qTokens, opts);
  const top = scored.slice(0, max);

  // Per-candidate probing is independent (each candidate's hint, bbox,
  // and actionability are computed against the live page in isolation), so
  // run the top-N pool in parallel. Sequential probing was the dominant
  // find() cost: on a DOM-walk-sourced candidate whose role-locator doesn't
  // resolve to a real Playwright role, every probe call would auto-wait the
  // full `actionTimeout` window before returning. In default operation
  // find() was already capped by the outer 5 s `actionTimeoutMs` anti-wedge
  // but consumed it in full on pages with fall-through-role candidates;
  // without the cap, the 60 s anti-wedge deadline would clip in pathological
  // cases. The probe steps inside each task remain ordered (hint → bbox →
  // actionable depends on bbox), and `PROBE_TIMEOUT_MS` caps any single
  // probe call so a no-match hint fails fast instead of waiting on auto-wait.
  const candidates: FindCandidate[] = await Promise.all(
    top.map(({ node, score }) =>
      probeCandidate(node, score, { elements, scope, cdp, frame: opts.frame }),
    ),
  );

  // visibility-aware ranking. Stable-partition actionable candidates ahead of
  // non-actionable ones, preserving score order within each tier.
  const { ranked, visibleCount } = rankByVisibility(candidates, opts.visibleOnly === true);
  appendRankingWarnings(warnings, ranked, candidates, visibleCount, opts);
  return { candidates: withMaskedContexts(ranked, opts.textCut), warnings };
}

/** Append the confidence-floor + no-visible-candidate diagnostic warnings. */
function appendRankingWarnings(
  warnings: string[],
  ranked: FindCandidate[],
  candidates: FindCandidate[],
  visibleCount: number,
  opts: FindOptions,
): void {
  const floor = opts.confidenceFloor ?? 0;
  if (floor > 0 && (ranked.length === 0 || ranked[0]!.score < floor)) {
    warnings.push(
      `no candidate scored confidently above ${floor} (top score: ${ranked[0]?.score ?? 0}). ` +
        `Consider falling through to a snapshot scan + raw selector, or rephrasing the query against the element's accessible name / test-attribute value.`,
    );
  }
  // When there are candidates but none visible, that's a strong "the match is
  // wrong" signal — base it on the pre-filter match + visible count so it still
  // fires under `visibleOnly` (where `ranked` is empty when nothing's visible).
  if (visibleCount === 0 && candidates.length > 0) {
    warnings.push(noVisibleCandidateWarning(candidates.length, opts.fallbackHints));
  }
}

/**
 * Stable-partition candidates: actionable ones first (preserving score order),
 * non-actionable (off-screen / clipped / covered / disabled) last — so a
 * slightly-lower-scored *visible* match outranks a high-scored hidden modal.
 * `visibleOnly` drops the hidden tier entirely: an empty result + the
 * "no visible candidate" warning is safer than a confident hidden hit the
 * agent will chase into a coordinate fallback.
 *
 * Within the actionable tier, a second stable partition demotes
 * non-interactive structural/layout containers below interactive controls,
 * but *only* when at least one actionable interactive candidate exists — an
 * aliased query ("the X panel in the right rail") otherwise lets the
 * enclosing wrapper outrank the button/tab the agent actually wants. If no
 * actionable interactive candidate matched, containers are left in place
 * (they may be the best available target). Pure; exported for tests.
 */
export function rankByVisibility(
  candidates: FindCandidate[],
  visibleOnly: boolean,
): { ranked: FindCandidate[]; visibleCount: number } {
  let visible = candidates.filter((c) => c.actionable === true);
  const hidden = candidates.filter((c) => c.actionable !== true);

  const roleOf = (c: FindCandidate) => effectiveAriaRole({ role: c.role });
  const isContainer = (c: FindCandidate) =>
    CONTAINER_ROLES.has(roleOf(c)) && !INTERACTIVE_ROLES.has(roleOf(c));
  if (visible.some((c) => INTERACTIVE_ROLES.has(roleOf(c)))) {
    const leaves = visible.filter((c) => !isContainer(c));
    const containers = visible.filter(isContainer);
    visible = [...leaves, ...containers];
  }

  return {
    ranked: visibleOnly ? visible : [...visible, ...hidden],
    visibleCount: visible.length,
  };
}

/**
 * the "all candidates off-screen → probably the wrong match" warning. The
 * recovery it names has to survive its own premise: the likely reading of this
 * warning is that `find` matched the wrong element, and clicking a coordinate
 * derived from a wrong element's rect turns a miss into a confident click on
 * whatever occupies that point. So the advice is re-query / `snapshot`, and
 * coordinates are named only as the canvas / painted-UI last resort.
 * Capability-aware — only names a tool the caller actually has enabled
 * (`coords` ⇐ `action`, `eval_js` ⇐ `eval`). Pure; exported for tests.
 */
export function noVisibleCandidateWarning(
  count: number,
  fallbackHints?: { coords: boolean; evalJs: boolean },
): string {
  const suggestions = [
    "re-run `find` with the element's accessible name or test-attribute value",
    "fall through to `snapshot` and act on the ref",
  ];
  if (fallbackHints?.evalJs) suggestions.push("read state directly via `eval_js`");
  const lastResort = fallbackHints?.coords
    ? " Last resort, and only for canvas / painted UI with no DOM element to address: " +
      "`point_probe` to identify what is painted at a point, then `coords` on click/hover."
    : "";
  return (
    `no visible candidate — all ${count} match(es) are off-screen / clipped / covered ` +
    `(actionable ≠ true). This usually means the query matched the wrong element ` +
    `(e.g. a hidden modal), so re-identify it before acting: ${suggestions.join("; or ")}.` +
    lastResort
  );
}
