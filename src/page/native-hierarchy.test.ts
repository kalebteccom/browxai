// The native hierarchy walker, and the selector model that decides whether this
// engine is trustworthy.
//
// The fixtures are REAL `uiautomator dump` output shapes, including the
// React-Native rendering that makes a class-only role mapping wrong (a
// `Pressable` is a bare `android.view.ViewGroup` with `clickable="true"`).

import { describe, it, expect } from "vitest";
import { RefRegistry } from "./refs.js";
import {
  composeNativeTree,
  decodeEntities,
  hierarchyDigest,
  MAX_NATIVE_HIERARCHY_DEPTH,
  MAX_NATIVE_HIERARCHY_NODES,
  NativeHierarchyParseError,
  nameFor,
  parseBounds,
  parseHierarchy,
  roleFor,
  testIdFor,
  type NativeNode,
} from "./native-hierarchy.js";
import { walk } from "./a11y-types.js";

/** Build a dump document from node XML, with the header UiAutomator emits. */
function dump(inner: string): string {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${inner}</hierarchy>`;
}

const ATTRS =
  'index="0" text="" resource-id="" class="android.view.View" package="com.acme.app" ' +
  'content-desc="" checkable="false" checked="false" clickable="false" enabled="true" ' +
  'focusable="false" focused="false" scrollable="false" long-clickable="false" ' +
  'password="false" selected="false" bounds="[0,0][100,100]"';

function node(overrides: Record<string, string> = {}, children = ""): string {
  const merged = Object.entries(overrides).reduce(
    (acc, [k, v]) => acc.replace(new RegExp(`${k}="[^"]*"`), `${k}="${v}"`),
    ATTRS,
  );
  return children ? `<node ${merged}>${children}</node>` : `<node ${merged} />`;
}

describe("parseHierarchy", () => {
  it("keeps every top-level window rather than dropping all but the first", () => {
    // Android 12+ reports the app, the status bar and the navigation bar as
    // three roots. Dropping two of them loses the system UI an agent may need to
    // dismiss a permission dialog.
    const roots = parseHierarchy(dump(node({ text: "app" }) + node({ text: "statusbar" })));
    expect(roots).toHaveLength(2);
  });

  it("decodes escaped label text", () => {
    // A button reading `Save & Close` arrives as `Save &amp; Close`; matching on
    // the raw string would silently never find it.
    const roots = parseHierarchy(dump(node({ text: "Save &amp; Close &lt;3" })));
    expect(roots[0]!.text).toBe("Save & Close <3");
  });

  it("refuses a document that is not a hierarchy dump", () => {
    expect(() => parseHierarchy("ERROR: could not get idle state.")).toThrow(
      NativeHierarchyParseError,
    );
  });
});

describe("decodeEntities / parseBounds", () => {
  it.each([
    ["decodes numeric references in both bases", () => decodeEntities("&#65;&#x42;"), "AB"],
    [
      "leaves an unknown entity alone rather than eating it",
      () => decodeEntities("&nope;"),
      "&nope;",
    ],
    [
      "parses bounds into an x/y/width/height rect",
      () => parseBounds("[10,20][110,220]"),
      { x: 10, y: 20, width: 100, height: 200 },
    ],
    // "no box" and "a zero-sized box at the origin" are different facts and only
    // one of them is tappable.
    ["returns null for absent bounds instead of a zero rect", () => parseBounds(""), null],
  ])("decodeEntities / parseBounds %s", (_name, run, expected) => {
    expect(run()).toEqual(expected);
  });
});

