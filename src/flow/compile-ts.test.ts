import { describe, expect, it } from "vitest";
import {
  FlowCompileError,
  YamlParseError,
  compileFlowToTs,
  parseFlowDocument,
  parseFlowYaml,
  parseTemplateSegments,
  type FlowDocument,
} from "./index.js";

const GMAIL_REPLY_FLOW: FlowDocument = {
  name: "gmail-reply",
  description: "Reply to a mail thread after guarding the subject",
  locators: {
    reply_button: {
      selector: 'role=button[name="Reply"]',
      durability: "verified-durable",
    },
    body_field: {
      selector: 'role=textbox[name="Message Body"]',
      durability: "verified-durable",
    },
    thread_subject: '[data-testid="thread-subject"]',
    send_button: '[data-testid="send-button"]',
  },
  inputs: {
    subject: { type: "string", required: true, description: "Thread subject to reply to" },
    body: { type: "string", required: true },
    replyAll: { type: "boolean", default: false },
    retries: { type: "number", default: 1 },
    note: { type: "string" },
  },
  outputs: {
    sent: { type: "boolean", from: "assert.send_confirmed" },
    recipients: { type: "array", from: "extract.recipient_list" },
  },
  steps: [
    {
      id: "open-1",
      action: "navigate",
      value: "https://mail.google.com/mail/u/0/#search/{{ subject }}",
    },
    {
      id: "guard-1",
      action: "assert",
      target: "$thread_subject",
      expect: { textIncludes: "{{ subject }}" },
      onFail: "abort",
    },
    {
      id: "recipient_list",
      read: "extract",
      schema: {
        type: "object",
        properties: {
          recipients: { type: "string", "x-browx-source": { selector: ".recipient" } },
          href: { type: "string", "x-browx-source": { selector: "a.sender", attr: "href" } },
        },
      },
    },
    { id: "click-reply", action: "click", target: "$reply_button" },
    { id: "fill-1", action: "fill", target: "$body_field", value: "{{ body }}" },
    { id: "click-send", action: "click", target: "$send_button" },
    {
      id: "send_confirmed",
      action: "assert",
      expect: {
        predicate: {
          kind: "and",
          predicates: [
            { kind: "contains", key: "element.displayText", value: "Message sent: {{ subject }}" },
            { kind: "exists", key: "element.displayText" },
          ],
        },
      },
      onFail: "abort",
    },
  ],
};

