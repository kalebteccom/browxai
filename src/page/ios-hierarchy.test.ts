// The selector model, pinned. RFC 0008 §3 exists because a competing tool was
// rejected for misreporting taps: its refs were positional, so a layout change
// silently pointed a ref at whatever now occupied the old rectangle, and a tap
// reported against the wrong element poisons the evidence the whole workflow
// produces.
//
// The rule that prevents it is in `nativeElementKey` (`native-hierarchy.ts`): when
// an accessibility identifier is present, the path stays out. These tests
// are what hold it. The load-bearing case is "move a node and assert the ref
// holds"; its mirror, "move a node with no identifier and assert the ref does
// NOT hold", matters just as much, because a scheme where every ref survives
// everything is a scheme that cannot report staleness.

import { describe, it, expect } from "vitest";
import type { NativeNode } from "../engine/native-types.js";
import { RefRegistry } from "./refs.js";
import {
  IOS_IDENTIFIER_ATTR,
  IOS_SECURE_VALUE,
  countAddressable,
  hasFocusedSecureIosNode,
  hasSecureIosNodeAt,
  isSecureIosNode,
  roleForType,
  toA11yTree,
  walkNative,
} from "./ios-hierarchy.js";

function node(partial: Partial<NativeNode> & { type: string }): NativeNode {
  return {
    enabled: true,
    visible: true,
    rect: { x: 0, y: 0, width: 10, height: 10 },
    children: [],
    ...partial,
  };
}

/** A checkout screen: a nav bar, a card field, a submit button carrying a testID,
 *  and a cancel button carrying none. `extraRows` inserts BUTTONS above them,
 *  which is what a layout change that actually moves things looks like — a
 *  dismissible promo banner, a retry control, a new action row. Buttons, because
 *  a structural path segment is indexed per element TYPE: inserting a `StaticText`
 *  would leave every button's path untouched and the test would prove nothing. */
function checkoutScreen(extraRows: number): NativeNode {
  const rows: NativeNode[] = [];
  for (let i = 0; i < extraRows; i++) {
    rows.push(node({ type: "Button", label: `Notice ${i}` }));
  }
  return node({
    type: "Application",
    label: "Checkout",
    children: [
      node({ type: "NavigationBar", label: "Checkout" }),
      ...rows,
      node({ type: "TextField", label: "Card number", value: "4242" }),
      node({ type: "Button", identifier: "checkout-submit", label: "Pay now" }),
      node({ type: "Button", label: "Cancel" }),
    ],
  });
}

function refOf(tree: ReturnType<typeof toA11yTree>, predicate: (n: { name?: string }) => boolean) {
  const stack = [tree];
  while (stack.length) {
    const n = stack.pop()!;
    if (predicate(n)) return n.ref;
    stack.push(...n.children);
  }
  return undefined;
}

describe("the ref survives a layout change when an identifier is present", () => {
  it("keeps the same ref after three rows are inserted above the node", () => {
    // The whole point. One registry, two snapshots of the same screen with the
    // node at a different structural position in each.
    const refs = new RefRegistry();
    const before = toA11yTree(checkoutScreen(0), refs, "app://com.acme.checkout/");
    const after = toA11yTree(checkoutScreen(3), refs, "app://com.acme.checkout/");
    const submitBefore = refOf(before, (n) => n.name === "Pay now");
    const submitAfter = refOf(after, (n) => n.name === "Pay now");
    expect(submitBefore).toBeDefined();
    expect(
      submitAfter,
      "an identified node that moved minted a NEW ref — the path is leaking into the key",
    ).toBe(submitBefore);
  });

  it("mints a NEW ref for a node with no identifier that moved", () => {
    // The honest other half. Without an identifier the ref IS snapshot-local, and
    // a scheme that pretended otherwise would report a stale ref as live.
    const refs = new RefRegistry();
    const before = toA11yTree(checkoutScreen(0), refs, "app://com.acme.checkout/");
    const after = toA11yTree(checkoutScreen(3), refs, "app://com.acme.checkout/");
    expect(refOf(after, (n) => n.name === "Cancel")).not.toBe(
      refOf(before, (n) => n.name === "Cancel"),
    );
  });

  it("gives two elements with the same identifier and different labels different refs", () => {
    // The identifier is the strongest signal, not the only one — an app that
    // reuses one testID across a list still gets distinguishable refs while the
    // labels differ.
    const cell = (label: string) => node({ type: "Cell", label, identifier: "row" });
    const list = node({ type: "Application", children: [cell("Row 1"), cell("Row 2")] });
    const [first, second] = toA11yTree(list, new RefRegistry(), "app://x/").children;
    expect(first!.ref).not.toBe(second!.ref);
  });
});

