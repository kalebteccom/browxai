// `IosElementSubstrate` — resolution, measurement and reading of one element on
// the ios-app engine, and the file where RFC 0008 §3's re-resolution rule is
// actually enforced.
//
// EVERY READ TAKES A FRESH HIERARCHY. `bounds`, `probe` and `count` each call
// `driver.hierarchy()` and re-derive the match; nothing is carried between calls.
// `ElementToken` is plain data — the query and its scope — because RFC 0009 P2
// made it so precisely for this: a cached handle is the mechanism by which the
// owner's trial saw a tap reported against the element that had moved into the
// old rectangle.
//
// A REF RE-RESOLVES BY WHAT IT WAS MINTED WITH, as on the other native engines
// (`matchIosRef`): by its identifier when it has one, else by role and label. An
// element with a label of its own is found where it moved to. A label several
// elements share does not say which one was meant, so the ref is refused.
//
// AMBIGUITY REFUSES. The Playwright adapter resolves every tier through `.first()`
// and `element-substrate-types.ts` says so — a shipped behaviour a refactor may
// not flip. A native engine has no such legacy, and RFC 0008 §3 asks for the
// refusal by name: zero or more than one match is structured, and it names the
// query and the count.
//
// Dependency direction (architecture doctrine §1): tool handler → ElementSubstrate
// (the port in `element-substrate-types.ts`) → this implementation → the native
// driver. This file never imports back from the `element-substrate.js` barrel.

import type { NativeNode, IosNativeHandle } from "../engine/native-types.js";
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
import { composeIosTree, IOS_SECURE_VALUE, isSecureIosNode, walkNative } from "./ios-hierarchy.js";
import { matchIosRef, parseNativeSelector, UnparseableSelectorError } from "./ios-selector.js";
import { SHARED_REF_HINT } from "./native-query.js";
import type { RefRegistry } from "./refs.js";

const RESNAP = "Call snapshot() or find() again to re-read the screen and mint fresh refs.";

export class IosElementSubstrate implements ElementSubstrate {
  readonly engine = "ios-app";

  constructor(
    private readonly handle: IosNativeHandle,
    private readonly refs: RefRegistry,
  ) {}

