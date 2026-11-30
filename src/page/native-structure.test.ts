// Unit tests for shared native `ActionResult.structure` region diffing.

import { describe, expect, it } from "vitest";
import type { A11yNode } from "./a11y-types.js";
import type { ActionResult } from "./actionresult-types.js";
import { emptyStructure, nativeStructureDelta, observeStructure } from "./native-structure.js";

function node(ref: string, role: string, name?: string, children: A11yNode[] = []): A11yNode {
  return { ref, role, ...(name ? { name } : {}), children };
}

function okResult(warnings: string[] = []): ActionResult {
  return {
    ok: true,
    action: { type: "click" },
    navigation: { changed: false, from: "", to: "", kind: null },
    structure: emptyStructure(),
    console: { errors: [], warnings: 0 },
    pageErrors: [],
    network: { summary: { total: 0, byType: {}, failed: 0 } },
    tokensEstimate: 0,
    warnings,
  };
}

describe("nativeStructureDelta", () => {
  it("reports appeared landmark regions", () => {
    const pre = node("e1", "group", "App", [node("e2", "button", "Submit")]);
    const post = node("e1", "group", "App", [
      node("e2", "button", "Submit"),
      node("e3", "alertdialog", "Confirm order"),
    ]);
    expect(nativeStructureDelta(pre, post)).toEqual({
      appeared: [{ role: "alertdialog", name: "Confirm order", ref: "e3" }],
      removed: [],
      newTabs: [],
    });
  });

  it("reports removed landmark regions", () => {
    const pre = node("e1", "group", "App", [node("e3", "dialog", "Options")]);
    const post = node("e1", "group", "App", []);
    expect(nativeStructureDelta(pre, post)).toEqual({
      appeared: [],
      removed: [{ role: "dialog", name: "Options", ref: "e3" }],
      newTabs: [],
    });
  });

  it("reports empty delta when landmark regions are unchanged", () => {
    const pre = node("e1", "group", "App", [
      node("e2", "toolbar", "Actions"),
      node("e3", "button", "Save"),
    ]);
    const post = node("e1", "group", "App", [
      node("e2", "toolbar", "Actions"),
      node("e4", "button", "Saved"),
    ]);
    expect(nativeStructureDelta(pre, post)).toEqual(emptyStructure());
  });

  it("tracks a region whose ref changed as both removed and appeared", () => {
    const pre = node("e1", "group", "App", [node("e10", "menu", "More")]);
    const post = node("e1", "group", "App", [node("e11", "menu", "More")]);
    expect(nativeStructureDelta(pre, post)).toEqual({
      appeared: [{ role: "menu", name: "More", ref: "e11" }],
      removed: [{ role: "menu", name: "More", ref: "e10" }],
      newTabs: [],
    });
  });

  it("returns empty delta when pre or post is null or undefined", () => {
    const tree = node("e1", "dialog", "Alert");
    expect(nativeStructureDelta(null, tree)).toEqual(emptyStructure());
    expect(nativeStructureDelta(tree, null)).toEqual(emptyStructure());
    expect(nativeStructureDelta(undefined, undefined)).toEqual(emptyStructure());
  });

  it("never throws on a malformed tree", () => {
    const malformed = { ref: "e1", role: "dialog", children: undefined } as unknown as A11yNode;
    const valid = node("e2", "group");
    expect(() => nativeStructureDelta(malformed, valid)).not.toThrow();
    expect(nativeStructureDelta(malformed, valid)).toEqual(emptyStructure());
    expect(nativeStructureDelta(valid, malformed)).toEqual(emptyStructure());
  });
});

describe("observeStructure", () => {
  it("reads before and after a successful verb and populates structure", async () => {
    const trees = [
      node("e1", "group", "App"),
      node("e1", "group", "App", [node("e5", "alertdialog", "Saved")]),
    ];
    let reads = 0;
    const res = await observeStructure(
      async () => trees[reads++] ?? null,
      async () => okResult(["base-warning"]),
    );
    expect(reads).toBe(2);
    expect(res.ok).toBe(true);
    expect(res.structure.appeared).toEqual([{ role: "alertdialog", name: "Saved", ref: "e5" }]);
    expect(res.warnings).toEqual(["base-warning"]);
  });

  it("leaves ok:true, empty structure, and one warning when the post read throws", async () => {
    let reads = 0;
    const res = await observeStructure(
      async () => {
        reads += 1;
        if (reads === 2) throw new Error("native-hierarchy-not-idle: window busy");
        return node("e1", "group");
      },
      async () => okResult(["base-warning"]),
    );
    expect(res.ok).toBe(true);
    expect(res.structure).toEqual(emptyStructure());
    expect(res.warnings).toHaveLength(2);
    expect(res.warnings[1]).toMatch(/after action failed.*native-hierarchy-not-idle/);
  });

  it("leaves ok:true, empty structure, and one warning when the pre read throws", async () => {
    let reads = 0;
    const res = await observeStructure(
      async () => {
        reads += 1;
        throw new Error("ios-device-foreground-not-allowed");
      },
      async () => okResult([]),
    );
    expect(reads).toBe(1);
    expect(res.ok).toBe(true);
    expect(res.structure).toEqual(emptyStructure());
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toMatch(/before action failed.*ios-device-foreground-not-allowed/);
  });

  it("skips the post read when the verb returns ok:false", async () => {
    let reads = 0;
    const res = await observeStructure(
      async () => {
        reads += 1;
        return node("e1", "group");
      },
      async () => ({ ...okResult(), ok: false, error: "failed" }),
    );
    expect(reads).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.structure).toEqual(emptyStructure());
  });
});