describe("structural paths", () => {
  it("indexes a segment by element TYPE, so a sibling of another type does not renumber it", () => {
    const withoutBanner = node({
      type: "Application",
      children: [node({ type: "Button", label: "A" }), node({ type: "Button", label: "B" })],
    });
    const withBanner = node({
      type: "Application",
      children: [
        node({ type: "Image", label: "Banner" }),
        node({ type: "Button", label: "A" }),
        node({ type: "Button", label: "B" }),
      ],
    });
    const pathOf = (root: NativeNode, label: string): string =>
      [...walkNative(root)].find((e) => e.node.label === label)!.path;
    expect(pathOf(withoutBanner, "B")).toBe("Application/Button[2]");
    expect(pathOf(withBanner, "B")).toBe("Application/Button[2]");
  });

  it("does not index a type that appears once", () => {
    const tree = node({ type: "Application", children: [node({ type: "Button", label: "A" })] });
    expect([...walkNative(tree)].map((e) => e.path)).toEqual(["Application", "Application/Button"]);
  });
});

describe("the type → role mapping", () => {
  it("falls through to `generic` for a type it does not name, and keeps the raw type", () => {
    expect(roleForType("SomeFutureElementType")).toBe("generic");
    const refs = new RefRegistry();
    const tree = toA11yTree(
      node({ type: "Application", children: [node({ type: "SomeFutureElementType" })] }),
      refs,
      "app://x/",
    );
    expect(tree.children[0]!.role).toBe("generic");
    expect(tree.children[0]!.tag, "the raw XCUITest type must survive the mapping").toBe(
      "SomeFutureElementType",
    );
  });
});

describe("the composed A11yNode tree", () => {
  const refs = new RefRegistry();
  const tree = toA11yTree(checkoutScreen(0), refs, "app://com.acme.checkout/Checkout");

  it("names the root for the screen, not for a URL it does not have", () => {
    expect(tree.role).toBe("WebArea");
    expect(tree.name).toBe("app://com.acme.checkout/Checkout");
  });

  it("carries the identifier as a test attribute that names where it came from", () => {
    const submit = tree.children.find((c) => c.name === "Pay now")!;
    expect(submit.testId).toBe("checkout-submit");
    expect(submit.testIdAttr).toBe(IOS_IDENTIFIER_ATTR);
    // Which is what makes `buildSelectorHint` emit a tier-1 hint naming the
    // attribute it queried rather than a pixel pair.
    expect(IOS_IDENTIFIER_ATTR).toBe("accessibilityIdentifier");
  });

  it("reads label into name and value into value", () => {
    const field = tree.children.find((c) => c.role === "textbox")!;
    expect(field.name).toBe("Card number");
    expect(field.value).toBe("4242");
  });

  it.each([
    {
      name: "uses the placeholder as the value ONLY when there is no value",
      child: node({ type: "TextField", label: "Email", placeholder: "you@example.com" }),
      field: "value" as const,
      expected: "you@example.com",
    },
    {
      name: "reports disabled as a flag rather than dropping the node",
      child: node({ type: "Button", label: "Pay", enabled: false }),
      field: "disabled" as const,
      expected: true,
    },
  ])("$name", ({ child, field, expected }) => {
    const mapped = toA11yTree(
      node({ type: "Application", children: [child] }),
      new RefRegistry(),
      "app://x/",
    );
    expect(mapped.children[0]![field]).toBe(expected);
  });

  it("preserves the hierarchy's shape", () => {
    const refs2 = new RefRegistry();
    const nested = toA11yTree(
      node({
        type: "Application",
        children: [
          node({
            type: "Table",
            children: [
              node({ type: "Cell", children: [node({ type: "StaticText", label: "x" })] }),
            ],
          }),
        ],
      }),
      refs2,
      "app://x/",
    );
    expect(nested.children[0]!.role).toBe("list");
    expect(nested.children[0]!.children[0]!.role).toBe("listitem");
    expect(nested.children[0]!.children[0]!.children[0]!.role).toBe("text");
  });
});