describe("roleFor", () => {
  const n = (over: Partial<NativeNode>): NativeNode => ({
    className: "android.view.View",
    packageName: "com.acme.app",
    text: "",
    contentDesc: "",
    resourceId: "",
    bounds: null,
    index: 0,
    clickable: false,
    longClickable: false,
    checkable: false,
    checked: false,
    enabled: true,
    focusable: false,
    focused: false,
    scrollable: false,
    selected: false,
    password: false,
    children: [],
    ...over,
  });

  // The RN rows: `Pressable` / `TouchableOpacity` render as a bare ViewGroup with
  // clickable="true" and no Button class anywhere. A class-only mapping reports
  // the app's entire tap surface as `group`, and `find` then ranks real buttons
  // below inert containers.
  it.each([
    [
      "maps a vendor subclass like its base",
      { className: "androidx.appcompat.widget.AppCompatEditText" },
      "textbox",
    ],
    [
      "reports a clickable React Native ViewGroup as a button",
      { className: "android.view.ViewGroup", clickable: true },
      "button",
    ],
    ["reports a plain ViewGroup as a group", { className: "android.view.ViewGroup" }, "group"],
  ] as Array<[string, Partial<NativeNode>, string]>)("roleFor %s", (_name, over, role) => {
    expect(roleFor(n(over))).toBe(role);
  });
});

describe("nameFor", () => {
  const base: NativeNode = parseHierarchy(dump(node()))[0]!;

  // Android reports a secure field's `text` as the typed characters on some OEM
  // keyboards. Using it as the accessible name would put the value in the
  // snapshot, the ref hash and the evidence log.
  it.each([
    [
      "prefers the accessibility label over the rendered text",
      { contentDesc: "Submit order", text: "Submit" },
      "Submit order",
    ],
    ["falls back to the rendered text", { text: "Submit" }, "Submit"],
    [
      "never names a password field after its own contents",
      { password: true, text: "hunter2" },
      undefined,
    ],
  ] as Array<[string, Partial<NativeNode>, string | undefined]>)(
    "nameFor %s",
    (_name, over, expected) => {
      expect(nameFor({ ...base, ...over })).toBe(expected);
    },
  );
});

describe("testIdFor", () => {
  const base: NativeNode = parseHierarchy(dump(node()))[0]!;

  // `android:id/content` is on every screen of every app. Anchoring identity to
  // it would make refs collide across unrelated screens.
  it.each([
    [
      "strips the package qualifier React Native adds",
      "com.acme.app:id/checkout-submit",
      { testId: "checkout-submit", testIdAttr: "resource-id" },
    ],
    ["ignores the platform's own furniture", "android:id/content", undefined],
  ])("testIdFor %s", (_name, resourceId, expected) => {
    expect(testIdFor({ ...base, resourceId })).toEqual(expected);
  });
});

describe("the selector model — a testID-anchored ref survives a layout change", () => {
  // THE TEST RFC 0008 §3 EXISTS FOR. The trial rejected a competing tool because
  // its positional refs broke under layout change and it misreported tapping the
  // wrong element twice. `elementKey` hashes the structural path, so a moved node
  // would normally mint a NEW ref. The native rule passes an empty path when a
  // testID is present, so identity rests on type + label + testID.

  const before = dump(
    node(
      { class: "android.widget.FrameLayout" },
      node({
        class: "android.widget.Button",
        "resource-id": "com.acme.app:id/checkout-submit",
        "content-desc": "Place order",
        clickable: "true",
      }),
    ),
  );

  // The same button, two levels deeper and after a newly inserted sibling — the
  // layout change that broke the competing tool.
  const after = dump(
    node(
      { class: "android.widget.FrameLayout" },
      node(
        { class: "android.widget.LinearLayout" },
        node({ class: "android.widget.TextView", text: "Banner" }) +
          node(
            { class: "android.view.ViewGroup", clickable: "true" },
            node({
              class: "android.widget.Button",
              "resource-id": "com.acme.app:id/checkout-submit",
              "content-desc": "Place order",
              clickable: "true",
            }),
          ),
      ),
    ),
  );

  function refOfSubmit(xml: string, refs: RefRegistry): string {
    const { root } = composeNativeTree(parseHierarchy(xml), refs);
    for (const { node: n } of walk(root)) {
      if (n.testId === "checkout-submit") return n.ref;
    }
    throw new Error("the submit button was not composed into the tree");
  }

  it("holds the ref across a move when the node carries a testID", () => {
    const refs = new RefRegistry();
    const first = refOfSubmit(before, refs);
    const second = refOfSubmit(after, refs);
    expect(second, "a testID-anchored ref must survive the node moving").toBe(first);
  });

  it("mints a fresh ref when the node has no testID, which is the honest status", () => {
    // Without a testID the full path key applies and the ref is snapshot-local.
    // Claiming stability for an unlabelled element is the failure mode, not the
    // fresh ref.
    const refs = new RefRegistry();
    const unlabelledBefore = dump(
      node(
        { class: "android.widget.FrameLayout" },
        node({ class: "android.widget.Button", "content-desc": "Go" }),
      ),
    );
    const unlabelledAfter = dump(
      node(
        { class: "android.widget.FrameLayout" },
        node(
          { class: "android.widget.LinearLayout" },
          node({ class: "android.widget.Button", "content-desc": "Go" }),
        ),
      ),
    );
    const a = composeNativeTree(parseHierarchy(unlabelledBefore), refs);
    const b = composeNativeTree(parseHierarchy(unlabelledAfter), refs);
    const findGo = (t: typeof a): string => {
      for (const { node: n } of walk(t.root)) if (n.name === "Go") return n.ref;
      throw new Error("not found");
    };
    expect(findGo(b)).not.toBe(findGo(a));
  });

  it("namespaces refs by window so two windows with identical markup do not collide", () => {
    const refs = new RefRegistry();
    const xml = dump(node({ class: "android.widget.Button", "resource-id": "com.acme.app:id/x" }));
    const a = composeNativeTree(parseHierarchy(xml), refs, { frameId: "w1" });
    const b = composeNativeTree(parseHierarchy(xml), refs, { frameId: "w2" });
    expect(a.root.ref).not.toBe(b.root.ref);
  });
});

