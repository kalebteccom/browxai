import { describe, expect, it, vi } from "vitest";
import {
  FlowAssertionError,
  planFlowRun,
  runFlow,
  type FlowDocument,
  type FlowElementBag,
  type FlowStepExecutor,
} from "./index.js";

function createSpyExecutor(overrides: Partial<FlowStepExecutor> = {}) {
  const calls: Array<{ op: string; args?: unknown }> = [];
  const executor: FlowStepExecutor = {
    navigate: vi.fn(async (args) => {
      calls.push({ op: "navigate", args });
      return { ok: true, url: args.url };
    }),
    click: vi.fn(async (args) => {
      calls.push({ op: "click", args });
      return { ok: true, clicked: args.target.name };
    }),
    fill: vi.fn(async (args) => {
      calls.push({ op: "fill", args });
      return { ok: true, element: { value: args.value, displayText: args.value } };
    }),
    press: vi.fn(async (args) => {
      calls.push({ op: "press", args });
      return { ok: true, key: args.key };
    }),
    hover: vi.fn(async (args) => {
      calls.push({ op: "hover", args });
      return { ok: true };
    }),
    select: vi.fn(async (args) => {
      calls.push({ op: "select", args });
      return { ok: true, values: args.values };
    }),
    waitFor: vi.fn(async (args) => {
      calls.push({ op: "waitFor", args });
      return { ok: true };
    }),
    chooseOption: vi.fn(async (args) => {
      calls.push({ op: "chooseOption", args });
      return { ok: true, option: args.option };
    }),
    goBack: vi.fn(async () => {
      calls.push({ op: "goBack" });
      return { ok: true };
    }),
    goForward: vi.fn(async () => {
      calls.push({ op: "goForward" });
      return { ok: true };
    }),
    extract: vi.fn(async (args) => {
      calls.push({ op: "extract", args });
      return { title: "Order #42", items: ["a", "b"] };
    }),
    find: vi.fn(async (args) => {
      calls.push({ op: "find", args });
      return { candidates: [{ ref: "e1", text: "Save" }] };
    }),
    snapshot: vi.fn(async (args) => {
      calls.push({ op: "snapshot", args });
      return "url: https://example.com\n- button [ref=e1]";
    }),
    evalJs: vi.fn(async (args) => {
      calls.push({ op: "evalJs", args });
      return 42;
    }),
    readElementBag: vi.fn(async (args): Promise<FlowElementBag> => {
      calls.push({ op: "readElementBag", args });
      return {
        element: {
          displayText: "Confirmed for Ada",
          value: "Ada",
          ownerControl: { displayTextAfter: "Confirmed for Ada", changed: true },
          container: { rowText: "Row: Ada" },
        },
      };
    }),
    ...overrides,
  };
  return { executor, calls };
}

const FULL_FLOW: FlowDocument = {
  name: "full-flow",
  description: "Exercises all 10 actions, 4 reads, assert, and typed outputs",
  locators: {
    search_input: { selector: '[data-testid="search"]', durability: "verified-durable" },
    submit_btn: { selector: '[data-testid="submit"]', durability: "verified-durable" },
    menu_btn: { selector: 'role=button[name="Menu"]', durability: "verified-durable" },
    country_select: { selector: '[data-testid="country"]', durability: "verified-durable" },
    combo: { selector: '[data-testid="combo"]', durability: "verified-durable" },
    status_box: { selector: '[data-testid="status"]', durability: "verified-durable" },
  },
  inputs: {
    user: { type: "string", required: true },
    count: { type: "number", default: 3 },
    flag: { type: "boolean", default: true },
    other: { type: "string", default: "SHOULD_NOT_EXPAND" },
  },
  outputs: {
    extracted: { type: "object", from: "extract.read_extract" },
    found: { type: "object", from: "find.read_find" },
    snap: { type: "string", from: "snapshot.read_snap" },
    computed: { type: "number", from: "eval_js.read_eval" },
    confirmed: { type: "boolean", from: "assert.guard_1" },
  },
  steps: [
    { id: "s_nav", action: "navigate", value: "https://example.com/?u={{ user }}&n={{ count }}" },
    { id: "s_fill", action: "fill", target: "$search_input", value: "{{ user }}" },
    { id: "s_press_target", action: "press", target: "$search_input", value: "Enter" },
    { id: "s_press_page", action: "press", value: "Escape" },
    { id: "s_hover", action: "hover", target: "$menu_btn" },
    { id: "s_select", action: "select", target: "$country_select", value: "us, ca" },
    { id: "s_wait_text", action: "waitFor", value: "text:Ready {{ flag }}" },
    { id: "s_wait_target", action: "waitFor", target: "$submit_btn" },
    { id: "s_choose", action: "chooseOption", target: "$combo", value: "Option {{ count }}" },
    { id: "s_click", action: "click", target: "$submit_btn" },
    { id: "s_back", action: "goBack" },
    { id: "s_fwd", action: "goForward" },
    {
      id: "read_extract",
      read: "extract",
      target: "$status_box",
      schema: { type: "object", properties: { title: { type: "string" } } },
    },
    { id: "read_find", read: "find", query: "Save {{ user }}" },
    { id: "read_snap", read: "snapshot", scope: "e1" },
    { id: "read_eval", read: "eval_js", expr: "21 * 2" },
    {
      id: "guard_1",
      action: "assert",
      target: "$status_box",
      expect: {
        textIncludes: "Confirmed for {{ user }}",
        predicate: {
          kind: "and",
          predicates: [
            { kind: "equals", key: "element.value", value: "{{ user }}" },
            { kind: "equals", key: "element.ownerControl.changed", value: true },
          ],
        },
      },
      onFail: "abort",
    },
  ],
};

