// DesktopElementSubstrate: re-resolves refs and queries against a fresh desktop
// accessibility tree (RFC 0016 section 3.2).
//
// Re-resolve before use, never replay cached bounds. Zero matches refuse with
// `stale-element`; multiple matches refuse with `unaddressable-target`.

import { shownValue, type DesktopNode } from "../engine/index.js";
import type {
  ElementBoundsResult,
  ElementCountResult,
  ElementProbeRequest,
  ElementProbeResult,
  ElementQuery,
  ElementReading,
  ElementRefusal,
  ElementResolution,
  ElementScope,
  ElementSubstrate,
  ElementToken,
} from "./element-substrate-types.js";
import {
  DESKTOP_ACTION_MAX_AGE_MS,
  type DesktopScreen,
  type DesktopScreenView,
} from "./desktop-screen.js";
import type { NativeRefRecipe } from "./native-hierarchy.js";
import {
  matchNativeQuery,
  parseNativeQuery,
  resolveRecipe,
  type NativeMatch,
} from "./native-query.js";
import type { RefRegistry } from "./refs.js";

function refuse(
  reason: ElementRefusal["reason"],
  error: string,
  hint: string,
  ref?: string,
): ElementRefusal {
  return { kind: "refusal", reason, error, hint, ...(ref ? { ref } : {}) };
}

function describeQuery(query: ElementQuery): string {
  if (query.kind === "ref") return `ref "${query.ref}"`;
  if (query.kind === "selector") return `selector "${query.selector}"`;
  return `query "${query.expression}"`;
}

function fillVisibility(
  out: { -readonly [K in keyof ElementReading]: ElementReading[K] },
  match: NativeMatch,
  raw: DesktopNode | undefined,
  want: ElementProbeRequest,
): void {
  const rect = match.recipe.bounds;
  const visible = Boolean((raw ? raw.visible : true) && rect && rect.width > 0 && rect.height > 0);
  if (want.visible) out.visible = visible;
  if (want.notVisibleReason && !visible) {
    out.notVisibleReason = rect
      ? `the element is hidden or zero-sized (${rect.width}x${rect.height})`
      : "the element reported no bounds";
  }
}

const DESKTOP_ATTRIBUTES: Readonly<
  Record<string, (n: NativeMatch["node"], raw?: DesktopNode) => string | null>
> = {
  identifier: (n) => n.testId ?? null,
  testid: (n) => n.testId ?? null,
  label: (n) => n.name ?? null,
  text: (n) => n.text ?? n.name ?? null,
  value: (n) => n.value ?? null,
  role: (n) => n.role,
  tag: (n) => n.tag ?? null,
  subrole: (_n, raw) => raw?.subrole ?? null,
  enabled: (n) => (n.disabled === true ? "false" : "true"),
  focused: (n) => (n.focused === true ? "true" : "false"),
  selected: (n) => (n.selected === true ? "true" : "false"),
};

export class DesktopElementSubstrate implements ElementSubstrate {
  readonly engine: string;

  constructor(
    private readonly screen: DesktopScreen,
    private readonly refs: RefRegistry,
    engine: string,
  ) {
    this.engine = engine;
  }

  resolve(query: ElementQuery, scope?: ElementScope): Promise<ElementResolution> {
    if (query.kind === "ref") {
      if (!this.refs.has(query.ref)) {
        return Promise.resolve(
          refuse(
            "no-such-element",
            `ref "${query.ref}" is not in this session's registry`,
            "Run `snapshot` or `find` to mint refs for the current window, then use one of those.",
            query.ref,
          ),
        );
      }
      if (!this.refs.locatorOf(query.ref)) {
        return Promise.resolve(
          refuse(
            "no-such-element",
            `ref "${query.ref}" carries no resolution recipe`,
            "Re-run `snapshot` to mint a fresh desktop ref.",
            query.ref,
          ),
        );
      }
    }
    return Promise.resolve({
      kind: "element",
      el: { __brand: "element", query, ...(scope ? { scope } : {}) },
    });
  }

  /** The box in pixels of the window screenshot, the space `coords` are read in. */
  async bounds(el: ElementToken): Promise<ElementBoundsResult> {
    const view = await this.screen.read(this.refs, {
      maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS,
      prune: false,
    });
    const found = this.locate(view, el.query);
    if ("kind" in found && found.kind === "refusal") return found;
    const rect = (found as NativeMatch).recipe.bounds;
    if (!rect) return { kind: "bounds", rect: null };
    const { frame } = view.window;
    const scale = await this.screen.pixelScale(view.window);
    return {
      kind: "bounds",
      rect: {
        x: (rect.x - frame.x) * scale.x,
        y: (rect.y - frame.y) * scale.y,
        width: rect.width * scale.x,
        height: rect.height * scale.y,
      },
    };
  }

