import { BlockList, isIP } from "node:net";
import { createContext, Script } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { evaluatePredicate, type Predicate } from "../util/predicates.js";
import { compileFlowToMcp } from "./compile-mcp.js";
import { locatorExprFromSelector } from "./compile-primitives.js";
import { compileFlowToTs } from "./compile-ts.js";
import { parseFlowDocument } from "./yaml.js";
import type { FlowDocument, FlowStep } from "./schema.js";

type Runner = (page: unknown, inputs?: object, options?: object) => Promise<unknown>;

/** The compiled module's exported runner, run against a stub page. */
function load(doc: FlowDocument): Runner {
  const out = compileFlowToTs(doc);
  const source = out.code.replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function("createContext", "Script", `${js}; return ${out.functionName};`)(
    createContext,
    Script,
  ) as Runner;
}

function locator(over: Record<string, unknown> = {}) {
  return {
    count: async () => 1,
    innerText: async () => "Total 42",
    evaluate: async () => undefined,
    click: async () => undefined,
    ...over,
  };
}

const page = (loc: object, over: Record<string, unknown> = {}) => ({
  locator: () => loc,
  getByRole: () => loc,
  ...over,
});

const flow = (steps: FlowStep[]): FlowDocument => ({
  name: "parity-flow",
  locators: { box: { selector: "#box", onMiss: "warn" } },
  steps,
});

const assertion = (predicate: Predicate, target?: string): FlowStep => ({
  id: "check_1",
  action: "assert",
  ...(target !== undefined ? { target } : {}),
  expect: { predicate },
});

describe("compiled predicates", () => {
  const key = "element.displayText";
  const cases: Predicate[] = [
    { kind: "contains", key, value: 42 },
    { kind: "notContains", key, value: 42 },
    { kind: "contains", key, value: true },
    { kind: "notContains", key, value: true },
    { kind: "equals", key: "element.value", value: null },
    { kind: "notEquals", key, value: "Total 42" },
    { kind: "exists", key: "element.value" },
    { kind: "matches", key, value: "(" },
    { kind: "not", predicates: [{ kind: "matches", key, value: "Total \\d+" }] },
    { kind: "between", key: `${key}.length`, lo: 1, hi: 8 },
  ];

  it.each(cases)("agrees with the runner on %o", async (predicate) => {
    const expected = evaluatePredicate(predicate, {
      element: { displayText: "Total 42", value: null },
    }).ok;
    const run = load(flow([assertion(predicate)]))(page(locator()));
    if (expected) await expect(run).resolves.toEqual({});
    else await expect(run).rejects.toThrow("predicate did not hold");
  });

  it("fails an assert whose target matches no element", async () => {
    const run = load(flow([assertion({ kind: "notContains", key, value: "Error" }, "$box")]));
    await expect(run(page(locator({ count: async () => 0 })))).rejects.toThrow(
      "matched no element",
    );
  });

  it("puts the preceding eval_js result in actionResult", async () => {
    const predicate: Predicate = { kind: "notEquals", key: "actionResult.state", value: "broken" };
    const run = load(
      flow([{ id: "eval_1", read: "eval_js", expr: "state()" }, assertion(predicate)]),
    );
    const answering = (state: string) => page(locator(), { evaluate: async () => ({ state }) });
    await expect(run(answering("ready"))).resolves.toEqual({});
    await expect(run(answering("broken"))).rejects.toThrow("predicate did not hold");
  });

  it("refuses to compile an actionResult it cannot reproduce", () => {
    const predicate: Predicate = { kind: "notEquals", key: "actionResult.ok", value: false };
    const doc = flow([{ id: "click_1", action: "click", target: "$box" }, assertion(predicate)]);
    expect(() => compileFlowToTs(doc)).toThrow("cannot reproduce");
  });
});

describe("compiled chooseOption", () => {
  it("matches the option name exactly", () => {
    const step: FlowStep = { id: "pick_1", action: "chooseOption", target: "$box", value: "Blue" };
    expect(compileFlowToTs(flow([step])).code).toContain(
      'getByRole("option", { name: "Blue", exact: true })',
    );
  });
});

