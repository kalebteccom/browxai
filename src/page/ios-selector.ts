// The ios-app engine's target parser — the agent-facing `selector` vocabulary
// turned into a predicate over hierarchy nodes.
//
// It reads the SAME four shapes `buildSelectorHint` emits, so a hint an agent
// copies out of `find` resolves through `click` unchanged:
//
//   [accessibilityIdentifier="checkout-submit"]   tier 1 — the identifier
//   role=button[name="Pay now"]                   tier 2 — role and label
//   role=button                                   tier 5 — role only
//   checkout-submit                               bare — identifier, else label
//
// Two aliases are accepted because they are what the surrounding ecosystem
// writes: `~checkout-submit` is Appium's accessibility-id shorthand (RFC 0008 §3
// proposes it as browxai's hint form; the attribute-named form ships instead
// because it says WHICH attribute was queried, and both resolve), and
// `[testID="…"]` is what a React Native author calls the prop that compiles to
// the identifier.
//
// A name match is EXACT. `getByRole`'s substring semantics would make
// `[name="Pay"]` match "Pay now" and "Payment method" alike, and on a surface
// whose whole purpose is evidence, an action against the wrong element is worse
// than a failed action. The substring form is available as a `find` query, which
// ranks rather than acts.

import type { NativeNode } from "../engine/native-types.js";
import { IOS_SECURE_VALUE, isSecureIosNode, roleForType, type IosTree } from "./ios-hierarchy.js";
import {
  matchShownRef,
  resolveRecipe,
  storedRecipe,
  unquoteSelectorValue,
  type NativeMatch,
} from "./native-query.js";
import type { RefRegistry } from "./refs.js";

/** A predicate over one hierarchy node, plus the human-readable form of the
 *  query that built it — the refusal text names the latter. */
export interface NativeMatcher {
  readonly describe: string;
  matches(node: NativeNode): boolean;
}

/** The selector did not parse into anything this engine can query. */
export class UnparseableSelectorError extends Error {
  constructor(selector: string) {
    super(
      `unaddressable-target: "${selector}" is not a selector the ios-app engine can query. ` +
        'Use [accessibilityIdentifier="…"] (the testID), role=<role>[name="…"], role=<role>, or a ' +
        "bare string matched against the identifier then the label.",
    );
    this.name = "UnparseableSelectorError";
  }
}

/** Every element of a fresh `tree` that `ref` can mean, by the rules the other
 *  native engines follow (`resolveRecipe`). `shown` asks for what carries the ref
 *  in this tree itself, for a read of something the caller just listed. Undefined
 *  when the registry does not hold the ref. */
export function matchIosRef(
  tree: IosTree,
  refs: RefRegistry,
  ref: string,
  shown = false,
): NativeNode[] | undefined {
  const nodesOf = (found: NativeMatch[]): NativeNode[] => found.map((m) => tree.nodes.get(m.node)!);
  if (shown) return nodesOf(matchShownRef(tree, ref));
  const stored = refs.locatorOf(ref);
  const recipe = tree.recipes.get(ref) ?? (stored && storedRecipe(stored));
  if (!recipe) return undefined;
  const found = resolveRecipe(tree, recipe);
  if (recipe.cut) return nodesOf(found);
  // Another label under the same identifier can be another row of a list. Without an
  // identifier, Android lets a retyped field through under its new name. Here the text
  // is the value, so a field with another label at the same place is another field.
  const nameOf = (name: string | undefined): string => (name ?? "").trim();
  return nodesOf(found.filter((m) => nameOf(m.node.name) === nameOf(recipe.name)));
}

const ATTRIBUTE = /^\[\s*([A-Za-z][\w-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\]\s]+))\s*\]$/;
const ROLE_WITH_NAME = /^role=([\w-]+)\[name=(?:"((?:\\.|[^"\\])*)"|'([^']*)')\]$/;
const ROLE_ONLY = /^role=([\w-]+)$/;

/** Attribute names that all mean "the accessibility identifier". */
const IDENTIFIER_ATTRS = new Set(["accessibilityidentifier", "identifier", "testid"]);

function quotedValue(body: string | undefined): string | undefined {
  return body === undefined ? undefined : unquoteSelectorValue(body);
}

export function parseNativeSelector(selector: string): NativeMatcher {
  const raw = selector.trim();
  if (!raw) throw new UnparseableSelectorError(selector);

  if (raw.startsWith("~")) return identifierMatcher(raw.slice(1));

  const attribute = ATTRIBUTE.exec(raw);
  if (attribute) {
    return attributeMatcher(
      attribute[1]!.toLowerCase(),
      quotedValue(attribute[2]) ?? attribute[3] ?? attribute[4] ?? "",
      raw,
      selector,
    );
  }

  const roleName = ROLE_WITH_NAME.exec(raw);
  if (roleName) {
    const role = roleName[1]!;
    const name = quotedValue(roleName[2]) ?? roleName[3] ?? "";
    return {
      describe: raw,
      matches: (n) => roleForType(n.type) === role && n.label === name,
    };
  }

  const roleOnly = ROLE_ONLY.exec(raw);
  if (roleOnly) {
    const role = roleOnly[1]!;
    return { describe: raw, matches: (n) => roleForType(n.type) === role };
  }

  // A bare string. The identifier first, because that is the tier-1 selector and
  // an app that labels an element and identifies it differently means the
  // identifier.
  return {
    describe: raw,
    matches: (n) => n.identifier === raw || (n.identifier === undefined && n.label === raw),
  };
}

/** `[attr="value"]`. `name` is the ACCESSIBLE NAME everywhere else in browxai, so
 *  it is the label here too — never a second spelling of the identifier. */
function attributeMatcher(
  attr: string,
  value: string,
  describe: string,
  original: string,
): NativeMatcher {
  if (IDENTIFIER_ATTRS.has(attr)) return identifierMatcher(value);
  if (attr === "label" || attr === "name") return labelMatcher(value);
  if (attr === "value") {
    return {
      describe,
      matches: (n) => (isSecureIosNode(n) ? IOS_SECURE_VALUE : n.value) === value,
    };
  }
  if (attr === "type") return { describe, matches: (n) => n.type === value };
  throw new UnparseableSelectorError(original);
}

function identifierMatcher(value: string): NativeMatcher {
  return {
    describe: `[accessibilityIdentifier=${JSON.stringify(value)}]`,
    matches: (n) => n.identifier === value,
  };
}

function labelMatcher(value: string): NativeMatcher {
  return { describe: `[label=${JSON.stringify(value)}]`, matches: (n) => n.label === value };
}
