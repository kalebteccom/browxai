// Re-resolving a native ref whose stored record a size cap cut. The other tiers
// of the matcher are covered through the substrates (native-substrates.test.ts).

import { describe, expect, it } from "vitest";
import { node } from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import type { A11yNode } from "./a11y-types.js";
import { composeDesktopTree } from "./desktop-hierarchy.js";
import { buildSelectorHint } from "./find.js";
import { composeNativeTree, parseHierarchy, type NativeRefRecipe } from "./native-hierarchy.js";
import {
  type NativeRecipeView,
  parseNativeQuery,
  resolveRecipe,
  storedRecipe,
} from "./native-query.js";
import { REF_MAX_NAME_CHARS, RefRegistry } from "./refs.js";

const HEAD = "n".repeat(REF_MAX_NAME_CHARS);

/** A flat screen of buttons with the given names. */
function screenOf(names: string[]): NativeRecipeView {
  const recipes = new Map<string, NativeRefRecipe>();
  const children = names.map((name, i): A11yNode => {
    const ref = `e${i + 1}`;
    recipes.set(ref, { role: "button", name, path: `group/button[${i}]`, bounds: null });
    return { ref, role: "button", name, children: [] };
  });
  return { root: { ref: "e0", role: "group", children }, recipes };
}

/** The recipe an element substrate rebuilds from the registry for `name`. */
function cutRecipe(name: string): NativeRefRecipe {
  const refs = new RefRegistry();
  const ref = refs.forKey("k", { role: "button", name, nativePath: "group/button[0]" });
  return storedRecipe(refs.locatorOf(ref)!);
}

describe("resolveRecipe with a cut name", () => {
  it("finds the element by the head of its name after it moved", () => {
    const view = screenOf(["Other", `${HEAD} tail`]);
    const found = resolveRecipe(view, cutRecipe(`${HEAD} tail`));
    expect(found.map((m) => m.ref)).toEqual(["e2"]);
  });

  it("returns every element that shares the head, so the caller refuses", () => {
    const view = screenOf([`${HEAD} one`, `${HEAD} two`]);
    expect(resolveRecipe(view, cutRecipe(`${HEAD} two`))).toHaveLength(2);
  });

  it("does not fall back to whatever stands at the old path", () => {
    expect(resolveRecipe(screenOf(["Delete account"]), cutRecipe(`${HEAD} two`))).toEqual([]);
  });

  it("still compares a short name whole", () => {
    const view = screenOf(["Save as", "Save"]);
    expect(resolveRecipe(view, cutRecipe("Save")).map((m) => m.ref)).toEqual(["e2"]);
  });
});

/** Compose a list of rows that all carry one resource-id. */
function rows(refs: RefRegistry, names: string[]) {
  const xml = names
    .map(
      (name, i) =>
        `<node class="android.widget.Button" package="com.demo" resource-id="com.demo:id/row" ` +
        `text="${name}" clickable="true" enabled="true" bounds="[0,${i * 100}][400,${i * 100 + 90}]" />`,
    )
    .join("");
  return composeNativeTree(parseHierarchy(`<hierarchy rotation="0">${xml}</hierarchy>`), refs);
}

/** The recipe minted for the row called `name`, as the registry gives it back
 *  once that screen is gone. */
function mintedRow(refs: RefRegistry, names: string[], name: string): NativeRefRecipe {
  const tree = rows(refs, names);
  const ref = [...tree.recipes].find(([, r]) => r.name === name)![0];
  return storedRecipe(refs.locatorOf(ref)!);
}