  async probe(el: ElementToken, want: ElementProbeRequest): Promise<ElementProbeResult> {
    const view = await this.screen.read(this.refs, {
      maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS,
      prune: false,
    });
    const matches = this.matchesIn(view, el.query);
    if ("kind" in matches && matches.kind === "refusal") return matches;
    const list = matches as NativeMatch[];
    const reading: ElementReading = { kind: "reading" };
    const out = reading as { -readonly [K in keyof ElementReading]: ElementReading[K] };
    if (want.matches) out.matches = list.length;
    if (list.length !== 1) {
      if (this.wantsElementFields(want)) {
        out.failures = { element: `the query matched ${list.length} elements` };
      }
      return out;
    }
    const only = list[0]!;
    this.fillReading(out, only, view.rawNodes.get(only.ref), want);
    return out;
  }

  async count(query: ElementQuery): Promise<ElementCountResult> {
    const view = await this.screen.read(this.refs, {
      maxAgeMs: DESKTOP_ACTION_MAX_AGE_MS,
      prune: false,
    });
    const matches = this.matchesIn(view, query);
    if ("kind" in matches && matches.kind === "refusal") {
      return matches.reason === "stale-element" || matches.reason === "unaddressable-target"
        ? { kind: "count", n: 0 }
        : matches;
    }
    return { kind: "count", n: (matches as NativeMatch[]).length };
  }

  private wantsElementFields(want: ElementProbeRequest): boolean {
    return Boolean(
      want.visible ??
      want.enabled ??
      want.text ??
      want.value ??
      want.attribute ??
      want.notVisibleReason,
    );
  }

  private fillReading(
    out: { -readonly [K in keyof ElementReading]: ElementReading[K] },
    match: NativeMatch,
    raw: DesktopNode | undefined,
    want: ElementProbeRequest,
  ): void {
    if (want.visible ?? want.notVisibleReason) fillVisibility(out, match, raw, want);
    if (want.enabled) out.enabled = match.node.disabled !== true;
    if (want.text) out.text = match.node.text ?? match.node.name ?? null;
    if (want.value) {
      const val = raw ? shownValue(this.screen.platform, raw) : match.node.value;
      out.value = val ?? null;
    }
    if (want.attribute) {
      out.attribute = DESKTOP_ATTRIBUTES[want.attribute.toLowerCase()]?.(match.node, raw) ?? null;
    }
  }

  private locate(view: DesktopScreenView, query: ElementQuery): NativeMatch | ElementRefusal {
    const matches = this.matchesIn(view, query);
    if ("kind" in matches && matches.kind === "refusal") return matches;
    const list = matches as NativeMatch[];
    if (list.length === 1) return list[0]!;
    if (list.length === 0) {
      return refuse(
        "stale-element",
        `${describeQuery(query)} matched no element in the target window`,
        "Re-run `snapshot` or `find` to inspect the current window.",
        query.kind === "ref" ? query.ref : undefined,
      );
    }
    return refuse(
      "unaddressable-target",
      `${describeQuery(query)} matched ${list.length} elements in the target window`,
      'Narrow the query with `[identifier="..."]` or `role=<role>[name="<label>"]`, then re-run `snapshot`.',
      query.kind === "ref" ? query.ref : undefined,
    );
  }

  private matchesIn(view: DesktopScreenView, query: ElementQuery): NativeMatch[] | ElementRefusal {
    if (query.kind === "ref") {
      const recipe = this.recipeFor(query.ref, view);
      if (!recipe) {
        return refuse(
          "no-such-element",
          `ref "${query.ref}" is not in this session's registry`,
          "Run `snapshot` or `find` to mint refs for the current window.",
          query.ref,
        );
      }
      return resolveRecipe(view, recipe);
    }
    const raw = query.kind === "selector" ? query.selector : query.expression;
    return matchNativeQuery(view, parseNativeQuery(raw));
  }

  private recipeFor(ref: string, view: DesktopScreenView): NativeRefRecipe | undefined {
    const live = view.recipes.get(ref);
    if (live) return live;
    const stored = this.refs.locatorOf(ref);
    if (!stored) return undefined;
    return {
      role: stored.role,
      name: stored.name,
      testId: stored.testId,
      testIdAttr: stored.testIdAttr,
      path: stored.nativePath ?? "",
      frameId: stored.frameId,
      bounds: null,
      ...(stored.cut ? { cut: true } : {}),
    };
  }
}