describe("compileFlowToTs - happy path and typed surfaces", () => {
  it("generates typed Inputs/Outputs interfaces, runner signature, interpolation, and outputs", () => {
    const res = compileFlowToTs(GMAIL_REPLY_FLOW);
    expect(res.suggestedFilename).toBe("gmail-reply.flow.ts");
    expect(res.functionName).toBe("runGmailReply");
    expect(res.inputsTypeName).toBe("GmailReplyInputs");
    expect(res.outputsTypeName).toBe("GmailReplyOutputs");
    expect(res.derivedCapabilities).toEqual(["navigation", "action", "read"]);

    expect(res.code).toContain('import type { Page, Locator } from "playwright-core";');
    expect(res.code).toContain("export interface GmailReplyInputs {");
    expect(res.code).toContain("subject: string;");
    expect(res.code).toContain("body: string;");
    expect(res.code).toContain("replyAll?: boolean;");
    expect(res.code).toContain("retries?: number;");
    expect(res.code).toContain("note?: string;");
    expect(res.code).toContain("export interface GmailReplyOutputs {");
    expect(res.code).toContain("sent: boolean;");
    expect(res.code).toContain("recipients: unknown[];");
    expect(res.code).toContain(
      "export async function runGmailReply(page: Page, inputs: GmailReplyInputs): Promise<GmailReplyOutputs> {",
    );
    // Defaults are materialized at runtime.
    expect(res.code).toContain("val_replyAll = false;");
    expect(res.code).toContain("val_retries = 1;");
    // Interpolation lowers via String(resolvedInputs.<name>) with JSON-escaped literals.
    expect(res.code).toContain(
      'await page.goto("https://mail.google.com/mail/u/0/#search/" + String(resolvedInputs.subject));',
    );
    expect(res.code).toContain(".fill(String(resolvedInputs.body));");
    expect(res.code).toContain('"Message sent: " + String(resolvedInputs.subject)');
    // Output bindings return step results.
    expect(res.code).toContain("sent: step_send_confirmed,");
    expect(res.code).toContain("recipients: step_recipient_list as unknown as unknown[],");
  });

  it("defaults inputs parameter to {} when no inputs are required", () => {
    const res = compileFlowToTs({
      name: "simple-nav",
      inputs: { flag: { type: "boolean", default: true } },
      steps: [{ id: "go-1", action: "navigate", value: "https://example.com" }],
    });
    expect(res.code).toContain(
      "export async function runSimpleNav(page: Page, inputs: SimpleNavInputs = {}): Promise<SimpleNavOutputs> {",
    );
    expect(res.code).toContain("export type SimpleNavOutputs = Record<string, never>;");
  });

  it("lowers every supported flow action, read, and assert step", () => {
    const allStepsFlow: FlowDocument = {
      name: "all-steps",
      locators: {
        btn: '[data-testid="btn"]',
        input_box: '[data-testid="input"]',
        dropdown: '[data-testid="select"]',
        combo: 'role=combobox[name="Status"]',
      },
      inputs: {
        term: { type: "string", required: true },
        opt: { type: "string", default: "open" },
        key: { type: "string", default: "Enter" },
      },
      outputs: {
        found: { type: "object", from: "find.find_1" },
        evalOut: { type: "string", from: "eval_js.eval_1" },
        snapOut: { type: "object", from: "snapshot.snap_1" },
        checked: { type: "boolean", from: "assert.assert_1" },
      },
      steps: [
        { id: "nav_1", action: "navigate", value: "https://example.com/?q={{ term }}" },
        { id: "click_1", action: "click", target: "$btn" },
        { id: "fill_1", action: "fill", target: "$input_box", value: "{{ term }}" },
        { id: "press_1", action: "press", target: "$input_box", value: "{{ key }}" },
        { id: "press_2", action: "press", value: "Escape" },
        { id: "hover_1", action: "hover", target: "$btn" },
        { id: "select_1", action: "select", target: "$dropdown", value: "a, b" },
        { id: "select_2", action: "select", target: "$dropdown", value: "{{ opt }}" },
        { id: "wait_1", action: "waitFor", value: "text:Ready {{ term }}" },
        { id: "wait_2", action: "waitFor", target: "$btn" },
        { id: "choose_1", action: "chooseOption", target: "$combo", value: "{{ opt }}" },
        { id: "back_1", action: "goBack" },
        { id: "fwd_1", action: "goForward" },
        { id: "find_1", read: "find", target: "$btn", query: "submit button" },
        { id: "snap_1", read: "snapshot", scope: "main" },
        { id: "eval_1", read: "eval_js", expr: "document.title" },
        {
          id: "assert_1",
          action: "assert",
          target: "$input_box",
          expect: {
            textIncludes: "{{ term }}",
            valueEquals: "{{ term }}",
            displayTextIncludes: "{{ term }}",
            controlDisplayTextIncludes: "{{ opt }}",
            containerTextIncludes: "Row",
            controlChanged: false,
          },
          onFail: "abort",
        },
      ],
    };

    const res = compileFlowToTs(allStepsFlow);
    expect(res.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);
    expect(res.code).toContain(".click();");
    expect(res.code).toContain(".fill(String(resolvedInputs.term));");
    expect(res.code).toContain(".press(String(resolvedInputs.key));");
    expect(res.code).toContain('await page.keyboard.press("Escape");');
    expect(res.code).toContain(".hover();");
    expect(res.code).toContain('.selectOption(["a","b"]);');
    expect(res.code).toContain(".selectOption((String(resolvedInputs.opt)).split");
    expect(res.code).toContain(
      'await page.getByText("Ready " + String(resolvedInputs.term)).filter({ visible: true }).first().waitFor({ state: "visible" });',
    );
    expect(res.code).toContain('.waitFor({ state: "visible" });');
    expect(res.code).toContain(
      'await page.getByRole("option", { name: String(resolvedInputs.opt) }).first().click();',
    );
    expect(res.code).toContain("await page.goBack();");
    expect(res.code).toContain("await page.goForward();");
    expect(res.code).toContain('await page.evaluate("document.title");');
    expect(res.code).toContain("WARNING: snapshot (scope: main)");
    expect(res.code).toContain("found: step_find_1 as unknown as Record<string, unknown>,");
    expect(res.code).toContain("evalOut: step_eval_1 as unknown as string,");
    expect(res.code).toContain("snapOut: step_snap_1 as unknown as Record<string, unknown>,");
    expect(res.code).toContain("checked: step_assert_1,");
  });
});