describe("resolveRecipe with a shared test id", () => {
  const resolve = (refs: RefRegistry, recipe: NativeRefRecipe, now: string[]) =>
    resolveRecipe(rows(refs, now), recipe).map((m) => m.node.name);

  it("picks the row by its name", () => {
    const refs = new RefRegistry();
    const recipe = mintedRow(refs, ["Milk", "Eggs"], "Eggs");
    expect(resolve(refs, recipe, ["Bread", "Eggs", "Milk"])).toEqual(["Eggs"]);
  });

  it("does not take another row when one is left", () => {
    const refs = new RefRegistry();
    const recipe = mintedRow(refs, ["Milk", "Eggs"], "Eggs");
    expect(resolve(refs, recipe, ["Milk"])).toEqual([]);
  });

  it("stays shared after a read that saw only that row", () => {
    const refs = new RefRegistry();
    mintedRow(refs, ["Milk", "Eggs"], "Eggs");
    const recipe = mintedRow(refs, ["Eggs"], "Eggs");
    expect(resolve(refs, recipe, ["Milk"])).toEqual([]);
  });

  it("follows an element with its own id through a rename", () => {
    const refs = new RefRegistry();
    const recipe = mintedRow(refs, ["Cart (1)"], "Cart (1)");
    expect(resolve(refs, recipe, ["Cart (2)"])).toEqual(["Cart (2)"]);
  });
});

/** Compose a list of buttons that carry no resource-id. */
function plainRows(refs: RefRegistry, names: string[], cls = "android.widget.Button") {
  const xml = names
    .map(
      (name, i) =>
        `<node class="${cls}" package="com.demo" text="${name}" clickable="true" enabled="true" ` +
        `bounds="[0,${i * 100}][400,${i * 100 + 90}]" />`,
    )
    .join("");
  const root = `<node class="android.widget.FrameLayout" package="com.demo" bounds="[0,0][400,900]">${xml}</node>`;
  return composeNativeTree(parseHierarchy(`<hierarchy rotation="0">${root}</hierarchy>`), refs);
}

/** The same list as a desktop window. */
function desktopRows(refs: RefRegistry, names: string[], identifier?: string) {
  const children = names.map((label) => node({ role: "AXButton", label, identifier }));
  return composeDesktopTree("macos", node({ role: "AXWindow", children }), refs);
}

/** What a substrate resolves `ref` to: the recipe on screen, else the stored one. */
function resolveRef(refs: RefRegistry, view: NativeRecipeView, ref: string): string[] {
  const recipe = view.recipes.get(ref) ?? storedRecipe(refs.locatorOf(ref)!);
  return resolveRecipe(view, recipe).map((m) => m.recipe.path);
}

/** The refs of the elements called `name`, in document order. */
function refsOf(view: NativeRecipeView, name: string): string[] {
  return [...view.recipes].filter(([, r]) => r.name === name).map(([ref]) => ref);
}

/** The stored recipe of the `nth` element called `name`. */
function stored(refs: RefRegistry, tree: NativeRecipeView, name: string, nth = 0): NativeRefRecipe {
  const ref = [...tree.recipes].filter(([, r]) => r.name === name)[nth]![0];
  return storedRecipe(refs.locatorOf(ref)!);
}