describe("runFlow", () => {
  it("executes all 10 actions, 4 reads, assert, single-pass interpolation, and typed outputs", async () => {
    const { executor, calls } = createSpyExecutor();
    const receivedWarnings: string[] = [];

    const result = await runFlow(FULL_FLOW, {
      params: { user: "Ada" },
      executor,
      onWarning: (w) => receivedWarnings.push(w),
    });

    expect(result.ok).toBe(true);
    expect(result.flow).toBe("full-flow");
    expect(result.stepsExecuted).toBe(FULL_FLOW.steps.length);
    expect(result.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);
    expect(result.outputs).toEqual({
      extracted: { title: "Order #42", items: ["a", "b"] },
      found: { candidates: [{ ref: "e1", text: "Save" }] },
      snap: "url: https://example.com\n- button [ref=e1]",
      computed: 42,
      confirmed: true,
    });
    expect(receivedWarnings.some((w) => w.includes("medium-stability-locator"))).toBe(true);
    expect(receivedWarnings.some((w) => w.includes("eval-capability"))).toBe(true);

    expect(calls[0]).toEqual({
      op: "navigate",
      args: { url: "https://example.com/?u=Ada&n=3" },
    });
    expect(calls.find((c) => c.op === "select")?.args).toMatchObject({
      values: ["us", "ca"],
    });
    expect(calls.find((c) => c.op === "waitFor")?.args).toEqual({ text: "Ready true" });
    expect(calls.find((c) => c.op === "chooseOption")?.args).toMatchObject({
      option: "Option 3",
    });
    expect(calls.find((c) => c.op === "find")?.args).toEqual({ query: "Save Ada" });
    expect(calls.find((c) => c.op === "evalJs")?.args).toEqual({ expr: "21 * 2" });
  });

  it("performs single-pass interpolation without re-expanding placeholder syntax in param values", async () => {
    const { executor } = createSpyExecutor({
      readElementBag: vi.fn(async () => ({
        element: { displayText: "Hello {{ other }}", value: "{{ other }}" },
      })),
    });
    const doc: FlowDocument = {
      name: "single-pass",
      locators: { box: '[data-testid="box"]' },
      inputs: {
        user: { type: "string", required: true },
        other: { type: "string", default: "EXPANDED" },
      },
      steps: [
        { id: "fill_1", action: "fill", target: "$box", value: "Hello {{ user }}" },
        {
          id: "assert_1",
          action: "assert",
          target: "$box",
          expect: { textIncludes: "Hello {{ user }}", valueEquals: "{{ user }}" },
          onFail: "abort",
        },
      ],
    };

    const res = await runFlow(doc, { params: { user: "{{ other }}" }, executor });
    expect(res.ok).toBe(true);
    expect(executor.fill).toHaveBeenCalledWith(
      expect.objectContaining({ value: "Hello {{ other }}" }),
    );
  });

  it("aborts immediately with FlowAssertionError on failed assert and never runs subsequent steps", async () => {
    const { executor } = createSpyExecutor({
      readElementBag: vi.fn(async () => ({
        element: { displayText: "Draft only", value: "wrong" },
      })),
    });
    const doc: FlowDocument = {
      name: "guarded-send",
      locators: {
        status: '[data-testid="status"]',
        danger_btn: '[data-testid="delete"]',
      },
      steps: [
        { id: "open_1", action: "navigate", value: "https://example.com" },
        {
          id: "guard_1",
          action: "assert",
          target: "$status",
          expect: { textIncludes: "Approved" },
          onFail: "abort",
        },
        { id: "danger_1", action: "click", target: "$danger_btn" },
      ],
    };

    await expect(runFlow(doc, { executor })).rejects.toThrow(FlowAssertionError);
    try {
      await runFlow(doc, { executor });
    } catch (err) {
      expect(err).toBeInstanceOf(FlowAssertionError);
      const ae = err as FlowAssertionError;
      expect(ae.code).toBe("assertion-failed");
      expect(ae.stepId).toBe("guard_1");
      expect(ae.onFail).toBe("abort");
      expect(ae.reason).toContain("Approved");
    }
    expect(executor.click).not.toHaveBeenCalled();
  });

  it("refuses low-stability flows under strictStability before executing step 1", async () => {
    const { executor } = createSpyExecutor();
    const doc: FlowDocument = {
      name: "fragile-flow",
      locators: { any_btn: "role=button" },
      steps: [
        { id: "open_1", action: "navigate", value: "https://example.com" },
        { id: "click_1", action: "click", target: "$any_btn" },
      ],
    };

    await expect(runFlow(doc, { executor, strictStability: true })).rejects.toMatchObject({
      name: "FlowRunError",
      code: "strict-stability-refused",
    });
    expect(executor.navigate).not.toHaveBeenCalled();
    expect(executor.click).not.toHaveBeenCalled();
  });

  it("honors AbortSignal before step 1 and mid-flow", async () => {
    const preAborted = new AbortController();
    preAborted.abort("cancelled early");
    const spy1 = createSpyExecutor();
    const doc: FlowDocument = {
      name: "abortable",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        { id: "step_1", action: "navigate", value: "https://example.com" },
        { id: "step_2", action: "click", target: "$btn" },
        { id: "step_3", action: "goBack" },
      ],
    };

    await expect(
      runFlow(doc, { executor: spy1.executor, signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(spy1.executor.navigate).not.toHaveBeenCalled();

    const midController = new AbortController();
    const spy2 = createSpyExecutor({
      click: vi.fn(async () => {
        midController.abort("stop now");
        return { ok: true };
      }),
    });
    await expect(
      runFlow(doc, { executor: spy2.executor, signal: midController.signal }),
    ).rejects.toMatchObject({ code: "aborted", stepId: "step_3" });
    expect(spy2.executor.navigate).toHaveBeenCalledTimes(1);
    expect(spy2.executor.click).toHaveBeenCalledTimes(1);
    expect(spy2.executor.goBack).not.toHaveBeenCalled();
  });

  it("routes type: secret alias handles to <ALIAS> in fill and enforces secrets capability", async () => {
    const { executor } = createSpyExecutor();
    const secretDoc: FlowDocument = {
      name: "secret-flow",
      locators: { api_box: '[data-testid="api-key"]' },
      inputs: {
        api_key: { type: "secret", required: true },
      },
      steps: [
        { id: "open_1", action: "navigate", value: "https://example.com" },
        { id: "fill_1", action: "fill", target: "$api_box", value: "{{ api_key }}" },
      ],
    };

    // Fail-closed without explicit "secrets" capability grant.
    await expect(
      runFlow(secretDoc, { params: { api_key: "MY_API_KEY" }, executor }),
    ).rejects.toMatchObject({
      name: "FlowRunError",
      code: "capability-refused",
    });
    expect(executor.navigate).not.toHaveBeenCalled();

    // Succeeds when "secrets" capability is granted and wraps alias in angle brackets.
    const ok = await runFlow(secretDoc, {
      params: { api_key: "MY_API_KEY" },
      executor,
      grantedCapabilities: ["navigation", "action", "read", "secrets"],
    });
    expect(ok.ok).toBe(true);
    expect(ok.derivedCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
    expect(executor.fill).toHaveBeenCalledWith(expect.objectContaining({ value: "<MY_API_KEY>" }));
  });

  it("rejects prototype-polluting keys in params and input resolution errors", async () => {
    const { executor } = createSpyExecutor();
    const doc: FlowDocument = {
      name: "safe-params",
      inputs: { query: { type: "string", required: true } },
      steps: [{ id: "open_1", action: "navigate", value: "https://example.com/?q={{ query }}" }],
    };

    const polluted = JSON.parse('{"__proto__":"bad","query":"ok"}') as Record<string, unknown>;
    await expect(runFlow(doc, { params: polluted, executor })).rejects.toMatchObject({
      code: "unsafe-identifier",
    });

    await expect(
      runFlow(doc, { params: { constructor: "bad", query: "ok" }, executor }),
    ).rejects.toMatchObject({ code: "unsafe-identifier" });

    await expect(
      runFlow(doc, { params: { prototype: "bad", query: "ok" }, executor }),
    ).rejects.toMatchObject({ code: "unsafe-identifier" });

    await expect(runFlow(doc, { params: {}, executor })).rejects.toMatchObject({
      code: "input-resolution-failed",
    });

    await expect(runFlow(doc, { params: { query: 123 }, executor })).rejects.toMatchObject({
      code: "input-resolution-failed",
    });

    await expect(
      runFlow(doc, { params: { query: "ok", extra: "nope" }, executor }),
    ).rejects.toMatchObject({ code: "input-resolution-failed" });
    expect(executor.navigate).not.toHaveBeenCalled();
  });

  it("enforces runtime locator match counts and strict output type checks", async () => {
    const ambiguous = createSpyExecutor({
      countLocator: vi.fn(async () => 2),
    });
    const doc: FlowDocument = {
      name: "counted-flow",
      locators: { btn: '[data-testid="btn"]' },
      steps: [{ id: "c1", action: "click", target: "$btn" }],
    };
    await expect(runFlow(doc, { executor: ambiguous.executor })).rejects.toMatchObject({
      code: "locator-refused",
      stepId: "c1",
    });
    expect(ambiguous.executor.click).not.toHaveBeenCalled();

    const badOutputExec = createSpyExecutor({
      evalJs: vi.fn(async () => "not-a-number"),
    });
    const badOutputDoc: FlowDocument = {
      name: "typed-output",
      outputs: { total: { type: "number", from: "eval_js.e1" } },
      steps: [{ id: "e1", read: "eval_js", expr: "1 + 1" }],
    };
    await expect(runFlow(badOutputDoc, { executor: badOutputExec.executor })).rejects.toMatchObject(
      {
        code: "output-type-mismatch",
        stepId: "e1",
      },
    );
  });

  it("builds a complete dry-run plan via planFlowRun without executing steps", () => {
    const plan = planFlowRun(FULL_FLOW, { params: { user: "Grace" } });
    expect(plan.ok).toBe(true);
    expect(plan.dryRun).toBe(true);
    expect(plan.flow).toBe("full-flow");
    expect(plan.resolvedInputs).toEqual({
      user: "Grace",
      count: 3,
      flag: true,
      other: "SHOULD_NOT_EXPAND",
    });
    expect(plan.steps).toHaveLength(FULL_FLOW.steps.length);
    expect(plan.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);
  });
});

describe("runFlow chooseOption exactness", () => {
  it("passes the step's exact to the executor", async () => {
    const { executor, calls } = createSpyExecutor();
    await runFlow(
      {
        name: "pick",
        locators: { combo: { selector: "#c", durability: "verified-durable" } },
        steps: [{ id: "p1", action: "chooseOption", target: "$combo", value: "Eng", exact: false }],
      },
      { executor },
    );
    expect(calls.find((c) => c.op === "chooseOption")?.args).toMatchObject({ exact: false });
  });
});

describe("runFlow select values", () => {
  const run = async (step: { value?: string; values?: string[] }) => {
    const { executor, calls } = createSpyExecutor();
    await runFlow(
      {
        name: "pick",
        locators: { city: { selector: "#c", durability: "verified-durable" } },
        steps: [{ id: "s1", action: "select", target: "$city", ...step }],
      },
      { executor },
    );
    return calls.find((c) => c.op === "select")?.args;
  };

  it("takes `values` as written", async () => {
    expect(await run({ values: ["Portland, OR", ""] })).toMatchObject({
      values: ["Portland, OR", ""],
    });
  });

  it("still splits a comma-joined `value`", async () => {
    expect(await run({ value: "us, ca" })).toMatchObject({ values: ["us", "ca"] });
  });
});
