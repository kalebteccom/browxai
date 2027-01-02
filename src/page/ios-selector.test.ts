// The ios-app target parser. The contract that matters: a hint `find` hands the
// agent must resolve through `click` unchanged, so the shapes `buildSelectorHint`
// emits are the shapes parsed here.

import { describe, it, expect } from "vitest";
import type { NativeNode } from "../engine/native-types.js";
import { composeIosTree } from "./ios-hierarchy.js";
import { matchIosRef, parseNativeSelector, UnparseableSelectorError } from "./ios-selector.js";
import { RefRegistry } from "./refs.js";

function node(partial: Partial<NativeNode> & { type: string }): NativeNode {
  return {
    enabled: true,
    visible: true,
    rect: { x: 0, y: 0, width: 1, height: 1 },
    children: [],
    ...partial,
  };
}

const SUBMIT = node({ type: "Button", identifier: "checkout-submit", label: "Pay now" });
const FIELD = node({ type: "TextField", label: "Card number", value: "4242" });

describe("parseNativeSelector", () => {
  it("resolves the tier-1 hint `buildSelectorHint` emits for an identified element", () => {
    // The round trip: `A11yNode.testIdAttr` is `accessibilityIdentifier`, so the
    // hint reads `[accessibilityIdentifier="checkout-submit"]` and comes back here.
    const m = parseNativeSelector('[accessibilityIdentifier="checkout-submit"]');
    expect(m.matches(SUBMIT)).toBe(true);
    expect(m.matches(FIELD)).toBe(false);
  });

  it("accepts the ecosystem's two other spellings of the same thing", () => {
    for (const spelling of [
      '[testID="checkout-submit"]',
      '[identifier="checkout-submit"]',
      "~checkout-submit",
    ]) {
      expect(parseNativeSelector(spelling).matches(SUBMIT), spelling).toBe(true);
    }
  });

  it("resolves the tier-2 role-and-name hint", () => {
    expect(parseNativeSelector('role=button[name="Pay now"]').matches(SUBMIT)).toBe(true);
    expect(parseNativeSelector('role=textbox[name="Pay now"]').matches(SUBMIT)).toBe(false);
  });

  it("matches a name EXACTLY — a substring match would act on the wrong element", () => {
    // `getByRole`'s substring semantics would make `[name="Pay"]` match "Pay now"
    // and "Payment method" alike.
    expect(parseNativeSelector('role=button[name="Pay"]').matches(SUBMIT)).toBe(false);
  });

  it("reads `name` as the accessible name, never as a second spelling of the identifier", () => {
    expect(parseNativeSelector('[name="Pay now"]').matches(SUBMIT)).toBe(true);
    expect(parseNativeSelector('[name="checkout-submit"]').matches(SUBMIT)).toBe(false);
  });

  it("reads the escapes in a quoted value", () => {
    const label = 'Say "hi" in C:\\temp';
    const quoted = JSON.stringify(label);
    const button = node({ type: "Button", label, identifier: label });
    expect(parseNativeSelector(`role=button[name=${quoted}]`).matches(button)).toBe(true);
    expect(parseNativeSelector(`[accessibilityIdentifier=${quoted}]`).matches(button)).toBe(true);
  });

  it("resolves the tier-5 role-only hint", () => {
    expect(parseNativeSelector("role=button").matches(SUBMIT)).toBe(true);
    expect(parseNativeSelector("role=button").matches(FIELD)).toBe(false);
  });

  it("reads value and the raw XCUITest type", () => {
    expect(parseNativeSelector('[value="4242"]').matches(FIELD)).toBe(true);
    expect(parseNativeSelector("[type=TextField]").matches(FIELD)).toBe(true);
    expect(parseNativeSelector("[type=TextField]").matches(SUBMIT)).toBe(false);
  });

  it("takes a bare string as the identifier first, the label second", () => {
    expect(parseNativeSelector("checkout-submit").matches(SUBMIT)).toBe(true);
    expect(parseNativeSelector("Card number").matches(FIELD)).toBe(true);
    // An identified element is NOT matched by its label as a bare string: the
    // identifier is the addressable handle and a bare label would be a second,
    // looser one.
    expect(parseNativeSelector("Pay now").matches(SUBMIT)).toBe(false);
  });

  it("refuses an attribute it cannot query, naming the forms it can", () => {
    expect(() => parseNativeSelector("[colour=red]")).toThrow(UnparseableSelectorError);
    expect(() => parseNativeSelector("   ")).toThrow(/unaddressable-target/);
    expect(() => parseNativeSelector("[colour=red]")).toThrow(/accessibilityIdentifier/);
  });
});