describe("composeNativeTree", () => {
  it("records a recipe per ref so an action can re-resolve it", () => {
    const { root, recipes } = composeNativeTree(
      parseHierarchy(
        dump(node({ class: "android.widget.Button", "resource-id": "com.acme.app:id/go" })),
      ),
      new RefRegistry(),
    );
    const recipe = recipes.get(root.ref)!;
    expect(recipe.testId).toBe("go");
    expect(recipe.path).toBe("button");
  });

  it("carries disabled and checked state through", () => {
    const { root } = composeNativeTree(
      parseHierarchy(
        dump(
          node({
            class: "android.widget.CheckBox",
            enabled: "false",
            checkable: "true",
            checked: "true",
          }),
        ),
      ),
      new RefRegistry(),
    );
    expect(root.disabled).toBe(true);
    expect(root.checked).toBe(true);
  });

  it("prunes layout scaffolding but keeps a container whose descendants matter", () => {
    const xml = dump(
      node(
        { class: "android.widget.FrameLayout" },
        node(
          { class: "android.widget.LinearLayout" },
          node({ class: "android.widget.Button", "content-desc": "Deep" }),
        ) + node({ class: "android.widget.LinearLayout" }),
      ),
    );
    const { root } = composeNativeTree(parseHierarchy(xml), new RefRegistry(), { prune: true });
    const names = [...walk(root)].map((w) => w.node.name).filter(Boolean);
    expect(names).toContain("Deep");
    // The empty sibling container is gone; the one on the path to "Deep" is not.
    expect(root.children).toHaveLength(1);
  });

  it("never puts a password field's contents in the tree", () => {
    const { root } = composeNativeTree(
      parseHierarchy(
        dump(node({ class: "android.widget.EditText", password: "true", text: "hunter2" })),
      ),
      new RefRegistry(),
    );
    expect(JSON.stringify(root)).not.toContain("hunter2");
  });
});

describe("hierarchyDigest", () => {
  it("changes when the tree changes and holds when it does not", () => {
    const a = parseHierarchy(dump(node({ text: "one" })));
    const b = parseHierarchy(dump(node({ text: "one" })));
    const c = parseHierarchy(dump(node({ text: "two" })));
    expect(hierarchyDigest(a)).toBe(hierarchyDigest(b));
    expect(hierarchyDigest(a)).not.toBe(hierarchyDigest(c));
  });
});