describe("compiled retry", () => {
  const step: FlowStep = {
    id: "click_1",
    action: "click",
    target: "$box",
    onError: "retry",
    retryDelayMs: 0,
  };
  const failing = (message: string) => {
    const click = vi.fn(async () => {
      throw new Error(message);
    });
    return { click, run: load(flow([step]))(page(locator({ click }))) };
  };

  it("does not repeat a click that may have been dispatched", async () => {
    const { click, run } = failing(
      "locator.click: Timeout 5ms exceeded.\n - locator resolved to <a>\n - performing click action",
    );
    await expect(run).rejects.toThrow("Timeout");
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("repeats a click on an element that was never found", async () => {
    const { click, run } = failing("locator.click: Timeout 5ms exceeded.\n - waiting for #box");
    await expect(run).rejects.toThrow("Timeout");
    expect(click).toHaveBeenCalledTimes(3);
  });
});

describe("generated MCP server", () => {
  it.each(["continue", "retry"] as const)(
    "stops on a refused navigation under %s",
    async (mode) => {
      const doc: FlowDocument = {
        name: "open-flow",
        steps: [{ id: "open_1", action: "navigate", value: "file:///x", onError: mode }],
      };
      const code = compileFlowToMcp(doc).code;
      const body = code.slice(
        code.indexOf("export type OpenFlowInputs"),
        code.indexOf("function checkRequired"),
      );
      const js = ts.transpileModule(body.replace(/^export /gm, ""), {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText;
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const run = new Function("BlockList", "isIP", "lookup", `${js}; return runOpenFlow;`)(
        BlockList,
        isIP,
        async () => [],
      ) as Runner;
      const onStepError = vi.fn();
      await expect(run({}, {}, { onStepError })).rejects.toThrow("navigation refused");
      expect(onStepError).not.toHaveBeenCalled();
    },
  );
});

describe("find with a target", () => {
  it("is refused at load", () => {
    const result = parseFlowDocument(
      'name: f\nlocators:\n  b: "#b"\nsteps:\n  - id: s\n    read: find\n    query: q\n    target: $b\n',
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain("takes no `target`");
  });
});

describe("compiled predicate, locator, and extract hardening", () => {
  it("does not leak prototype properties through resolveFlowPredicateKey", async () => {
    const run = load(flow([assertion({ kind: "exists", key: "element.toString" })]));
    await expect(run(page(locator()))).rejects.toThrow("predicate did not hold");
  });

  it("unescapes role names in a single pass and avoids extract/find var collisions", () => {
    const doc: FlowDocument = {
      name: "hardened-flow",
      locators: {
        weird_btn: 'role=button[name="a\\\\\\"b"]',
        root_box: '[data-testid="root"]',
      },
      steps: [
        { id: "c1", action: "click", target: "$weird_btn" },
        {
          id: "foo",
          read: "extract",
          target: "$root_box",
          schema: {
            type: "object",
            properties: {
              ["__proto__"]: { type: "string", "x-browx-source": { selector: "span" } },
            },
          },
        },
        { id: "foo_root", read: "eval_js", expr: "1" },
      ],
    };
    const { code } = compileFlowToTs(doc);
    expect(code).toContain('page.getByRole("button", { name: "a\\\\\\"b" })');
    expect(code).toContain('["__proto__"]:');
    expect(code).toContain("const step_foo_root_2: unknown =");
  });

  it("names an image by the role Playwright knows", () => {
    expect(locatorExprFromSelector('role=image[name="Logo"]')).toBe(
      'page.getByRole("img", { name: "Logo" })',
    );
    expect(locatorExprFromSelector("role=image")).toBe('page.getByRole("img")');
  });
});

describe("compiled chooseOption exactness", () => {
  it("follows the step's exact, as `browxai run` does", () => {
    const step: FlowStep = {
      id: "pick_1",
      action: "chooseOption",
      target: "$box",
      value: "Eng",
      exact: false,
    };
    expect(compileFlowToTs(flow([step])).code).toContain('{ name: "Eng", exact: false }');
  });
});

describe("compiled select", () => {
  it("passes `values` through unsplit", () => {
    const step: FlowStep = { id: "s1", action: "select", target: "$box", values: ["Portland, OR"] };
    expect(compileFlowToTs(flow([step])).code).toContain('.selectOption(["Portland, OR"]);');
  });
});

describe("compiled secret aliases", () => {
  it.each<FlowStep>([
    { id: "f1", action: "fill", target: "$box", value: "<PASSWORD>" },
    { id: "p1", action: "press", value: "<OTP>" },
  ])("are refused, as secret inputs are: $action", (step) => {
    expect(() => compileFlowToTs(flow([step]))).toThrow("secret alias(es)");
  });
});