describe("matchIosRef", () => {
  type Row = Partial<NativeNode>;

  /** Read `before`, take the ref of its `nth` row, and give what that ref finds in
   *  each later screen. */
  function track(before: Row[], nth = 0) {
    const refs = new RefRegistry();
    const read = (rows: Row[]) =>
      composeIosTree(
        node({ type: "Application", children: rows.map((r) => node({ type: "Button", ...r })) }),
        refs,
      );
    const ref = read(before).root.children[nth]!.ref;
    return (rows: Row[]): NativeNode[] => matchIosRef(read(rows), refs, ref)!;
  }
  const labels = (...names: string[]): Row[] => names.map((label) => ({ label }));

  it("returns every namesake, also when a list refilled", () => {
    const rows = labels("Delete", "Delete", "Delete");
    expect(track(rows, 1)(rows)).toHaveLength(3);
  });

  it("does not take the namesake that is left", () => {
    expect(track(labels("Delete", "Delete"), 1)(labels("Delete"))).toEqual([]);
    expect(track(labels("Delete", "Delete"), 0)(labels("Delete"))).toEqual([]);
  });

  it("holds a lone element to its place once its label was shared", () => {
    const refs = new RefRegistry();
    const read = (rows: Row[]) =>
      composeIosTree(
        node({ type: "Application", children: rows.map((r) => node({ type: "Button", ...r })) }),
        refs,
      );
    read(labels("Delete", "Delete"));
    const ref = read(labels("Delete", "Keep")).root.children[0]!.ref;
    expect(matchIosRef(read(labels("Delete", "Other")), refs, ref)).toHaveLength(1);
    expect(matchIosRef(read(labels("Other", "Delete")), refs, ref)).toEqual([]);
  });

  it("follows a label of its own, and no other label at the old place", () => {
    const find = track(labels("Save", "Cancel"), 1);
    expect(find(labels("Cancel", "Save", "Help")).map((n) => n.label)).toEqual(["Cancel"]);
    expect(find(labels("Save", "Delete"))).toEqual([]);
  });

  it("does not take another row that shares the identifier", () => {
    const row = (label: string): Row => ({ type: "Cell", identifier: "row", label });
    const find = track([row("Milk"), row("Eggs")], 1);
    expect(find([row("Bread"), row("Eggs")]).map((n) => n.label)).toEqual(["Eggs"]);
    expect(find([row("Milk")])).toEqual([]);
  });

  it("ends the ref of an identified element when its label changed", () => {
    const cart = (label: string): Row => ({ identifier: "cart", label });
    expect(track([cart("Cart (1)")])([cart("Cart (2)")])).toEqual([]);
  });

  it("finds a field by its label while its value changes, and no other field", () => {
    const field = (label: string | undefined, value: string): Row => ({
      type: "TextField",
      label,
      value,
    });
    expect(track([field("Name", "Ann")])([field("Name", "Bob")])).toHaveLength(1);
    expect(track([field(undefined, "Ann")])([field(undefined, "Bob")])).toHaveLength(1);
    expect(track([field("Name", "Ann")])([field("Phone", "1")])).toEqual([]);
    const unnamed = [1, 2, 3].map(() => field(undefined, ""));
    expect(track(unnamed, 1)(unnamed)).toHaveLength(1);
    expect(track(unnamed, 1)(unnamed.slice(1))).toEqual([]);
  });

  it("gives the element shown with the ref for a read of a listed one", () => {
    const refs = new RefRegistry();
    const rows = labels("Delete", "Delete").map((r) => node({ type: "Button", ...r }));
    const tree = composeIosTree(node({ type: "Application", children: rows }), refs);
    expect(matchIosRef(tree, refs, tree.root.children[1]!.ref, true)).toEqual([rows[1]]);
  });

  it("knows no ref the registry does not hold", () => {
    const refs = new RefRegistry();
    expect(
      matchIosRef(composeIosTree(node({ type: "Application" }), refs), refs, "e9"),
    ).toBeUndefined();
  });
});