describe("compileFlowToTs - waitFor with plain text", () => {
  it("waits for the text when the step has no target", () => {
    const res = compileFlowToTs({
      name: "wait-flow",
      steps: [{ id: "wait_1", action: "waitFor", value: "Saved" }],
    });
    expect(res.code).toContain(
      'await page.getByText("Saved").filter({ visible: true }).first().waitFor({ state: "visible" });',
    );
  });
});

describe("compileFlowToTs - stability contract enforcement", () => {
  const fragileFlow: FlowDocument = {
    name: "fragile-flow",
    locators: {
      med_btn: 'role=button[name="Save"]',
      low_btn: "role=button",
    },
    steps: [
      { id: "s1", action: "click", target: "$med_btn" },
      { id: "s2", action: "click", target: "$low_btn" },
    ],
  };

  it("emits medium and low stability warnings plus runtime miss diagnostics by default", () => {
    const res = compileFlowToTs(fragileFlow);
    expect(res.warnings.some((w) => w.includes("medium-stability-locator"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("low-stability-locator"))).toBe(true);
    expect(res.code).toContain('// WARNING: medium stability locator "$med_btn"');
    expect(res.code).toContain('// WARNING: low stability locator "$low_btn"');
    expect(res.code).toContain("async function resolveFlowLocator(");
    expect(res.code).toContain('if (meta.onMiss === "refuse") throw new Error(msg);');
    expect(res.code).toContain("refusing to guess");
  });

  it("refuses compilation when strictStability is true and flow has low-stability locators", () => {
    expect(() => compileFlowToTs(fragileFlow, { strictStability: true })).toThrowError(
      FlowCompileError,
    );
    try {
      compileFlowToTs(fragileFlow, { strictStability: true });
    } catch (err) {
      expect(err).toBeInstanceOf(FlowCompileError);
      const ce = err as FlowCompileError;
      expect(ce.code).toBe("strict-stability-refused");
      expect(ce.diagnostics.some((d) => d.code === "low-stability-locator")).toBe(true);
    }
  });
});

describe("compileFlowToTs - injection safety", () => {
  it("escapes backticks, template expressions, comment closures, quotes, and line separators", () => {
    const evilFlow: FlowDocument = {
      name: "evil`*/\nprocess.exit(1)//",
      description: "desc */ process.exit(1) `${globalThis}`\u2028bad",
      locators: {
        box: '[data-testid="x` + process.exit(1) + `"]',
        role_btn: 'role=button[name="Click ${process.exit(1)} `now`"]',
      },
      inputs: {
        payload: {
          type: "string",
          default: "a\"b'c`d${process.exit(1)}\n*/\u2028\u2029",
          description: "evil */ comment\nbreakout",
        },
      },
      steps: [
        {
          id: "nav-1",
          action: "navigate",
          value: "https://example.com/?x=`${process.exit(1)}`&p={{ payload }}\n//evil",
        },
        {
          id: "fill-1",
          action: "fill",
          target: "$box",
          value: '`${process.exit(1)}` "quoted" {{ payload }}',
        },
        {
          id: "click-1",
          action: "click",
          target: "$role_btn",
        },
        {
          id: "assert-1",
          action: "assert",
          target: "$box",
          expect: {
            textIncludes: "*/`${process.exit(1)}`{{ payload }}",
          },
          onFail: "abort",
        },
      ],
    };

    const res = compileFlowToTs(evilFlow);
    // Raw unescaped line separators must never appear in generated code.
    expect(res.code).not.toContain("\u2028");
    expect(res.code).not.toContain("\u2029");
    // No unescaped JSDoc closing sequence from malicious description.
    expect(res.code).not.toContain("/** desc */ process.exit(1)");
    // No template literal execution lines; every string uses JSON double-quoted literals.
    for (const line of res.code.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("/**")) continue;
      expect(trimmed).not.toMatch(/^process\.exit\(1\)/);
      expect(trimmed).not.toMatch(/^breakout/);
      expect(trimmed).not.toMatch(/^bad$/);
    }
    expect(res.code).toContain("\\u2028\\u2029");
  });

  it("refuses prototype-polluting identifiers in inputs, outputs, and locators", () => {
    const protoInputs: Record<string, { type: "string" }> = {
      ["__proto__"]: { type: "string" },
    };
    expect(() =>
      compileFlowToTs({
        name: "proto-attack",
        inputs: protoInputs,
        steps: [{ id: "s1", action: "goBack" }],
      }),
    ).toThrowError(FlowCompileError);

    expect(() =>
      compileFlowToTs({
        name: "ctor-attack",
        locators: { constructor: '[data-testid="x"]' },
        steps: [{ id: "s1", action: "click", target: "$constructor" }],
      }),
    ).toThrowError(FlowCompileError);
  });
});

