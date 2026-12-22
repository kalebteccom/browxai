// find(query) — natural-language element description → ranked candidate locators
// with structured evidence. First-consumer : selectorHint follows a
// fixed preference order with a stability flag; bbox is the visible-rect.

import type { CDPSession, Frame } from "playwright-core";
import { walk, type A11yNode, type StructuralContext } from "./a11y.js";
import { isPresentational } from "./a11y-types.js";
import type { RefRegistry } from "./refs.js";
import { composeSnapshotForFrame } from "./compose.js";
import type { SnapshotSubstrate } from "./snapshot-substrate.js";
import type { ElementScope, ElementSubstrate, ElementToken } from "./element-substrate-types.js";
import { visibleRect, type VisibleRect } from "./bbox.js";
import { findByRef } from "./snapshot.js";
import { withMaskedContexts } from "./structural.js";
import type { TextCut } from "../util/frame-cap.js";
import { effectiveAriaRole } from "./aria-role.js";
import type { FeedbackMemory } from "./learning.js";
import type { Actionability, SelectorStability } from "../util/action-descriptor.js";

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

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "tab",
  "treeitem",
]);

/**
 * Per-call cap for the auto-waiting Playwright probes (`boundingBox`,
 * `isEnabled`) used in the candidate-evaluation loop. find() is a probe
 * tool, not an action — a probe must fail fast when its hint doesn't match
 * a live element. The default `actionTimeout` (30 s) is appropriate for
 * acting on a known element; without a cap here, find() against N candidates
 * whose hints don't resolve to a Playwright locator would burn N × 30 s of
 * wall-clock waiting for nothing. 500 ms comfortably covers a real
 * boundingBox resolution on a matched element (typically 1–50 ms) while
 * keeping the per-candidate worst case bounded.
 */
const PROBE_TIMEOUT_MS = 500;

// Non-interactive structural / layout / landmark wrappers. These *enclose* the
// thing an agent wants to act on; they are never themselves the click target.
// When a query is phrased loosely (a product alias rather than the test-attr
// tokens) one of these can outscore the actual control it contains, so we
// demote them below an actionable interactive match. Deliberately
// conservative — list/listitem/article/section are omitted because they can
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

/**
 * Rank candidates against a natural-language query. The query is tokenised on
 * whitespace; each token is matched (case-insensitively, as substring) against
 * a haystack of role + name + testId. Scoring:
 *
 *   - accessible name == a contiguous run of query tokens: +7, +3 per content word
 *   - name contains the whole query:  +5
 *   - testId contains the whole query: +10 (exact: +15)
 *   - role contains the whole query:   +2
 *   - per-content-token hit anywhere:  +1 each (name) / +2 (testId)
 *   - interactive-role bonus: +2 (the agent's usually after a clickable thing)
 *
 * Candidates with score 0 are dropped. Top `maxCandidates` (default 5) returned.
 */
/** The compose layer's shadow-DOM warnings, surfaced only when `pierce` was
 *  explicitly opted into (so a pierce-less caller's find() envelope stays
 *  byte-identical to pre-v0.5.0). The `low-content` warning is always skipped —
 *  it pre-dates this path and was surfaced through snapshot only. */
function pierceWarnings(composedWarnings: string[], pierce: unknown): string[] {
  if (pierce === undefined) return [];
  return composedWarnings.filter((w) => !w.startsWith("low-content"));
}

/**
 * The document root. Its accessible name is the page title, which matches the
 * query on any page whose title repeats a word the agent used, and there is
 * nothing to click: `role=RootWebArea[name=…]` probes back
 * `actionable: "off-screen"` every time.
 */
const DOCUMENT_ROLES = new Set(["RootWebArea", "WebArea"]);

/** Can this node be the thing the query named? Presentational text and layout
 *  leaves and the document root cannot, and ranking one costs a candidate slot
 *  that the real control then does not get — `const top = scored.slice(0, max)`
 *  cuts before the probes run, so `rankByVisibility` cannot put back what the
 *  slice removed. */
