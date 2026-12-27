import { describe, expect, it } from "vitest";
import { evaluateFlowAssert } from "./assert.js";
import { compileFlowToTs } from "./compile-ts.js";
import type { FlowDocument } from "./schema.js";

const FLOW: FlowDocument = {
  name: "row-flow",
  locators: { save: '[data-testid="save"]' },
  steps: [
    { id: "click_1", action: "click", target: "$save" },
    {
      id: "assert_1",
      action: "assert",
      target: "$save",
      expect: { controlChanged: true, containerTextIncludes: "Active" },
    },
  ],
};

describe("action state in assert steps", () => {
  it("reads it from the page around the preceding action", () => {
    const { code } = compileFlowToTs(FLOW);
    expect(code).toContain("async function readFlowAncestors(");
    expect(code).toContain("flowPrior = { selector: ");
    expect(code).toContain("owned ? after.ownerText !== prior.ownerText : undefined");
    expect(code).not.toContain("changed: false");
  });

  it("fails an assert that has no reading, naming why", () => {
    const res = evaluateFlowAssert(
      { controlChanged: false },
      { element: { ownerControl: {}, container: {} } },
    );
    expect(res).toMatchObject({ ok: false, reason: expect.stringContaining("preceding action") });
  });
});
