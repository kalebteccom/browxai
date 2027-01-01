import { describe, it, expect } from "vitest";
import { probe, preProbe, scrollMode, waitFor, type PreProbeData } from "./actions.js";
import { captureHit } from "./actions-probe.js";
import { textCutFor } from "../util/frame-cap.js";
import { SecretRegistry } from "../util/secrets.js";

// Minimal per-call mock. The `probe()` helper calls in order:
//   1. count()
//   2. inputValue()  (throws if elem isn't an input/textarea/select)
//   3. evaluate(focused?)   — boolean
//   4. evaluate(contentEditableText)  — string|null  [only if inputValue threw]
//   5. evaluate(checkedState)         — boolean|"mixed"|undefined
//   6. evaluate(displayText)          — string|null
// We script the evaluate returns in order so each test is explicit.

interface MockSpec {
  count?: number;
  /** undefined → inputValue() throws (not a standard input). */
  inputValue?: string | null;
  evaluateReturns: unknown[];
}

function locator(spec: MockSpec) {
  const evals = [...spec.evaluateReturns];
  return {
    count: async () => spec.count ?? 1,
    inputValue: async () => {
      if (spec.inputValue === undefined) throw new Error("not an input");
      return spec.inputValue;
    },
    evaluate: async () => {
      if (evals.length === 0)
        throw new Error("test mock: evaluate called more times than scripted");
      return evals.shift();
    },
  } as never;
}

describe("probe() — post-action element observability", () => {
  it.each([
    { name: "a value the caller did not send", requested: undefined, shown: "••••••••" },
    { name: "a value the caller sent", requested: "s3cr3t!x", shown: "s3cr3t!x" },
  ])("reports a password field holding $name", async ({ requested, shown }) => {
    const loc = locator({ inputValue: "s3cr3t!x", evaluateReturns: [true, "password", null] });
    const r = await probe(loc, { ref: "e1" }, requested);
    expect(r.value).toBe(shown);
    expect(r.checked).toBeUndefined();
  });

  it.each([
    { name: "is a registered secret", held: "s3cr3t!x", shown: "s3cr3t!x" },
    { name: "only holds a registered secret", held: "s3cr3t!x-more", shown: "•".repeat(13) },
  ])("reports a password value that $name", async ({ held, shown }) => {
    const loc = locator({ inputValue: held, evaluateReturns: [true, "password", null] });
    const cut = { mask: (s: string) => s.replace("s3cr3t!x", "<PASSWORD>"), slack: 8 };
    const r = await probe(loc, { ref: "e1" }, undefined, undefined, cut);
    expect(r.value).toBe(shown);
  });

  it("reads the DOM value back, not the requested echo", async () => {
    // Masked input rejected the trailing digits; agent must see the actual DOM value.
    const loc = locator({
      inputValue: "(555) 123",
      evaluateReturns: [
        true, // focused
        undefined, // checked (not a checkbox)
        null, // displayText (no labelled wrapper)
      ],
    });
    const r = await probe(loc, { ref: "e7" }, "5551234567");
    expect(r.stillAttached).toBe(true);
    expect(r.value).toBe("(555) 123");
    expect(r.valueRequested).toBe("5551234567");
    expect(r.value === r.valueRequested).toBe(false);
  });

  it("omits valueRequested, displayText and checked when nothing supplied them", async () => {
    const loc = locator({
      inputValue: "hi",
      evaluateReturns: [false, undefined, null],
    });
    const r = await probe(loc, { ref: "e2" });
    expect(r.valueRequested).toBeUndefined();
    expect(r.displayText).toBeUndefined();
    expect(r.checked).toBeUndefined();
    expect(r.value).toBe("hi");
  });

  it("reports stillAttached:false when the element vanished mid-action", async () => {
    const loc = locator({ count: 0, evaluateReturns: [] });
    const r = await probe(loc, { ref: "e3" });
    expect(r.stillAttached).toBe(false);
  });

  it("falls back to contenteditable textContent for non-standard inputs", async () => {
    const loc = locator({
      inputValue: undefined, // throws
      evaluateReturns: [
        false, // focused
        "drafted text", // contenteditable textContent
        undefined, // checked
        null, // displayText
      ],
    });
    const r = await probe(loc, { ref: "e4" });
    expect(r.value).toBe("drafted text");
  });

  it("surfaces displayText for controls that render state outside input.value", async () => {
    // Pattern: control clears the underlying input on commit and renders the
    // committed selection in a labelled wrapper above (chip-style selects,
    // combobox displays, badge pickers, custom dropdowns).
    const loc = locator({
      inputValue: "",
      evaluateReturns: [
        true, // focused (search input still focused)
        undefined, // checked
        "Selected option", // displayText from labelled wrapper
      ],
    });
    const r = await probe(loc, { ref: "e5" }, "selected option");
    expect(r.value).toBe("");
    expect(r.displayText).toBe("Selected option");
    expect(r.valueRequested).toBe("selected option");
  });

  it("surfaces checked:true for a ticked checkbox", async () => {
    const loc = locator({
      inputValue: "on",
      evaluateReturns: [false, true, null],
    });
    const r = await probe(loc, { ref: "e7" });
    expect(r.checked).toBe(true);
  });
});

