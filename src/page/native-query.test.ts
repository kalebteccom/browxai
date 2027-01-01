// Re-resolving a native ref whose stored record a size cap cut. The other tiers
// of the matcher are covered through the substrates (native-substrates.test.ts).

import { describe, expect, it } from "vitest";
import type { A11yNode } from "./a11y-types.js";
import { composeNativeTree, parseHierarchy, type NativeRefRecipe } from "./native-hierarchy.js";
import { type NativeRecipeView, resolveRecipe } from "./native-query.js";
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
function storedRecipe(name: string): NativeRefRecipe {
  const refs = new RefRegistry();
  const stored = refs.locatorOf(
    refs.forKey("k", { role: "button", name, nativePath: "group/button[0]" }),
  )!;
  return {
    role: stored.role,
    name: stored.name,
    path: stored.nativePath!,
    bounds: null,
    ...(stored.cut ? { cut: true } : {}),
  };
}

describe("resolveRecipe with a cut name", () => {
  it("finds the element by the head of its name after it moved", () => {
    const view = screenOf(["Other", `${HEAD} tail`]);
    const found = resolveRecipe(view, storedRecipe(`${HEAD} tail`));
    expect(found.map((m) => m.ref)).toEqual(["e2"]);
  });

  it("returns every element that shares the head, so the caller refuses", () => {
    const view = screenOf([`${HEAD} one`, `${HEAD} two`]);
    expect(resolveRecipe(view, storedRecipe(`${HEAD} two`))).toHaveLength(2);
  });

  it("does not fall back to whatever stands at the old path", () => {
    expect(resolveRecipe(screenOf(["Delete account"]), storedRecipe(`${HEAD} two`))).toEqual([]);
  });

  it("still compares a short name whole", () => {
    const view = screenOf(["Save as", "Save"]);
    expect(resolveRecipe(view, storedRecipe("Save")).map((m) => m.ref)).toEqual(["e2"]);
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
  const stored = refs.locatorOf(ref)!;
  return { ...stored, path: stored.nativePath!, bounds: null };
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
