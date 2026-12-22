import { describe, it, expect, vi } from "vitest";
import type { CDPSession } from "playwright-core";
import { locatorBoundingBox, visibleRect } from "./bbox.js";

// Minimal Playwright Page/Locator fake — only the `.locator(s).first().boundingBox()`
// chain `locatorBoundingBox` touches.
function pageWith(boundingBox: () => Promise<unknown>) {
  return {
    locator: vi.fn(() => ({ first: () => ({ boundingBox }) })),
  } as any;
}

describe("locatorBoundingBox — Playwright fallback for a bogus CDP null", () => {
  it.each([
    {
      name: "returns the rect when the locator has a real rendered box",
      box: async () => ({ x: 12, y: 34, width: 100, height: 20 }),
      want: { x: 12, y: 34, width: 100, height: 20 },
    },
    {
      name: "returns null for a zero-area box (collapsed / display:none-ish)",
      box: async () => ({ x: 0, y: 0, width: 0, height: 0 }),
      want: null,
    },
    {
      name: "swallows locator errors and returns null (best-effort)",
      box: async (): Promise<unknown> => {
        throw new Error("strict mode violation");
      },
      want: null,
    },
  ])("locatorBoundingBox: $name", async ({ box, want }) => {
    expect(await locatorBoundingBox(pageWith(box), ".sel")).toEqual(want);
  });

  it("forwards opts.timeoutMs to Playwright's boundingBox — caps the auto-wait on a non-matching selector", async () => {
    // Without a cap, Playwright's `boundingBox()` blocks for 30 s on a
    // selector that resolves to no element (synthetic a11y refs like
    // `RootWebArea` are the recurring case). screenshot_marks's bare-ref
    // fallback path passes timeoutMs=1000 so the failure is fast.
    const bb = vi.fn(async () => null);
    const page = { locator: () => ({ first: () => ({ boundingBox: bb }) }) };

    await locatorBoundingBox(page as any, 'role=RootWebArea[name="x"]', { timeoutMs: 1000 });
    expect(bb).toHaveBeenCalledWith({ timeout: 1000 });
    // Default (no opts) → 500 ms cap (the v0.2.1 perf-fix default).

    await locatorBoundingBox(page as any, "#x");
    expect(bb).toHaveBeenLastCalledWith({ timeout: 500 });
    // timeoutMs: 0 → forwarded literally (Playwright treats 0 as "no timeout").

    await locatorBoundingBox(page as any, "#x", { timeoutMs: 0 });
    expect(bb).toHaveBeenLastCalledWith({ timeout: 0 });
  });
});

describe("visibleRect releases the remote object it resolved", () => {
  function cdpWith(answers: Record<string, () => unknown>) {
    const calls: Array<{ method: string; params: unknown }> = [];
    const cdp = {
      send: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return answers[method]?.() ?? {};
      },
    } as unknown as CDPSession;
    const released = () => calls.filter((c) => c.method === "Runtime.releaseObject");
    return { cdp, released };
  }
  const resolved = () => ({ object: { objectId: "o1" } });
  const rect = { x: 1, y: 2, width: 3, height: 4 };

  it("after a successful probe", async () => {
    const { cdp, released } = cdpWith({
      "DOM.resolveNode": resolved,
      "Runtime.callFunctionOn": () => ({ result: { value: rect } }),
    });
    expect(await visibleRect(cdp, 7)).toEqual(rect);
    expect(released()).toEqual([{ method: "Runtime.releaseObject", params: { objectId: "o1" } }]);
  });

  it("after a probe that failed, and a failed release does not surface", async () => {
    const boom = () => {
      throw new Error("Execution context was destroyed");
    };
    const { cdp, released } = cdpWith({
      "DOM.resolveNode": resolved,
      "Runtime.callFunctionOn": boom,
      "Runtime.releaseObject": boom,
    });
    expect(await visibleRect(cdp, 7)).toBeNull();
    expect(released()).toHaveLength(1);
  });

  it("releases nothing when the node did not resolve", async () => {
    const { cdp, released } = cdpWith({ "DOM.resolveNode": () => ({ object: {} }) });
    expect(await visibleRect(cdp, 7)).toBeNull();
    expect(released()).toHaveLength(0);
  });
});
