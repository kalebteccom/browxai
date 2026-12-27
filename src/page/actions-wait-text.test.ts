import { describe, it, expect, vi } from "vitest";
import type { ActionContext, ElementProbe } from "./actionresult.js";
import { waitFor } from "./actions.js";

vi.mock("./actionresult.js", async (orig) => ({
  ...(await orig<typeof import("./actionresult.js")>()),
  runInActionWindow: async (
    _ctx: unknown,
    _descriptor: unknown,
    _opts: unknown,
    body: () => Promise<ElementProbe | void>,
  ) => body(),
}));

/** Text matches in document order, each visible or not. */
function matches(visible: boolean[]) {
  return {
    first: () => matches(visible.slice(0, 1)),
    filter: (o: { visible: boolean }) => matches(visible.filter((v) => v === o.visible)),
    waitFor: async () => {
      if (!visible[0]) throw new Error("locator.waitFor: Timeout exceeded.");
    },
  };
}

const ctxFor = (visible: boolean[]): ActionContext =>
  ({ page: { getByText: () => matches(visible) } }) as unknown as ActionContext;

describe("waitFor({ text })", () => {
  it("succeeds when a later match is visible and the first is hidden", async () => {
    await expect(waitFor(ctxFor([false, true]), { text: "Saved" })).resolves.toEqual({
      stillAttached: true,
    });
  });

  it("fails when every match is hidden", async () => {
    await expect(waitFor(ctxFor([false, false]), { text: "Saved" })).rejects.toThrow(/Timeout/);
  });
});
