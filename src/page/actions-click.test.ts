import { describe, it, expect, vi } from "vitest";
import type { ActionContext, ElementProbe } from "./actionresult.js";
import { click } from "./actions.js";
import { refuseDisabled } from "./actions-click-block.js";

// The action window has its own tests. Here it only runs the body, so a thrown
// error surfaces as a rejection and a probe as the resolved value.
vi.mock("./actionresult.js", async (orig) => ({
  ...(await orig<typeof import("./actionresult.js")>()),
  runInActionWindow: async (
    _ctx: unknown,
    _descriptor: unknown,
    _opts: unknown,
    body: () => Promise<ElementProbe | void>,
  ) => body(),
}));

const timeout = (...log: string[]): string =>
  `locator.click: Timeout 3500ms exceeded.\nCall log:\n${log.map((l) => `  - ${l}`).join("\n")}\n`;

/** A locator whose first click fails with `message` and whose forced one lands. */
function setup(message: string, isEnabled: () => Promise<boolean> = async () => true) {
  const forced: boolean[] = [];
  const loc = {
    click: async (o: { force?: boolean }) => {
      forced.push(!!o.force);
      if (!o.force) throw new Error(message);
    },
    isEnabled,
    count: async () => 1,
    inputValue: async () => "",
    evaluate: async () => null,
    boundingBox: async () => null,
    first: () => loc,
  };
  const page = { locator: () => loc };
  const ctx = { page, refs: {}, testAttributes: [] } as unknown as ActionContext;
  return { ctx, forced, run: () => click(ctx, { target: { selector: "#b" } }) };
}

describe("click recovery", () => {
  it("fails without forcing when the element is disabled", async () => {
    const { run, forced } = setup(timeout("waiting for element", "element is not enabled"));
    await expect(run()).rejects.toThrow(/the element is disabled/);
    expect(forced).toEqual([false]);
  });

  it("fails without forcing when another element covers the target", async () => {
    const { run, forced } = setup(
      timeout(
        "element is visible, enabled and stable",
        '<div class="modal">secret text</div> intercepts pointer events',
        "retrying click action",
      ),
    );
    await expect(run()).rejects.toThrow(/another element \(<div>\) covers the target/);
    await expect(run()).rejects.not.toThrow(/secret text/);
    expect(forced).toEqual([false, false]);
  });

  it("fails without forcing when an element that never settles is disabled", async () => {
    const { run, forced } = setup(timeout("element is not stable"), async () => false);
    await expect(run()).rejects.toThrow(/the element is disabled/);
    expect(forced).toEqual([false]);
  });

  it("does not click again when the first click was sent", async () => {
    const { run, forced } = setup(
      timeout("performing click action", "click action done", "waiting for scheduled navigations"),
      async () => false,
    );
    const probe = (await run()) as unknown as ElementProbe;
    expect(forced).toEqual([false]);
    expect(probe.warnings?.[0]).toMatch(/the click was sent/);
  });

  it("never says a click that may have landed was not clicked", async () => {
    const { run, forced } = setup(
      timeout("element is not enabled", "retrying click action", "performing click action"),
      async () => false,
    );
    await expect(run()).rejects.toThrow(/Timeout 3500ms exceeded/);
    expect(forced).toEqual([false]);
  });

  it("names the cover when it blocked the click that was started", async () => {
    const { run } = setup(
      timeout("performing click action", "<div>x</div> intercepts pointer events"),
    );
    await expect(run()).rejects.toThrow(/another element \(<div>\) covers the target/);
  });

  it.each(["click action done", "performing click action"])(
    "ignores %s in the element's own markup",
    async (label) => {
      const { run, forced } = setup(
        timeout(
          `locator resolved to <button disabled aria-label="${label}">x</button>`,
          "element is not enabled",
        ),
      );
      await expect(run()).rejects.toThrow(/the element is disabled/);
      expect(forced).toEqual([false]);
    },
  );

  it("never reads the enabled state without a time limit", async () => {
    const isEnabled = vi.fn(async (_: { timeout: number }) => true);
    await refuseDisabled({ isEnabled }, 1, undefined);
    expect(isEnabled).toHaveBeenCalledWith({ timeout: 1 });
  });

  it("still forces when the enabled state cannot be read", async () => {
    const { run, forced } = setup(timeout("element is not stable"), async () => {
      throw new Error("Timeout 500ms exceeded.");
    });
    await run();
    expect(forced).toEqual([false, true]);
  });

  it("still forces past an element that never settles", async () => {
    const { run, forced } = setup(
      timeout("element is not enabled", "retrying click action", "element is not stable"),
    );
    const probe = (await run()) as unknown as ElementProbe;
    expect(forced).toEqual([false, true]);
    expect(probe.warnings?.[0]).toMatch(/recovered via `force: true`/);
  });
});
