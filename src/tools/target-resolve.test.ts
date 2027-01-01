import { describe, expect, it, vi } from "vitest";
import { asTarget, describeTarget } from "./target-resolve.js";
import type { ElementSubstrate } from "../page/element-substrate.js";
import type { RefRegistry } from "../page/refs.js";

function makeRefs(names: Record<string, string> = {}): RefRegistry {
  return {
    locatorOf: () => undefined,
    refByNameLookup: (n: string) => names[n],
  } as unknown as RefRegistry;
}

describe("target-resolve", () => {
  it("describeTarget passes timeoutMs to bounds/probe and swallows thrown substrate errors", async () => {
    const bounds = vi.fn(async () => ({
      kind: "bounds" as const,
      rect: { x: 1, y: 2, width: 10, height: 20 },
    }));
    const probe = vi.fn(async () => {
      throw new Error("probe boom");
    });
    const elements = {
      engine: "chromium",
      resolve: async () => ({
        kind: "element" as const,
        el: { __brand: "element" as const, query: { kind: "selector" as const, selector: "#a" } },
      }),
      bounds,
      probe,
      count: async () => ({ kind: "count" as const, n: 1 }),
    } as unknown as ElementSubstrate;

    const caption = await describeTarget(elements, makeRefs(), {
      selector: "#a",
      contextRef: "e1",
    });
    expect(caption).toBe("selector=#a");
    expect(bounds).toHaveBeenCalledWith(expect.anything(), { timeoutMs: 2_000 });
    expect(probe).toHaveBeenCalledWith(expect.anything(), {
      visible: true,
      enabled: true,
      timeoutMs: 2_000,
    });
  });

  it("asTarget counts defined properties for ambiguity and rejects blank/non-finite inputs", () => {
    const refs = makeRefs();
    expect(() => asTarget({ ref: "e1", selector: "" }, "click", refs)).toThrow(/pass exactly one/);
    expect(() => asTarget({ ref: "   " }, "click", refs)).toThrow(/non-empty/);
    expect(() => asTarget({ selector: "  " }, "click", refs)).toThrow(/non-empty/);
    expect(() => asTarget({ named: "" }, "click", refs)).toThrow(/non-empty/);
    expect(() => asTarget({ selector: "#ok", contextRef: " " }, "click", refs)).toThrow(
      /non-empty/,
    );
    expect(() => asTarget({ coords: { x: Number.NaN, y: 0 } }, "click", refs)).toThrow(/finite/);
    expect(() =>
      asTarget({ coords: { x: 0, y: Number.POSITIVE_INFINITY } }, "click", refs),
    ).toThrow(/finite/);
  });

  it("asTarget truncates long unbound named targets in the error message", () => {
    const longName = "n".repeat(200);
    let message = "";
    try {
      asTarget({ named: longName }, "click", makeRefs());
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(`${"n".repeat(128)}…`);
    expect(message).not.toContain("n".repeat(129));
  });
});