describe("countAddressable", () => {
  it("separates identified from merely labelled, which is the app team's fix list", () => {
    // browxai cannot make an element addressable that the app never labelled.
    // Counting the two tiers apart is what turns "the selector model degraded"
    // into a number someone can act on.
    expect(countAddressable(checkoutScreen(2))).toEqual({
      identified: 1,
      labelled: 6,
      total: 7,
    });
  });
});

describe("dialog and menu role mapping", () => {
  it.each([
    ["Alert", "alertdialog"],
    ["Sheet", "dialog"],
    ["Popover", "dialog"],
    ["Dialog", "dialog"],
    ["Menu", "menu"],
  ] as const)("maps XCUITest %s to %s", (type, expectedRole) => {
    expect(roleForType(type)).toBe(expectedRole);
    const tree = toA11yTree(
      node({
        type: "Application",
        children: [node({ type, label: `${type} title` })],
      }),
      new RefRegistry(),
      "app://com.acme.checkout/",
    );
    expect(tree.children[0]!.role).toBe(expectedRole);
    expect(tree.children[0]!.name).toBe(`${type} title`);
  });
});

describe("SecureTextField value scrubbing and hit-testing", () => {
  it("always scrubs SecureTextField values to <secure>, even with raw value or placeholder", () => {
    const root = node({
      type: "Application",
      children: [
        node({
          type: "SecureTextField",
          label: "Password",
          value: "s3cr3t",
          placeholder: "Enter password",
        }),
        node({
          type: "SecureTextField",
          label: "PIN",
          placeholder: "4-digit PIN",
        }),
        node({
          type: "XCUIElementTypeSecureTextField",
          label: "Passcode",
          value: "9999",
        }),
      ],
    });
    const tree = toA11yTree(root, new RefRegistry(), "app://com.acme.auth/");
    expect(tree.children.map((c) => c.value)).toEqual([
      IOS_SECURE_VALUE,
      IOS_SECURE_VALUE,
      IOS_SECURE_VALUE,
    ]);
    expect(JSON.stringify(tree)).not.toContain("s3cr3t");
    expect(JSON.stringify(tree)).not.toContain("9999");
    expect(isSecureIosNode({ type: "SecureTextField" })).toBe(true);
    expect(isSecureIosNode({ type: "XCUIElementTypeSecureTextField" })).toBe(true);
    expect(isSecureIosNode({ type: "TextField" })).toBe(false);
  });

  it("detects points inside a SecureTextField rect and focused SecureTextField nodes", () => {
    const root = node({
      type: "Application",
      rect: { x: 0, y: 0, width: 393, height: 852 },
      children: [
        node({
          type: "TextField",
          label: "Email",
          focused: true,
          rect: { x: 20, y: 100, width: 350, height: 44 },
        }),
        node({
          type: "SecureTextField",
          label: "Password",
          focused: false,
          rect: { x: 20, y: 200, width: 350, height: 44 },
        }),
        node({
          type: "SecureTextField",
          label: "Collapsed",
          rect: { x: 0, y: 0, width: 0, height: 0 },
        }),
      ],
    });
    expect(hasSecureIosNodeAt(root, { x: 100, y: 220 })).toBe(true);
    expect(hasSecureIosNodeAt(root, { x: 20, y: 200 })).toBe(true);
    expect(hasSecureIosNodeAt(root, { x: 100, y: 120 })).toBe(false);
    expect(hasSecureIosNodeAt(root, { x: 0, y: 0 })).toBe(false);
    expect(hasFocusedSecureIosNode(root)).toBe(false);

    const focusedRoot = node({
      type: "Application",
      children: [node({ type: "SecureTextField", label: "Password", focused: true })],
    });
    expect(hasFocusedSecureIosNode(focusedRoot)).toBe(true);
  });

  it("indexes large flat sibling lists in linear time", () => {
    const children = Array.from({ length: 5_000 }, (_, i) =>
      node({ type: "Button", label: `b${i}` }),
    );
    const root = node({ type: "Application", children });
    const start = performance.now();
    const paths = [...walkNative(root)].map((e) => e.path);
    expect(paths).toHaveLength(5_001);
    expect(paths[1]).toBe("Application/Button[1]");
    expect(paths[5_000]).toBe("Application/Button[5000]");
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
