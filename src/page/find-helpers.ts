// Pure scoring, selector-hint building, ID stability, and live element-substrate
// probe helpers for `src/page/find.ts`.

import type { A11yNode } from "./a11y.js";
import { isPresentational } from "./a11y-types.js";
import { effectiveAriaRole, locatorRole } from "./aria-role.js";
import type { VisibleRect } from "./bbox.js";
import type {
  ElementQuery,
  ElementScope,
  ElementSubstrate,
  ElementToken,
} from "./element-substrate-types.js";
import type { Actionability, SelectorStability } from "../util/action-descriptor.js";

export const INTERACTIVE_ROLES = new Set([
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
 * tool, not an action: a probe must fail fast when its hint doesn't match
 * a live element. The default `actionTimeout` (30 s) is appropriate for
 * acting on a known element; without a cap here, find() against N candidates
 * whose hints don't resolve to a Playwright locator would burn N x 30 s of
 * wall-clock waiting for nothing. 500 ms comfortably covers a real
 * boundingBox resolution on a matched element (typically 1-50 ms) while
 * keeping the per-candidate worst case bounded.
 */
const PROBE_TIMEOUT_MS = 500;

/**
 * The document root. Its accessible name is the page title, which matches the
 * query on any page whose title repeats a word the agent used, and there is
 * nothing to click: `role=RootWebArea[name=...]` probes back
 * `actionable: "off-screen"` every time.
 */
const DOCUMENT_ROLES = new Set(["RootWebArea", "WebArea"]);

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

/** Can this node be the thing the query named? Presentational text and layout
 *  leaves and the document root cannot, and ranking one costs a candidate slot
 *  that the real control then does not get: `const top = scored.slice(0, max)`
 *  cuts before the probes run, so `rankByVisibility` cannot put back what the
 *  slice removed. */
export function isCandidateRole(node: Pick<A11yNode, "role" | "testId">): boolean {
  return !isPresentational(node) && !DOCUMENT_ROLES.has(node.role);
}

export type BuiltHint = ReturnType<typeof buildSelectorHint> & {
  /** The hint fits several elements and the engine has no form that picks one. */
  ambiguous?: true;
};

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
  query: ElementQuery,
): Promise<ElementToken | null> {
  const resolved = await elements.resolve(query, scope);
  return resolved.kind === "element" ? resolved.el : null;
}

/** The portable box fallback, verbatim in effect: `.first()`, capped at the probe
 *  timeout, any failure and any zero-sized box reading as no box. */
export async function hintBoundingBox(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  query: ElementQuery,
): Promise<VisibleRect | null> {
  const el = await tokenFor(elements, scope, query);
  if (!el) return null;
  const measured = await elements.bounds(el, { timeoutMs: PROBE_TIMEOUT_MS });
  if (measured.kind === "refusal" || !measured.rect) return null;
  const r = measured.rect;
  return r.width <= 0 || r.height <= 0 ? null : r;
}

/**
 * Reconcile the built hint with the live DOM. Two corrections:
 *
 * - A hint that resolves to nothing: the DOM-walk fallback reports an
 *   element's bare tag in `role` (`a`, `td`, `span`), so a named `<a>` yields
 *   `role=a[name="past"]`, a locator Playwright's role engine rejects. Every
 *   probe downstream then fails, and a rendered nav link comes back
 *   `bbox: null` / `clipped: true` / `actionable: "off-screen"`. The node's
 *   positional CSS path resolves, and positional is tier 5 on the same
 *   preference order.
 * - A hint that resolves to several nodes gets a disambiguator (`:visible`
 *   first, `:nth-match(..., 1)` last resort) so a caller who transcribes it into
 *   a flow-file doesn't re-introduce the hidden-duplicate `boundingBox` hang.
 *   An engine that cannot read the disambiguator (the native ones) keeps the built
 *   hint, marked `ambiguous`.
 */
export async function resolveHint(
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
  const firstHint = `:nth-match(${built.hint}, 1)`;
  return (await countMatches(elements, scope, firstHint)) === 1
    ? { ...built, hint: firstHint }
    : { ...built, ambiguous: true };
}

/**
 * Returns `true` iff the element is visible + enabled + on-screen.
 * Else returns a single-word reason. Best-effort; on any error returns `true`
 * (don't manufacture false-negatives).
 */
export async function probeActionable(
  elements: ElementSubstrate,
  scope: ElementScope | undefined,
  query: ElementQuery,
  bbox: VisibleRect | null,
): Promise<Actionability> {
  if (bbox === null) return "off-screen";
  try {
    const el = await tokenFor(elements, scope, query);
    if (!el) return true;
    // One call, two reads, still one parallel pair inside the adapter. isEnabled
    // auto-waits to the action-timeout default (30 s) when the hint doesn't
    // resolve; cap it. isVisible is documented as non-waiting (the option is
    // deprecated/ignored) so it costs ~0. Each read that FAILED comes back absent
    // and defaults to `true` here (don't manufacture a false negative), which is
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
    // "covered" requires `elementFromPoint` at the bbox center and an
    // identity check. Skipped for now (~+10 LOC + a CDP call; not load-bearing
    // for the headline cases). Leave the union member in place so callers
    // handle it; the value is just never produced yet.
    return true;
  } catch {
    return true;
  }
}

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
 * natural-language phrase, so comparing the name against the whole query never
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
 *  testId hits weigh heavier: `<input>`-shaped roles typically have an empty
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
 *  text): often the only human-readable hint on an icon-only control. */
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

