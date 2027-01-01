import { describe, it, expect } from "vitest";
import {
  REF_MAX_NAME_CHARS,
  REF_MAX_NAMES,
  REF_MAX_TEST_ID_CHARS,
  REFS_KEEP_TREES,
  REFS_SOFT_MAX,
  RefRegistry,
  elementKey,
} from "./refs.js";
import { SecretRegistry } from "../util/secrets.js";
import { bindRefFrame, refFrameOf } from "./ref-frames.js";

describe("elementKey", () => {
  it("differs on role, name, path, or testId", () => {
    const a = elementKey({ role: "button", name: "Save", path: "main/form/button[0]" });
    const b = elementKey({ role: "button", name: "Save", path: "main/form/button[1]" });
    const c = elementKey({ role: "button", name: "Cancel", path: "main/form/button[0]" });
    const d = elementKey({ role: "link", name: "Save", path: "main/form/button[0]" });
    const e = elementKey({
      role: "button",
      name: "Save",
      path: "main/form/button[0]",
      testId: "save-btn",
    });
    expect(new Set([a, b, c, d, e]).size).toBe(5);
  });
});

describe("RefRegistry", () => {
  it("returns the same ref for the same key and mints the next eN for a new one", () => {
    const r = new RefRegistry();
    const ref = r.forKey("hash-abc");
    expect(ref).toBe("e1");
    expect(r.forKey("hash-abc")).toBe(ref);
    expect(r.forKey("hash-def")).toBe("e2");
  });

  it("tracks has/keyOf", () => {
    const r = new RefRegistry();
    const ref = r.forKey("xyz");
    expect(r.has(ref)).toBe(true);
    expect(r.keyOf(ref)).toBe("xyz");
    expect(r.has("e999")).toBe(false);
  });
});

describe("augmentLocator — provenance merge", () => {
  it("installs partial when ref has no prior locator inputs", () => {
    const r = new RefRegistry();
    const ref = r.forKey("k1");
    r.augmentLocator(ref, { role: "button", name: "Save", source: "a11y" });
    expect(r.locatorOf(ref)).toEqual({ role: "button", name: "Save", source: "a11y" });
  });

  it("existing richness wins on merge, missing fields fill in", () => {
    const r = new RefRegistry();
    const ref = r.forKey("k1", { role: "button", name: "Save", source: "a11y" });
    // DOM walk later discovers the same node and adds cssPath / source dom.
    r.augmentLocator(ref, { role: "button", cssPath: "body > button:nth-child(1)", source: "dom" });
    const got = r.locatorOf(ref);
    expect(got?.name).toBe("Save"); // a11y richness preserved
    expect(got?.cssPath).toBe("body > button:nth-child(1)"); // dom-side gap filled
    expect(got?.source).toBe("both"); // sources combine
  });

  it("does nothing when called for an unknown ref", () => {
    const r = new RefRegistry();
    r.augmentLocator("e999", { role: "button", source: "a11y" });
    expect(r.locatorOf("e999")).toBeUndefined();
  });
});

describe("named refs", () => {
  it("throws when binding to a ref that doesn't exist", () => {
    const r = new RefRegistry();
    expect(() => r.nameRef("ghost", "e999")).toThrow(/not in registry/);
  });

  it("rebinds when the same name is set twice", () => {
    const r = new RefRegistry();
    const a = r.forKey("k1");
    const b = r.forKey("k2");
    r.nameRef("anchor", a);
    r.nameRef("anchor", b);
    expect(r.refByNameLookup("anchor")).toBe(b);
  });

  it("listNames enumerates current bindings", () => {
    const r = new RefRegistry();
    r.forKey("k1");
    r.forKey("k2");
    r.nameRef("a", "e1");
    r.nameRef("b", "e2");
    expect(r.listNames().sort((x, y) => x.name.localeCompare(y.name))).toEqual([
      { name: "a", ref: "e1" },
      { name: "b", ref: "e2" },
    ]);
  });

  it("caps refByName at REF_MAX_NAMES, evicting oldest and refreshing rebinds", () => {
    const r = new RefRegistry();
    const first = r.forKey("k-first");
    const second = r.forKey("k-second");
    r.nameRef("n0", first);
    for (let i = 1; i < REF_MAX_NAMES; i++) {
      r.nameRef(`n${i}`, r.forKey(`k-${i}`));
    }
    expect(r.listNames()).toHaveLength(REF_MAX_NAMES);
    // Rebinding n0 refreshes its recency without evicting n1.
    r.nameRef("n0", second);
    expect(r.listNames()).toHaveLength(REF_MAX_NAMES);
    expect(r.refByNameLookup("n1")).toBeDefined();
    // Inserting one more evicts n1 (now oldest), keeping n0 and the new name.
    const extra = r.forKey("k-extra");
    r.nameRef("n-extra", extra);
    expect(r.listNames()).toHaveLength(REF_MAX_NAMES);
    expect(r.refByNameLookup("n1")).toBeUndefined();
    expect(r.refByNameLookup("n0")).toBe(second);
    expect(r.refByNameLookup("n-extra")).toBe(extra);
  });
});

