// Re-resolving a native ref whose stored record a size cap cut. The other tiers
// of the matcher are covered through the substrates (native-substrates.test.ts).

import { describe, expect, it } from "vitest";
import type { A11yNode } from "./a11y-types.js";
import type { NativeRefRecipe } from "./native-hierarchy.js";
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