describe("dialog role heuristics", () => {
  it("maps a /parentPanel resource id to alertdialog", () => {
    const xml = dump(
      node(
        { class: "android.widget.FrameLayout" },
        node(
          {
            class: "android.widget.LinearLayout",
            "resource-id": "android:id/parentPanel",
            "content-desc": "Delete item?",
          },
          node({ class: "android.widget.Button", text: "OK", clickable: "true" }),
        ),
      ),
    );
    const { root } = composeNativeTree(parseHierarchy(xml), new RefRegistry());
    const alert = [...walk(root)].find((w) => w.node.role === "alertdialog")?.node;
    expect(alert).toBeDefined();
    expect(alert!.name).toBe("Delete item?");
  });

  it("maps a top-level root whose package differs from appPackage to dialog", () => {
    const xml = dump(
      node({ class: "android.widget.FrameLayout", package: "com.acme.app" }) +
        node({
          class: "android.widget.FrameLayout",
          package: "com.google.android.permissioncontroller",
          "content-desc": "Allow notifications",
        }),
    );
    const { root } = composeNativeTree(parseHierarchy(xml), new RefRegistry(), {
      appPackage: "com.acme.app",
    });
    expect(root.children[0]!.role).toBe("group");
    expect(root.children[1]!.role).toBe("dialog");
    expect(root.children[1]!.name).toBe("Allow notifications");
  });

  it("does not reclassify a nested child with a foreign package as a dialog root", () => {
    const xml = dump(
      node(
        { class: "android.widget.FrameLayout", package: "com.acme.app" },
        node({
          class: "android.widget.LinearLayout",
          package: "com.google.android.gms",
          "content-desc": "Embedded view",
        }),
      ),
    );
    const { root } = composeNativeTree(parseHierarchy(xml), new RefRegistry(), {
      appPackage: "com.acme.app",
    });
    expect(root.role).toBe("group");
    expect(root.children[0]!.role).toBe("group");
  });
});

describe("linear XML scanner and bounds", () => {
  it("handles large unclosed tag runs quickly in linear time", () => {
    const input = "<hierarchy>" + "<a ".repeat(50_000);
    const start = performance.now();
    expect(parseHierarchy(input)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("ignores > inside quoted attribute values and skips prototype keys", () => {
    // prettier-ignore
    const xml = dump(
      node({
        class: "android.widget.Button",
        text: "A > B",
        constructor: "ignored",
        // Computed, so it is an own key and not the prototype.
        ["__proto__"]: "ignored",
      }),
    );
    const roots = parseHierarchy(xml);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.text).toBe("A > B");
  });

  it("rejects dumps exceeding node count or nesting depth limits", () => {
    const many = dump("<node/>".repeat(MAX_NATIVE_HIERARCHY_NODES + 1));
    expect(() => parseHierarchy(many)).toThrow(/node count exceeds maximum/);

    const deep = dump(
      "<node>".repeat(MAX_NATIVE_HIERARCHY_DEPTH + 1) +
        "</node>".repeat(MAX_NATIVE_HIERARCHY_DEPTH + 1),
    );
    expect(() => parseHierarchy(deep)).toThrow(/nesting depth exceeds maximum/);
  });

  it("ignores surrogate and out-of-range numeric XML entities", () => {
    expect(decodeEntities("&#xD800;")).toBe("&#xD800;");
    expect(decodeEntities("&#x110000;")).toBe("&#x110000;");
    expect(decodeEntities("&#65;")).toBe("A");
    expect(decodeEntities("&constructor;")).toBe("&constructor;");
  });

  it("indexes large flat sibling lists in linear time", () => {
    const children = Array.from({ length: 5_000 }, (_, i) =>
      node({ class: "android.widget.Button", text: `b${i}` }),
    ).join("");
    const xml = dump(node({ class: "android.widget.LinearLayout" }, children));
    // CPU time: on a busy CI host the wall clock also counts the other processes.
    const start = process.cpuUsage();
    const { root, recipes } = composeNativeTree(parseHierarchy(xml), new RefRegistry());
    expect(root.children).toHaveLength(5_000);
    const first = recipes.get(root.children[0]!.ref)!;
    const last = recipes.get(root.children[4_999]!.ref)!;
    expect(first.path.endsWith("/button[1]")).toBe(true);
    expect(last.path.endsWith("/button[5000]")).toBe(true);
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1_000).toBeLessThan(2_000);
  });
});