describe("frameId in elementKey", () => {
  const sig = { role: "button", name: "Save", path: "main/form/button" };
  it.each([
    ["two identical node signatures in distinct frames hash differently", "f1", false],
    ["absent / empty frameId hashes byte-identical to legacy (main frame)", "", true],
  ])("frameId in elementKey: %s", (_name, frameId, same) => {
    const k1 = elementKey(sig);
    const k2 = elementKey({ ...sig, frameId });
    if (same) expect(k2).toBe(k1);
    else expect(k2).not.toBe(k1);
  });
});

// The binding moved off RefRegistry into `ref-frames.ts` so the registry — the
// vocabulary every substrate port names — stops reaching playwright-core. The
// behaviour is unchanged, so the assertions are too. (RFC 0009 P1.)
describe("frame binding (ref-frames side table)", () => {
  const fakeFrame = (tag: string) => ({ __tag: tag }) as any;

  it("binds a Frame handle to a ref and returns it via refFrameOf()", () => {
    const r = new RefRegistry();
    const ref = r.forKey("k1");
    const f = fakeFrame("f-a");
    bindRefFrame(r, ref, f);
    expect(refFrameOf(r, ref)).toBe(f);
  });

  it("bindRefFrame on an unknown ref is a silent no-op (defensive)", () => {
    const r = new RefRegistry();
    bindRefFrame(r, "e999", fakeFrame("ghost"));
    expect(refFrameOf(r, "e999")).toBeUndefined();
  });

  it("two registries keep independent bindings (the table is per-registry)", () => {
    const a = new RefRegistry();
    const b = new RefRegistry();
    const refA = a.forKey("k1");
    const refB = b.forKey("k1");
    expect(refA).toBe(refB);
    bindRefFrame(a, refA, fakeFrame("f-a"));
    expect(refFrameOf(b, refB)).toBeUndefined();
  });
});

