import { describe, it, expect, vi } from "vitest";
import type { ActionContext, ElementProbe } from "./actionresult.js";
import { chooseOption } from "./actions.js";

vi.mock("./actionresult.js", async (orig) => ({
  ...(await orig<typeof import("./actionresult.js")>()),
  runInActionWindow: async (
    _ctx: unknown,
    _descriptor: unknown,
    _opts: unknown,
    body: () => Promise<ElementProbe | void>,
  ) => body(),
}));

/** A page whose option renders only once something waits for it, with the same
 *  words already on the page. `renders: false` never renders one. */
function setup(renders: boolean) {
  const clicked: string[] = [];
  let open = false;
  const make = (name: string, present: () => boolean) => {
    const loc = {
      count: async () => (present() ? 1 : 0),
      first: () => loc,
      filter: () => loc,
      or: () => loc,
      waitFor: async () => {
        if (!renders) throw new Error("locator.waitFor: Timeout exceeded.");
        open = true;
      },
      click: async () => {
        clicked.push(name);
      },
    };
    return loc;
  };
  const trigger = {
    click: async () => undefined,
    count: async () => 1,
    inputValue: async () => "",
    evaluate: async () => null,
    boundingBox: async () => null,
    first: () => trigger,
  };
  const page = {
    locator: () => trigger,
    getByRole: (role: string) => make(role, () => open && role === "option"),
    getByText: () => make("text", () => true),
  };
  const ctx = { page, refs: {}, testAttributes: [] } as unknown as ActionContext;
  return {
    clicked,
    run: () => chooseOption(ctx, { target: { selector: "#t" }, option: "Beta" }),
  };
}

describe("chooseOption", () => {
  it("waits for a late option instead of clicking matching page text", async () => {
    const { run, clicked } = setup(true);
    await run();
    expect(clicked).toEqual(["option"]);
  });

  it("falls back to page text once no option or menuitem appears", async () => {
    const { run, clicked } = setup(false);
    await run();
    expect(clicked).toEqual(["text"]);
  });
});