describe("probe() — ownerControl + container deltas", () => {
  it("composes ownerControl with changed=true when displayTextBefore ≠ displayTextAfter", async () => {
    const loc = locator({
      inputValue: "",
      evaluateReturns: [
        false, // focused
        undefined, // checked
        "Engineering", // displayText
        { ownerText: "Engineering", ownerLabel: "Type" }, // post ancestor probe
      ],
    });
    const pre: PreProbeData = { ownerText: "Enter Tag" };
    const r = await probe(loc, { ref: "e1" }, undefined, pre);
    expect(r.ownerControl).toBeDefined();
    expect(r.ownerControl?.changed).toBe(true);
    expect(r.ownerControl?.displayTextBefore).toBe("Enter Tag");
    expect(r.ownerControl?.displayTextAfter).toBe("Engineering");
    expect(r.ownerControl?.label).toBe("Type");
  });

  it("omits ownerControl when neither pre nor post has owner text", async () => {
    const loc = locator({
      inputValue: "free text",
      evaluateReturns: [false, undefined, null, {}],
    });
    const r = await probe(loc, { ref: "e3" });
    expect(r.ownerControl).toBeUndefined();
  });

  it("surfaces container probe from post-action ancestor walk", async () => {
    const loc = locator({
      inputValue: "",
      evaluateReturns: [
        false,
        undefined,
        null,
        {
          container: {
            kind: "row",
            rowKey: "Wed, May 13",
            rowText: "Wed, May 13 Engineering Reviewed PR",
          },
        },
      ],
    });
    const r = await probe(loc, { ref: "e4" });
    expect(r.container?.kind).toBe("row");
    expect(r.container?.rowKey).toBe("Wed, May 13");
    expect(r.container?.rowText).toContain("Engineering");
  });

  it("flags container.changed=true when pre and post rowText differ", async () => {
    const loc = locator({
      inputValue: "",
      evaluateReturns: [
        false,
        undefined,
        null,
        { container: { kind: "row", rowText: "row text after save" } },
      ],
    });
    const pre: PreProbeData = { container: { kind: "row", rowText: "row text before save" } };
    const r = await probe(loc, { ref: "e5" }, undefined, pre);
    expect(r.container?.changed).toBe(true);
  });
});

describe("preProbe()", () => {
  it("returns the scripted ancestor probe result", async () => {
    const loc = locator({
      // preProbe only calls count() + evaluate(probeAncestors).
      evaluateReturns: [
        {
          ownerText: "Enter Tag",
          container: { kind: "row", rowText: "Wed, May 13" },
        },
      ],
    });
    const r = await preProbe(loc);
    expect(r.ownerText).toBe("Enter Tag");
    expect(r.container?.kind).toBe("row");
  });

  it("returns empty object when the locator resolves to nothing", async () => {
    const loc = locator({ count: 0, evaluateReturns: [] });
    const r = await preProbe(loc);
    expect(r).toEqual({});
  });
});