describe("bounds on what a page can make the registry keep", () => {
  /** A page that renames all of its elements on every tree. */
  const churn = (r: RefRegistry, trees: number, perTree: number): string[] => {
    let last: string[] = [];
    for (let t = 0; t < trees; t++) {
      r.beginTree();
      last = Array.from({ length: perTree }, (_, i) => r.forKey(`tree${t}-${i}`));
    }
    return last;
  };

  it("forgets refs no recent tree held, and keeps named and recent ones", () => {
    const r = new RefRegistry();
    r.beginTree();
    const named = r.forKey("named");
    r.nameRef("anchor", named);
    const old = r.forKey("old");
    bindRefFrame(r, old, { __tag: "f" } as any);
    const last = churn(r, 30, 2_000);
    expect(r.size()).toBeLessThanOrEqual(REFS_SOFT_MAX + 2_000);
    expect(r.has(old)).toBe(false);
    expect(refFrameOf(r, old)).toBeUndefined();
    expect(r.has(r.refByNameLookup("anchor")!)).toBe(true);
    expect(last.every((ref) => r.has(ref))).toBe(true);
    // A forgotten element that comes back gets a new ref, never an old number.
    expect(r.forKey("old")).not.toBe(old);
  });

  it("keeps every ref of the last trees, however large they are", () => {
    const r = new RefRegistry();
    r.beginTree();
    const first = r.forKey("first");
    churn(r, REFS_KEEP_TREES, REFS_SOFT_MAX / 2);
    expect(r.has(first)).toBe(true);
    r.beginTree();
    expect(r.has(first)).toBe(false);
  });

  it("keeps what a snapshot showed through a watch on a churning page", async () => {
    const r = new RefRegistry();
    r.beginTree();
    const shown = r.forKey("shown");
    let firstSample = "";
    for (let t = 0; t < 60; t++) {
      await r.sample(async () => {
        r.beginTree();
        for (let i = 0; i < 2_000; i++) r.forKey(`s${t}-${i}`);
        // The element is on screen at first, and then it goes.
        if (t < 5) r.forKey("shown");
        if (t === 0) firstSample = r.forKey("s0-0");
      });
    }
    expect(r.has(shown)).toBe(true);
    // What only the samples saw is still bounded.
    expect(r.has(firstSample)).toBe(false);
    expect(r.size()).toBeLessThanOrEqual(REFS_SOFT_MAX + 2_000);
    // Ordinary reads age it as before.
    churn(r, REFS_KEEP_TREES + 2, 2_000);
    expect(r.has(shown)).toBe(false);
  });

  it("keeps the head of a long name and tells two long names apart", () => {
    const r = new RefRegistry();
    const name = "n".repeat(1_000_000);
    const a = r.forKey(elementKey({ role: "button", name, path: "p" }), { role: "button", name });
    const b = r.forKey(elementKey({ role: "button", name: `${name}!`, path: "p" }));
    expect(a).not.toBe(b);
    expect(r.locatorOf(a)!.name).toBe("n".repeat(REF_MAX_NAME_CHARS));
  });

  it("does not split a registered value at the cut", () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok_0123456789abcdef" });
    const r = new RefRegistry(secrets);
    const ref = r.forKey("k");
    r.augmentLocator(ref, {
      role: "button",
      name: `${"n".repeat(REF_MAX_NAME_CHARS - 8)}tok_0123456789abcdef and more`,
    });
    expect(r.locatorOf(ref)!.name).toMatch(/^n+$/);
  });

  it("does not keep a test id too long to be one", () => {
    const r = new RefRegistry();
    const ref = r.forKey("k", {
      role: "button",
      name: "Save",
      testId: "t".repeat(REF_MAX_TEST_ID_CHARS + 1),
      testIdAttr: "data-testid",
    });
    expect(r.locatorOf(ref)).toMatchObject({ role: "button", name: "Save", testId: undefined });
  });

  it("does not leave a lone high surrogate when cutting a long name", () => {
    const r = new RefRegistry();
    const emoji = "\u{1F600}";
    const name = "a".repeat(REF_MAX_NAME_CHARS - 1) + emoji + "tail";
    const ref = r.forKey("k-surrogate", { role: "button", name });
    const kept = r.locatorOf(ref)!.name!;
    expect(kept.length).toBe(REF_MAX_NAME_CHARS - 1);
    expect(kept).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("prevents field-boundary and cross-frame collisions in elementKey", () => {
    const k1 = elementKey({ role: "a", name: "bc", path: "p" });
    const k2 = elementKey({ role: "ab", name: "c", path: "p" });
    expect(k1).not.toBe(k2);
    const mainWithTestId = elementKey({ role: "button", path: "p", testId: "f1" });
    const frameWithoutTestId = elementKey({ role: "button", path: "p", frameId: "f1" });
    expect(mainWithTestId).not.toBe(frameWithoutTestId);
  });

  it("keeps testId and testIdAttr paired during augmentLocator", () => {
    const r = new RefRegistry();
    const ref = r.forKey("k-pair", { role: "button", testId: "first" });
    r.augmentLocator(ref, { testId: "second", testIdAttr: "data-cy" });
    expect(r.locatorOf(ref)).toMatchObject({ testId: "first", testIdAttr: undefined });
  });
});