  /** Validate the query and mint the recipe. Touches the device only for a `ref`
   *  the registry does not hold, which needs no device at all — matching the
   *  Playwright adapter, where `resolve` builds a `Locator` and pays for no round
   *  trip. The match COUNT is a `probe` concern. */
  async resolve(query: ElementQuery, scope?: ElementScope): Promise<ElementResolution> {
    if (query.kind === "ref" && !this.refs.has(query.ref)) {
      return {
        kind: "refusal",
        reason: "no-such-element",
        error: `ref "${query.ref}" is not in this session's registry`,
        hint: RESNAP,
        ref: query.ref,
      };
    }
    if (query.kind !== "ref") {
      const text = query.kind === "selector" ? query.selector : query.expression;
      try {
        parseNativeSelector(text);
      } catch (err) {
        return {
          kind: "refusal",
          reason: "unaddressable-target",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return { kind: "element", el: { __brand: "element", query, ...(scope ? { scope } : {}) } };
  }

  async bounds(el: ElementToken): Promise<ElementBoundsResult> {
    const found = await this.matchOne(el.query);
    if ("kind" in found && found.kind === "refusal") return found;
    const node = (found as { node: NativeNode }).node;
    // A zero-area frame is a real answer — an off-screen or collapsed element —
    // and `rect: null` is the port's word for "no rendered box".
    const rect = node.rect;
    return {
      kind: "bounds",
      rect: rect.width === 0 && rect.height === 0 ? null : { ...rect },
    };
  }

  async probe(el: ElementToken, want: ElementProbeRequest): Promise<ElementProbeResult> {
    const tree = await this.handle.driver.hierarchy();
    const hits = this.collect(tree, el.query);
    if ("kind" in hits) return hits;
    // `matches` is the one reading that survives an ambiguous query — it is the
    // answer to "how many", so refusing it would be refusing the question.
    if (want.matches !== undefined && hits.length !== 1) {
      return { kind: "reading", matches: hits.length };
    }
    const node = hits[0];
    if (!node) return this.missing(el.query, 0);
    if (hits.length > 1) return this.missing(el.query, hits.length);
    return readingFor(node, want);
  }

  async count(query: ElementQuery): Promise<ElementCountResult> {
    const tree = await this.handle.driver.hierarchy();
    const hits = this.collect(tree, query);
    if ("kind" in hits) return hits;
    return { kind: "count", n: hits.length };
  }

  /** Exactly one node, or the refusal naming why not. */
  private async matchOne(query: ElementQuery): Promise<{ node: NativeNode } | ElementRefusal> {
    const tree = await this.handle.driver.hierarchy();
    const hits = this.collect(tree, query);
    if ("kind" in hits) return hits;
    if (hits.length !== 1) return this.missing(query, hits.length);
    return { node: hits[0]! };
  }

  /** Every node the query matches in THIS dump, or a refusal when the query
   *  itself cannot be made. Exported behaviour, not a helper detail: the action
   *  substrate calls it through `matchOne` before every dispatch. */
  private collect(tree: NativeNode, query: ElementQuery): NativeNode[] | ElementRefusal {
    if (query.kind === "ref") {
      const known = this.refs.has(query.ref);
      const found =
        known && matchIosRef(composeIosTree(tree, this.refs), this.refs, query.ref, query.shown);
      if (!found) {
        return {
          kind: "refusal",
          reason: "no-such-element",
          error: `ref "${query.ref}" is not in this session's registry`,
          hint: RESNAP,
          ref: query.ref,
        };
      }
      return found;
    }
    const text = query.kind === "selector" ? query.selector : query.expression;
    try {
      const matcher = parseNativeSelector(text);
      return [...walkNative(tree)].filter((e) => matcher.matches(e.node)).map((e) => e.node);
    } catch (err) {
      if (err instanceof UnparseableSelectorError) {
        return { kind: "refusal", reason: "unaddressable-target", error: err.message };
      }
      throw err;
    }
  }

  /** Zero or many. Both are refusals here and both name the count, which is what
   *  lets an agent tell "it went away" from "the query was too loose". */
  private missing(query: ElementQuery, n: number): ElementRefusal {
    const named =
      query.kind === "ref"
        ? `ref "${query.ref}"`
        : `selector "${query.kind === "selector" ? query.selector : query.expression}"`;
    if (n === 0) {
      return {
        kind: "refusal",
        reason: "stale-element",
        error: `${named} matches no element in the current XCUITest hierarchy`,
        hint:
          query.kind === "ref"
            ? `${RESNAP} A ref whose element carries no accessibility identifier is found by its ` +
              "role and label, so it ends when the label changes, or when another element with " +
              "the same label comes or goes. Add a `testID` in the app for a ref that survives that."
            : RESNAP,
        ...(query.kind === "ref" ? { ref: query.ref } : {}),
      };
    }
    return {
      kind: "refusal",
      reason: "unaddressable-target",
      error: `${named} matches ${n} elements — the ios-app engine refuses an ambiguous target rather than acting on the first match`,
      hint:
        query.kind === "ref"
          ? SHARED_REF_HINT
          : "Narrow the query: an accessibility identifier is unique per screen in a " +
            "well-labelled app. Acting on the first of several matches is how a tap gets " +
            "reported against the wrong element, which is the failure RFC 0008 §3 exists to " +
            "prevent.",
      ...(query.kind === "ref" ? { ref: query.ref } : {}),
    };
  }
}

/** One node's state, filtered to what the request asked for. A field the request
 *  did not name is ABSENT — the port's rule, and what lets `find`'s probe pay for
 *  one round trip while the verify family pays for another. */
function readingFor(node: NativeNode, want: ElementProbeRequest): ElementReading {
  return {
    kind: "reading",
    ...(want.matches ? { matches: 1 } : {}),
    ...(want.visible ? { visible: node.visible } : {}),
    ...(want.notVisibleReason && !node.visible
      ? { notVisibleReason: "XCUITest reports the element as not hittable on the current screen" }
      : {}),
    ...(want.enabled ? { enabled: node.enabled } : {}),
    ...(want.text ? { text: node.label ?? null } : {}),
    ...(want.value
      ? {
          value: isSecureIosNode(node)
            ? IOS_SECURE_VALUE
            : (node.value ?? node.placeholder ?? null),
        }
      : {}),
    ...(want.attribute !== undefined ? { attribute: attributeOf(node, want.attribute) } : {}),
  };
}

/** Attribute name → the node field it reads. The names are the PLATFORM's own,
 *  so `verify_attribute({name: "accessibilityIdentifier"})` reads what an iOS
 *  engineer expects it to; the aliases beside each are what a React Native author
 *  and a WebDriver user call the same thing. */
const ATTRIBUTE_READERS: Readonly<Record<string, (n: NativeNode) => string | null>> = {
  accessibilityidentifier: (n) => n.identifier ?? null,
  identifier: (n) => n.identifier ?? null,
  testid: (n) => n.identifier ?? null,
  label: (n) => n.label ?? null,
  name: (n) => n.label ?? null,
  value: (n) => (isSecureIosNode(n) ? IOS_SECURE_VALUE : (n.value ?? null)),
  placeholder: (n) => n.placeholder ?? null,
  placeholdervalue: (n) => n.placeholder ?? null,
  type: (n) => n.type,
  enabled: (n) => String(n.enabled),
  visible: (n) => String(n.visible),
};

/** The named attribute of a node, or null when it carries none. */
function attributeOf(node: NativeNode, name: string): string | null {
  return ATTRIBUTE_READERS[name.toLowerCase()]?.(node) ?? null;
}