describe.each([
  ["android", (refs: RefRegistry, names: string[]) => plainRows(refs, names)],
  ["desktop", (refs: RefRegistry, names: string[]) => desktopRows(refs, names)],
])("resolveRecipe without a test id (%s)", (_engine, compose) => {
  const names = (view: NativeRecipeView, recipe: NativeRefRecipe) =>
    resolveRecipe(view, recipe).map((m) => m.node.name);

  it("does not take the other element of the same name when one is left", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, compose(refs, ["Delete", "Delete"]), "Delete", 1);
    expect(names(compose(refs, ["Delete"]), recipe)).toEqual([]);
  });

  it("remembers the shared name after a read that saw one of them", () => {
    const refs = new RefRegistry();
    compose(refs, ["Delete", "Keep", "Keep"]);
    const recipe = stored(refs, compose(refs, ["Other", "Else", "Keep"]), "Keep");
    expect(recipe.sharedName).toBeDefined();
    expect(names(compose(refs, ["Keep", "Other"]), recipe)).toEqual([]);
  });

  it("returns every namesake while there are several, also when a list refilled", () => {
    const refs = new RefRegistry();
    const rows = ["Delete", "Delete", "Delete", "Delete", "Delete"];
    const second = refsOf(compose(refs, rows), "Delete")[1]!;
    // One row went and another loaded: the tree reads the same as before.
    expect(resolveRef(refs, compose(refs, rows), second)).toHaveLength(5);
  });

  it("counts a shared name that left the whole tree as gone", () => {
    const refs = new RefRegistry();
    const before = refsOf(compose(refs, ["Delete", "Delete"]), "Delete");
    compose(refs, ["Keep"]);
    const after = refsOf(compose(refs, ["Delete", "Delete"]), "Delete");
    expect(after.filter((ref) => before.includes(ref))).toEqual([]);
  });

  it.each([
    ["one is left", ["Delete", "Delete", "Keep"], ["Delete", "Keep", "Keep"]],
    ["a second one came and the first went", ["Delete", "Keep"], ["Delete", "Delete", "Keep"]],
  ])("drops the ref at the same place when %s", (_label, before, between) => {
    const refs = new RefRegistry();
    const first = refsOf(compose(refs, before), "Delete")[0]!;
    compose(refs, between);
    const now = compose(refs, ["Delete", "Keep"]);
    expect(resolveRef(refs, now, first)).toEqual([]);
    expect(resolveRef(refs, now, refsOf(now, "Delete")[0]!)).toHaveLength(1);
  });

  it("does not move a ref to the next of the namesakes that remain", () => {
    const refs = new RefRegistry();
    const first = refsOf(compose(refs, ["Delete", "Delete", "Delete"]), "Delete")[0]!;
    // Two are left: several matches, which the caller refuses.
    expect(resolveRef(refs, compose(refs, ["Delete", "Delete"]), first)).toHaveLength(2);
    expect(resolveRef(refs, compose(refs, ["Delete", "Delete", "Delete"]), first)).not.toHaveLength(
      1,
    );
  });

  it("follows a name of its own to a new place", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, compose(refs, ["Save", "Cancel"]), "Cancel");
    expect(names(compose(refs, ["Cancel", "Save", "Help"]), recipe)).toEqual(["Cancel"]);
  });

  it("does not take a control of another name at the old place", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, compose(refs, ["Archive", "Keep"]), "Archive");
    expect(names(compose(refs, ["Delete", "Keep"]), recipe)).toEqual([]);
  });
});

describe("a shared name missing from a desktop tree", () => {
  const top = (names: string[], windowId = "w1") =>
    node({
      role: "AXWindow",
      windowId,
      children: names.map((label) => node({ role: "AXButton", label, windowId })),
    });
  const both = ["Delete", "Delete"];

  it.each([
    ["the tree was cut at its budget", top([]), { truncated: true }],
    ["the tree is another window's", top([], "w2"), {}],
  ])("keeps the refs when %s", (_label, between, opts) => {
    const refs = new RefRegistry();
    const before = refsOf(composeDesktopTree("macos", top(both), refs), "Delete");
    composeDesktopTree("macos", between, refs, opts);
    expect(refsOf(composeDesktopTree("macos", top(both), refs), "Delete")).toEqual(before);
  });
});