export function isCandidateRole(node: Pick<A11yNode, "role" | "testId">): boolean {
  return !isPresentational(node) && !DOCUMENT_ROLES.has(node.role);
}

/** Walk the (scoped) tree, scoring each node and applying any feedback bonus;
 *  returns the score-descending candidate list. */
function scoreCandidates(
  walkRoot: A11yNode,
  q: string,
  qTokens: string[],
  opts: FindOptions,
): Array<{ node: A11yNode; score: number }> {
  const scored: Array<{ node: A11yNode; score: number }> = [];
  for (const { node } of walk(walkRoot)) {
    if (!isCandidateRole(node)) continue;
    let score = scoreNode(node, q, qTokens);
    if (score > 0 && opts.feedback) {
      score += opts.feedback.bonusFor(opts.query, {
        testId: node.testId,
        testIdAttr: node.testIdAttr,
        role: node.role,
        name: node.name,
      });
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
  const { hint, tier, stability } = elements
    ? await resolveHint(elements, scope, built, node.cssPath)
    : built;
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
  if (bbox === null && elements) bbox = await hintBoundingBox(elements, scope, hint);
  // No locator root (safari) → actionability can't be locator-probed, but the
  // DOM-walk PAGE_SCRIPT already filtered to VISIBLE interactive elements, so the
  // node is known-visible. Report `true` rather than fabricate a signal we can't
  // measure. bbox stays null (no protocol rect on safari).
  const actionable = elements ? await probeActionable(elements, scope, hint, bbox) : true;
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
  const max = opts.maxCandidates ?? 5;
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

type BuiltHint = ReturnType<typeof buildSelectorHint>;

/** `-1` when the selector is one the engine's query language rejects outright.
 *  An `expression` query, because the string being measured is the one `find` is
 *  about to hand back as `selectorHint`: it has to be counted exactly as the
 *  engine will read it, with no `parseSelectorHint` interpretation and no
 *  `.first()` narrowing, or the disambiguation would measure a different thing
 *  from the one the agent gets. */
async function countMatches(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  selector: string,
): Promise<number> {
  const counted = await elements.count({ kind: "expression", expression: selector }, scope);
  return counted.kind === "count" ? counted.n : -1;
}

/** Resolve a hint to a token for the per-candidate probes. `null` when the engine
 *  will not address it, which both probes below read as "no signal". */
async function tokenFor(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  hint: string,
): Promise<ElementToken | null> {
  const resolved = await elements.resolve({ kind: "expression", expression: hint }, scope);
  return resolved.kind === "element" ? resolved.el : null;
}

/** The portable box fallback, verbatim in effect: `.first()`, capped at the probe
 *  timeout, any failure and any zero-sized box reading as no box. */
async function hintBoundingBox(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  hint: string,
): Promise<VisibleRect | null> {
  const el = await tokenFor(elements, scope, hint);
  if (!el) return null;
  const measured = await elements.bounds(el, { timeoutMs: PROBE_TIMEOUT_MS });
  if (measured.kind === "refusal" || !measured.rect) return null;
  const r = measured.rect;
  return r.width <= 0 || r.height <= 0 ? null : r;
}

/**
 * Reconcile the built hint with the live DOM. Two corrections:
 *
 * - **A hint that resolves to nothing.** The DOM-walk fallback reports an
 *   element's bare tag in `role` (`a`, `td`, `span`), so a named `<a>` yields
 *   `role=a[name="past"]` — a locator Playwright's role engine rejects. Every
 *   probe downstream then fails, and a rendered nav link comes back
 *   `bbox: null` / `clipped: true` / `actionable: "off-screen"`. The node's
 *   positional CSS path resolves, and positional is tier 5 on the same
 *   preference order.
 * - **A hint that resolves to several nodes** gets a disambiguator (`:visible`
 *   first, `:nth-match(..., 1)` last resort) so a caller who transcribes it into
 *   a flow-file doesn't re-introduce the hidden-duplicate `boundingBox` hang.
 */
async function resolveHint(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  built: BuiltHint,
  cssPath: string | undefined,
): Promise<BuiltHint> {
  const count = await countMatches(elements, scope, built.hint);
  if (count === 1) return built;
  if (count <= 0) {
    return cssPath ? { hint: cssPath, tier: 5, stability: "low" } : built;
  }
  const visibleHint = `${built.hint}:visible`;
  const visibleCount = await countMatches(elements, scope, visibleHint);
  if (visibleCount === 1) return { ...built, hint: visibleHint };
  if (visibleCount > 1) return { ...built, hint: `:nth-match(${visibleHint}, 1)` };
  return { ...built, hint: `:nth-match(${built.hint}, 1)` };
}

/**
 * . Returns `true` iff the element is visible + enabled + on-screen.
 * Else returns a single-word reason. Best-effort; on any error returns `true`
 * (don't manufacture false-negatives).
 */
async function probeActionable(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  hint: string,
  bbox: VisibleRect | null,
): Promise<FindCandidate["actionable"]> {
  if (bbox === null) return "off-screen";
  try {
    const el = await tokenFor(elements, scope, hint);
    if (!el) return true;
    // One call, two reads, still one parallel pair inside the adapter. isEnabled
    // auto-waits to the action-timeout default (30 s) when the hint doesn't
    // resolve; cap it. isVisible is documented as non-waiting (the option is
    // deprecated/ignored) so it costs ~0. Each read that FAILED comes back absent
    // and defaults to `true` here — don't manufacture a false negative — which is
    // why the port reports per-read failures instead of refusing the pair.
    const read = await elements.probe(el, {
      enabled: true,
      visible: true,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    if (read.kind === "refusal") return true;
    const isEnabled = read.enabled ?? true;
    const isVisible = read.visible ?? true;
    if (!isEnabled) return "disabled";
    if (!isVisible) return "off-screen";
    // "covered" — requires `elementFromPoint` at the bbox center and an
    // identity check. Skipped for now (~+10 LOC + a CDP call; not load-bearing
    // for the headline cases). Leave the union member in place so callers
    // handle it; the value is just never produced yet.
    return true;
  } catch {
    return true;
  }
}

/** Score a node's match against a tokenised query — also weights testId / testIdAttr
 *  hits high so a query like "feature-area language" lands on `data-testid="feature-panel-language-input"`
 *  even when the role tree doesn't surface a wrapper. */

const INPUT_LIKE_ROLES = new Set(["input", "textbox", "searchbox", "combobox", "spinbutton"]);

/** Closed-class function words. A per-token hit on one of these is not evidence
 *  that a node is the thing the query named: every long body-text string on the
 *  page contains "the" and "of", so scoring them the same as a content word
 *  hands the ranking to whichever candidate has the most prose in its name. */
const STOPWORDS = new Set(
  (
    "an and are as at be but by do for from has have in into is it its me my no not of on onto " +
    "or our so that the their then there these they this to up us was we were what when where " +
    "which who will with would you your"
  ).split(" "),
);

function isContentToken(t: string): boolean {
  return t.length >= 2 && !STOPWORDS.has(t);
}

/** Strip the punctuation prose wraps a target in (`past,` / `"past"`) so a query
 *  token compares equal to the accessible name it quotes. */
function bareToken(t: string): string {
  // Code points, two cursors: an anchored `[^...]+$` regex is quadratic on a
  // long inner run, and the word comes from the page.
  const chars = Array.from(t);
  const word = /[\p{L}\p{N}]/u;
  let start = 0;
  let end = chars.length;
  // cap: chars.length, start and end only move towards each other
  while (start < end && !word.test(chars[start] ?? "")) start++;
  while (end > start && !word.test(chars[end - 1] ?? "")) end--;
  return chars.slice(start, end).join("");
}

/** `bareToken` over a query, once per tokenised query: scoring runs per node and
 *  the query is the same for all of them. */
const bareQueries = new WeakMap<readonly string[], string[]>();

function bareQuery(qTokens: readonly string[]): string[] {
  let bare = bareQueries.get(qTokens);
  if (!bare) bareQueries.set(qTokens, (bare = qTokens.map(bareToken)));
  return bare;
}

/**
 * Accessible name == a contiguous run of query tokens. `find` takes a
 * natural-language phrase, so comparing the name against the *whole* query never
 * fires for a real query: the name of the thing the user asked for sits inside a
 * sentence ("the past link in the top navigation bar" names a link called
 * "past"). Weighted by how many content words the run carries, so a name that is
 * one function word stays worth nothing.
 */
function scorePhraseMatch(nameLower: string, qTokens: string[]): number {
  const nameTokens = nameLower.split(/\s+/).map(bareToken).filter(Boolean);
  const contentWords = nameTokens.filter(isContentToken).length;
  if (contentWords === 0) return 0;
  const bare = bareQuery(qTokens);
  for (let i = 0; i + nameTokens.length <= bare.length; i++) {
    if (nameTokens.every((t, j) => t === bare[i + j])) return 7 + 3 * contentWords;
  }
  return 0;
}

/** Direct name / testId / role match scoring against the whole query string.
 *  testId hits weigh heavier — `<input>`-shaped roles typically have an empty
 *  accessible name, so the testId is the load-bearing signal. */
function scoreDirect(nameLower: string, testIdLower: string, roleLower: string, q: string): number {
  let s = 0;
  if (nameLower.includes(q)) s += 5;
  if (testIdLower === q) s += 15;
  if (testIdLower.includes(q)) s += 10;
  if (roleLower.includes(q)) s += 2;
  return s;
}

/** Per-query-token substring scoring on name + testId. testId tokens are
 *  amplified for icon-only controls (no accessible name) where the testId is the
 *  only signal. */
function scoreTokens(
  nameLower: string,
  testIdLower: string,
  qTokens: string[],
  isIconOnly: boolean,
): number {
  let s = 0;
  for (const t of qTokens) {
    if (!isContentToken(t)) continue;
    if (nameLower.includes(t)) s += 1;
    if (testIdLower.includes(t)) s += isIconOnly ? 3 : 2;
  }
  return s;
}

/** Input-shaped boost: +3 once when the node is input-like AND any testId token
 *  matched. */
function scoreInputTestIdBoost(node: A11yNode, testIdLower: string, qTokens: string[]): number {
  if (!testIdLower || !INPUT_LIKE_ROLES.has(node.role)) return 0;
  return qTokens.some((t) => isContentToken(t) && testIdLower.includes(t)) ? 3 : 0;
}

/** Trimmed text-content scoring (title tooltip / sr-only label / glyph-adjacent
 *  text) — often the only human-readable hint on an icon-only control. */
function scoreText(textLower: string, q: string, qTokens: string[], isIconOnly: boolean): number {
  if (!textLower) return 0;
  let s = 0;
  if (textLower === q) s += 6;
  else if (textLower.includes(q)) s += 3;
  for (const t of qTokens) {
    if (!isContentToken(t)) continue;
    if (textLower.includes(t)) s += isIconOnly ? 2 : 1;
  }
  return s;
}

export function scoreNode(node: A11yNode, q: string, qTokens: string[]): number {
  const nameLower = (node.name ?? "").toLowerCase();
  const testIdLower = (node.testId ?? "").toLowerCase();
  const isIconOnly = !nameLower && !!testIdLower;
  let s = scoreDirect(nameLower, testIdLower, node.role.toLowerCase(), q);
  s += scorePhraseMatch(nameLower, qTokens);
  s += scoreTokens(nameLower, testIdLower, qTokens, isIconOnly);
  if (s > 0 && INTERACTIVE_ROLES.has(effectiveAriaRole(node))) s += 2;
  s += scoreInputTestIdBoost(node, testIdLower, qTokens);
  s += scoreText((node.text ?? "").toLowerCase(), q, qTokens, isIconOnly);
  // Active / selected state bonuses an existing match (the live feature area the
  // agent means) — disambiguates the active side-panel tab from inert siblings.
  const isActive = node.selected === true || node.pressed === true || node.checked === true;
  if (s > 0 && isActive) s += 3;
  return s;
}

/**
 * The five-tier preference order from :
 *   1. `[<test-attr>="…"]`           → stability "high"  (any configured test-attribute)
 *   2. role + accessible name        → stability "medium"
 *   3. stable text on stable role    → covered by tier 2 (the DOM-walk's nameFor()
 *                                       computes name from aria-label / labelledby /
 *                                       textContent in that order, so a `<button>Submit</button>`
 *                                       already gets `role=button[name="Submit"]` via tier 2)
 *   4. structural (#id, semantic)    → stability "low"  (id present + id-shaped stable)
 *   5. positional (last resort)      → stability "low"
 *
 *  update: tier 4 now fires when the node has an HTML `id` attribute that
 * looks stable (not a numeric/UUID content-keyed id). The id-stability heuristic:
 * reject pure-numeric (`123`), short numeric+letter combos that look generated
 * (e.g. `mui-1234`), or strings matching common content-keyed shapes. Anything
 * with two or more `-`/`_`-separated word segments is treated as stable.
 */
export function buildSelectorHint(
  node: Pick<A11yNode, "role" | "name" | "testId" | "testIdAttr" | "id">,
): { hint: string; tier: 1 | 2 | 3 | 4 | 5; stability: FindCandidate["stability"] } {
  if (node.testId) {
    const attr = node.testIdAttr ?? "data-testid";
    return { hint: `[${attr}=${JSON.stringify(node.testId)}]`, tier: 1, stability: "high" };
  }
  if (node.name) {
    return {
      hint: `role=${node.role}[name=${JSON.stringify(node.name)}]`,
      tier: 2,
      stability: "medium",
    };
  }
  if (node.id && isLikelyStableId(node.id)) {
    return { hint: `#${cssEscape(node.id)}`, tier: 4, stability: "low" };
  }
  // Tier 5 fallback — role only. The agent should treat "low" as "ask a human
  // or refuse to transcribe."
  return { hint: `role=${node.role}`, tier: 5, stability: "low" };
}

/** Heuristic: is this HTML `id` value likely to survive across page reloads?
 *  Rejects content-keyed shapes (pure-numeric, MUI-generated `mui-N`, UUID-shaped).
 *  Accepts ids with two or more word segments separated by `-`/`_`/`:`. */
export function isLikelyStableId(id: string): boolean {
  // Pure numeric → content-keyed.
  if (/^\d+$/.test(id)) return false;
  // MUI / Radix / framework-generated short tags.
  if (/^(mui|radix|headlessui|reach|react-aria)[-_]?[a-z0-9]+$/i.test(id)) return false;
  // UUID-shaped.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return false;
  // 8+ hex chars only → likely a hash / content-keyed.
  if (/^[0-9a-f]{8,}$/i.test(id) && id.length <= 32) return false;
  // Multi-segment (kebab/snake/colon-separated, ≥2 segments, each with letters) → stable.
  const segments = id.split(/[-_:]/).filter((s) => s.length > 0);
  if (segments.length >= 2 && segments.every((s) => /[a-z]/i.test(s))) return true;
  // Single-segment, ≥3 chars, has letters → probably stable.
  if (id.length >= 3 && /[a-z]/i.test(id) && !/^\d/.test(id)) return true;
  return false;
}

/** Minimal CSS escape for the id-selector value — covers the common cases
 *  (escapes leading digit, special chars). Doesn't aim to be a full CSS.escape() shim. */
function cssEscape(s: string): string {
  // Escape any character that isn't [A-Za-z0-9_-].
  return s.replace(/([^a-zA-Z0-9_-])/g, "\\$1").replace(/^(\d)/, "\\3$1 ");
}