describe("parseFlowYaml and parseTemplateSegments", () => {
  it("parses RFC 0006 YAML with flow objects, comments, URL fragments, and block scalars", () => {
    const yamlText = `
# RFC 0006 flow example
name: gmail-reply
description: |
  Line one
  Line two
locators:
  reply_button: 'role=button[name="Reply"]'   # stability: medium
  thread_subject: '[data-testid="thread-subject"]'
inputs:
  subject: { type: string, required: true, description: "Thread subject" }
  replyAll: { type: boolean, default: false }
outputs:
  sent: { type: boolean, from: assert.guard-1 }
steps:
  - id: open-1
    action: navigate
    value: "https://mail.google.com/mail/u/0/#inbox"
  - id: guard-1
    action: assert
    target: $thread_subject
    expect: { textIncludes: "{{ subject }}" }
    onFail: abort
`;
    const parsed = parseFlowDocument(yamlText);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.flow.name).toBe("gmail-reply");
      expect(parsed.flow.description).toBe("Line one\nLine two\n");
      expect(parsed.flow.inputs.replyAll?.default).toBe(false);
      expect(parsed.flow.steps).toHaveLength(2);
    }
  });

  it("rejects __proto__, duplicate keys, anchors, aliases, and custom tags in YAML", () => {
    expect(() => parseFlowYaml("__proto__:\n  polluted: true\n")).toThrowError(YamlParseError);
    expect(() => parseFlowYaml("name: a\nname: b\n")).toThrowError(YamlParseError);
    expect(() => parseFlowYaml("name: &anchor foo\n")).toThrowError(YamlParseError);
    expect(() => parseFlowYaml("name: !custom foo\n")).toThrowError(YamlParseError);
  });

  it("gives a clear error when an unquoted {{ ... }} template starts a YAML value", () => {
    expect(() => parseFlowYaml("value: {{ body }}\n")).toThrowError(YamlParseError);
    expect(() => parseFlowYaml("value: {{ body }}\n")).toThrowError(/must|wrap it in quotes/i);
    expect(() => parseFlowYaml("value: {{ body }}\n")).toThrowError(/\{\{ \.\.\. \}\}/);

    // Also catches unquoted templates inside flow mappings.
    expect(() => parseFlowYaml("expect: { textIncludes: {{ subject }} }\n")).toThrowError(
      /wrap it in quotes/i,
    );

    // Fails closed via parseFlowDocument with the same clear diagnostic.
    const doc = parseFlowDocument(
      "name: t\nsteps:\n  - id: s1\n    action: fill\n    value: {{ body }}\n",
    );
    expect(doc.ok).toBe(false);
    if (!doc.ok) {
      expect(doc.issues[0]?.code).toBe("yaml-parse-error");
      expect(doc.issues[0]?.message).toContain('value: "{{ body }}"');
    }
  });

  it("exposes parseTemplateSegments as single source of truth for template syntax", () => {
    expect(parseTemplateSegments("https://x.test/{{ id }}?q={{ q }}")).toEqual([
      { kind: "literal", value: "https://x.test/" },
      { kind: "input", name: "id" },
      { kind: "literal", value: "?q=" },
      { kind: "input", name: "q" },
    ]);
  });
});