describe("resolveRecipe on a text field named by its text", () => {
  it("still finds the field at its place after its text changed", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, plainRows(refs, ["Ann"], "android.widget.EditText"), "Ann");
    const now = plainRows(refs, ["Bob"], "android.widget.EditText");
    expect(resolveRecipe(now, recipe).map((m) => m.node.name)).toEqual(["Bob"]);
  });

  it("finds the field that was typed into when another had the same text", () => {
    const refs = new RefRegistry();
    const edit = "android.widget.EditText";
    const first = refsOf(plainRows(refs, ["1", "1"], edit), "1")[0]!;
    expect(resolveRef(refs, plainRows(refs, ["5", "1"], edit), first)).toEqual([
      "group/textbox[1]",
    ]);
  });

  const edit = "android.widget.EditText";

  it.each([
    ["a field above it went", ["Ann", "Bob", "Cid"], 1, ["Ann", "Cid"]],
    ["a field above it came", ["Ann", "Bob"], 1, ["Ann", "New", "Bo"]],
    ["a field below it went", ["Ann", "Bob", "Cid"], 0, ["Amy", "Bob"]],
  ])("refuses a retyped field when %s", (_label, before, nth, now) => {
    const refs = new RefRegistry();
    const recipe = stored(refs, plainRows(refs, before, edit), before[nth]!);
    expect(resolveRecipe(plainRows(refs, now, edit), recipe)).toEqual([]);
  });

  it("follows a field that kept its text when another one went", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, plainRows(refs, ["Ann", "Bob"], edit), "Bob");
    expect(resolveRecipe(plainRows(refs, ["Bob"], edit), recipe)).toHaveLength(1);
  });

  it("finds an empty field that was typed into only while no field came or went", () => {
    const refs = new RefRegistry();
    const before = plainRows(refs, ["Ann", ""], edit);
    const ref = [...before.recipes].find(([, r]) => r.role === "textbox" && !r.name)![0];
    const recipe = storedRecipe(refs.locatorOf(ref)!);
    expect(
      resolveRecipe(plainRows(refs, ["Ann", "Bob"], edit), recipe).map((m) => m.node.name),
    ).toEqual(["Bob"]);
    expect(resolveRecipe(plainRows(refs, ["Ann", "New", ""], edit), recipe)).toEqual([]);
  });

  const androidFields = (refs: RefRegistry, count: number) =>
    plainRows(refs, Array<string>(count).fill(""), edit);
  const desktopFields = (refs: RefRegistry, count: number) => {
    const children = Array.from({ length: count }, () => node({ role: "AXTextField", label: "" }));
    return composeDesktopTree("macos", node({ role: "AXWindow", children }), refs);
  };

  it.each([
    ["android", androidFields, 3, 2],
    ["android", androidFields, 2, 3],
    ["desktop", desktopFields, 3, 2],
    ["desktop", desktopFields, 2, 3],
  ])("drops the ref of a field without a name on %s (%#)", (_engine, compose, before, now) => {
    const refs = new RefRegistry();
    const first = compose(refs, before);
    const ref = [...first.recipes].filter(([, r]) => r.role === "textbox")[1]![0];
    expect(resolveRef(refs, compose(refs, before), ref)).toHaveLength(1);
    expect(resolveRef(refs, compose(refs, now), ref)).toEqual([]);
  });

  it("counts a field the pruned tree leaves out", () => {
    const refs = new RefRegistry();
    const field = (attrs: string): string => `<node class="${edit}" package="com.demo" ${attrs} />`;
    const roots = (text: string) =>
      parseHierarchy(
        `<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="com.demo">` +
          `${field(`text="${text}"`)}${field("")}</node></hierarchy>`,
      );
    const pruned = composeNativeTree(roots("Ann"), refs, { prune: true });
    expect([...pruned.recipes.values()].filter((r) => r.role === "textbox")).toHaveLength(1);
    const recipe = stored(refs, pruned, "Ann");
    expect(resolveRecipe(composeNativeTree(roots("Bob"), refs), recipe)).toHaveLength(1);
  });

  it("returns the fields that still have the text while there are several", () => {
    const refs = new RefRegistry();
    const edit = "android.widget.EditText";
    const third = refsOf(plainRows(refs, ["1", "1", "1", "9"], edit), "1")[2]!;
    expect(resolveRef(refs, plainRows(refs, ["1", "1", "9"], edit), third)).toHaveLength(2);
  });
});

describe("resolveRecipe with a shared desktop identifier", () => {
  it("does not take another row when one is left", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, desktopRows(refs, ["Milk", "Eggs"], "row"), "Eggs");
    expect(recipe.sharedId).toBe(true);
    expect(resolveRecipe(desktopRows(refs, ["Milk"], "row"), recipe)).toEqual([]);
  });

  it("follows an element with its own identifier through a rename", () => {
    const refs = new RefRegistry();
    const recipe = stored(refs, desktopRows(refs, ["Cart (1)"], "cart"), "Cart (1)");
    const now = desktopRows(refs, ["Cart (2)"], "cart");
    expect(resolveRecipe(now, recipe).map((m) => m.node.name)).toEqual(["Cart (2)"]);
  });
});

describe("parseNativeQuery reads the hints find returns", () => {
  it("reads a resource-id hint as a test id", () => {
    expect(parseNativeQuery('[resource-id="submit"]')).toEqual({ tier: "testid", value: "submit" });
  });

  it.each(['Say "hi"', "C:\\temp", "two\nlines", "plain"])("round-trips the name %j", (name) => {
    const { hint } = buildSelectorHint({ role: "button", name });
    expect(parseNativeQuery(hint)).toEqual({ tier: "role", role: "button", value: name });
  });
});