describe("scrollMode — scroll primitive dispatch", () => {
  const tgt = { ref: "e1" };
  const coords = { coords: { x: 10, y: 20 } };
  it.each([
    { name: "window scroll when no target and `to` given", args: { to: "bottom" }, kind: "window" },
    {
      name: "window scroll when no target and `by` given",
      args: { by: { y: 400 } },
      kind: "window",
    },
    {
      name: "into-view when a target is given and neither to nor by",
      args: { target: tgt },
      kind: "into-view",
    },
    {
      name: "container scroll when a target is given with `to`",
      args: { target: tgt, to: "bottom" },
      kind: "container",
    },
    {
      name: "container scroll when a target is given with `by`",
      args: { target: tgt, by: { y: 200 } },
      kind: "container",
    },
    {
      name: "intoView:false forces container even without to/by",
      args: { target: tgt, intoView: false },
      kind: "container",
    },
    { name: "coords target is wheel-at", args: { target: coords }, kind: "wheel-at" },
    {
      name: "coords target is wheel-at regardless of by",
      args: { target: coords, by: { y: 300 } },
      kind: "wheel-at",
    },
  ])("scrollMode: $name", ({ args, kind }) => {
    expect(scrollMode(args as Parameters<typeof scrollMode>[0]).kind).toBe(kind);
  });

  it("throws a clear no-op error when nothing is specified", () => {
    expect(() => scrollMode({})).toThrow(/no-op/);
  });
});

describe("waitFor — text predicate", () => {
  it("throws a clear error when neither target nor text is given", async () => {
    // Reaches the validation before touching page/cdp — minimal ctx is fine.
    const ctx = {
      page: {},
      cdp: {},
      refs: {},
      console: {},
      pages: () => [],
      testAttributes: [],
    } as never;
    await expect(waitFor(ctx, {})).rejects.toThrow(/pass a `target`.*or `text`/);
  });
});

describe("probe text over the cap is masked before it is cut", () => {
  const VALUE = "tok_" + "0123456789".repeat(30); // 304 characters, longer than every cap
  const secrets = new SecretRegistry();
  secrets.register({ name: "TOKEN", value: VALUE });
  const cut = textCutFor(secrets);
  const page = (text: string, cap: number): string => text.slice(0, cap + cut.slack + 1);

  it("masks displayText, owner text and row context read past their caps", async () => {
    const full = VALUE + " and the rest of the row";
    const loc = locator({
      inputValue: "x",
      evaluateReturns: [
        false, // focused
        undefined, // checked
        page(full, 200), // displayText
        {
          ownerText: page(full, 200),
          container: { kind: "row", rowKey: page(full, 80), rowText: page(full, 200) },
        },
      ],
    });
    const r = await probe(loc, { ref: "e9" }, undefined, {}, cut);
    expect(JSON.stringify(r)).not.toContain("tok_");
    expect(r.displayText).toBe("<TOKEN> and the rest of the row");
    expect(r.container?.rowKey).toBe("<TOKEN> and the rest of the row");
  });

  it("cuts as before with no secret registered", async () => {
    const long = "w".repeat(300);
    const loc = locator({
      inputValue: "x",
      evaluateReturns: [
        false,
        undefined,
        long.slice(0, 201),
        { container: { kind: "row", rowKey: long.slice(0, 81), rowText: long.slice(0, 201) } },
      ],
    });
    const r = await probe(loc, { ref: "e9" });
    expect(r.displayText).toBe("w".repeat(200));
    expect(r.container?.rowKey).toBe("w".repeat(79) + "…");
    expect(r.container?.rowText).toBe("w".repeat(199) + "…");
  });

  it("masks coord-action hit text read past its caps", async () => {
    const full = VALUE + " tail";
    const fake = {
      evaluate: async (_fn: unknown, arg: { slack: number }) => ({
        tag: "div",
        text: full.slice(0, 121 + arg.slack),
        ancestorText: full.slice(0, 201 + arg.slack),
      }),
    } as never;
    const hit = await captureHit(fake, 1, 2, cut);
    expect(hit).toEqual({ tag: "div", text: "<TOKEN> tail", ancestorText: "<TOKEN> tail" });
  });
});