/** Score a node's match against a tokenised query. Also weights testId / testIdAttr
 *  hits high so a query like "feature-area language" lands on
 *  `data-testid="feature-panel-language-input"` even when the role tree doesn't
 *  surface a wrapper. */
export function scoreNode(node: A11yNode, q: string, qTokens: string[]): number {
  if (!q.trim()) return 0;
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
  // agent means), disambiguating the active side-panel tab from inert siblings.
  const isActive = node.selected === true || node.pressed === true || node.checked === true;
  if (s > 0 && isActive) s += 3;
  return s;
}

/**
 * The five-tier preference order:
 *   1. `[<test-attr>="..."]`         -> stability "high"  (any configured test-attribute)
 *   2. role + accessible name        -> stability "medium"
 *   3. stable text on stable role    -> covered by tier 2 (the DOM-walk's nameFor()
 *                                       computes name from aria-label / labelledby /
 *                                       textContent in that order, so a `<button>Submit</button>`
 *                                       already gets `role=button[name="Submit"]` via tier 2)
 *   4. structural (#id, semantic)    -> stability "low"  (id present + id-shaped stable)
 *   5. positional (last resort)      -> stability "low"
 *
 * Tier 4 fires when the node has an HTML `id` attribute that looks stable (not a
 * numeric/UUID content-keyed id). Anything with two or more `-`/`_`-separated
 * word segments is treated as stable.
 */
export function buildSelectorHint(
  node: Pick<A11yNode, "role" | "name" | "testId" | "testIdAttr" | "id">,
): { hint: string; tier: 1 | 2 | 3 | 4 | 5; stability: SelectorStability } {
  if (node.testId) {
    const attr = node.testIdAttr ?? "data-testid";
    return { hint: `[${attr}=${JSON.stringify(node.testId)}]`, tier: 1, stability: "high" };
  }
  if (node.name) {
    return {
      hint: `role=${locatorRole(node.role)}[name=${JSON.stringify(node.name)}]`,
      tier: 2,
      stability: "medium",
    };
  }
  if (node.id && isLikelyStableId(node.id)) {
    return { hint: `#${cssEscape(node.id)}`, tier: 4, stability: "low" };
  }
  // Tier 5 fallback: role only. The agent should treat "low" as "ask a human
  // or refuse to transcribe."
  return { hint: `role=${locatorRole(node.role)}`, tier: 5, stability: "low" };
}

/** Heuristic: is this HTML `id` value likely to survive across page reloads?
 *  Rejects content-keyed shapes (pure-numeric, MUI-generated `mui-N`, UUID-shaped).
 *  Accepts ids with two or more word segments separated by `-`/`_`/`:`. */
export function isLikelyStableId(id: string): boolean {
  // Pure numeric -> content-keyed.
  if (/^\d+$/.test(id)) return false;
  // MUI / Radix / framework-generated short tags.
  if (/^(mui|radix|headlessui|reach|react-aria)[-_]?[a-z0-9]+$/i.test(id)) return false;
  // UUID-shaped.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return false;
  // 8+ hex chars only -> likely a hash / content-keyed.
  if (/^[0-9a-f]{8,}$/i.test(id) && id.length <= 32) return false;
  // Multi-segment (kebab/snake/colon-separated, >= 2 segments, each with letters) -> stable.
  const segments = id.split(/[-_:]/).filter((s) => s.length > 0);
  if (segments.length >= 2 && segments.every((s) => /[a-z]/i.test(s))) return true;
  // Single-segment, >= 3 chars, has letters -> probably stable.
  if (id.length >= 3 && /[a-z]/i.test(id) && !/^\d/.test(id)) return true;
  return false;
}

/** Minimal CSS escape for the id-selector value: covers the common cases
 *  (escapes leading digit, special chars). Doesn't aim to be a full CSS.escape() shim. */
function isCssControl(code: number): boolean {
  return (code >= 0x01 && code <= 0x1f) || code === 0x7f;
}

function isLeadingCssDigit(s: string, i: number, code: number): boolean {
  return code >= 0x30 && code <= 0x39 && (i === 0 || (i === 1 && s.charCodeAt(0) === 0x2d));
}

function cssEscapeUnit(s: string, i: number): string {
  const ch = s[i]!;
  const code = s.charCodeAt(i);
  if (code === 0) return "\ufffd";
  if (isCssControl(code)) return `\\${code.toString(16)} `;
  if (isLeadingCssDigit(s, i, code)) return `\\3${ch} `;
  if (i === 0 && s.length === 1 && ch === "-") return "\\-";
  if (code >= 0x80 || /^[a-zA-Z0-9_-]$/.test(ch)) return ch;
  return `\\${ch}`;
}

function cssEscape(s: string): string {
  // Follow CSSOM §2.1: pass code units >= 0x80 through unescaped so astral
  // surrogate pairs stay intact; escape controls, NUL, leading digits, leading
  // hyphen-digit, lone hyphen, and ASCII chars outside [A-Za-z0-9_-].
  let out = "";
  for (let i = 0; i < s.length; i++) out += cssEscapeUnit(s, i);
  return out;
}
