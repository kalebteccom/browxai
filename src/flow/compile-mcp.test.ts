import { describe, expect, it } from "vitest";
import {
  FlowCompileError,
  buildMcpFlowDescriptor,
  compileFlow,
  compileFlowToMcp,
  type FlowDocument,
} from "./index.js";

const CONNECTOR_FLOW: FlowDocument = {
  name: "greenhouse-check",
  description: "Check candidate status on Greenhouse",
  locators: {
    search_box: '[data-testid="candidate-search"]',
    status_badge: {
      selector: 'role=status[name="Stage"]',
      durability: "verified-durable",
    },
  },
  inputs: {
    candidate: { type: "string", required: true, description: "Candidate email" },
    limit: { type: "number", default: 10 },
    includeArchived: { type: "boolean", default: false },
  },
  outputs: {
    matched: { type: "boolean", from: "assert.verify_stage" },
    title: { type: "string", from: "eval_js.read_title" },
  },
  steps: [
    { id: "open_1", action: "navigate", value: "https://app.greenhouse.io/people" },
    { id: "fill_1", action: "fill", target: "$search_box", value: "{{ candidate }}" },
    { id: "press_1", action: "press", target: "$search_box", value: "Enter" },
    {
      id: "verify_stage",
      action: "assert",
      target: "$status_badge",
      expect: { textIncludes: "{{ candidate }}" },
      onFail: "abort",
    },
    { id: "read_title", read: "eval_js", expr: "document.title" },
  ],
};

describe("buildMcpFlowDescriptor", () => {
  it("builds a strict JSON Schema MCP tool descriptor with derived capabilities and stability summary", () => {
    const desc = buildMcpFlowDescriptor(CONNECTOR_FLOW);
    expect(desc.name).toBe("greenhouse-check");
    expect(desc.description).toBe("Check candidate status on Greenhouse");
    expect(desc.inputSchema).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        candidate: { type: "string", description: "Candidate email" },
        limit: { type: "number", default: 10 },
        includeArchived: { type: "boolean", default: false },
      },
      required: ["candidate"],
    });
    expect(desc.defaults).toEqual({ limit: 10, includeArchived: false });
    expect(desc.outputBindings).toEqual({
      matched: { type: "boolean", from: "assert.verify_stage" },
      title: { type: "string", from: "eval_js.read_title" },
    });
    expect(desc.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);
    expect(desc.stabilitySummary).toEqual({
      total: 2,
      high: 1,
      medium: 1,
      low: 0,
      unverifiedDurability: 1,
    });
  });

  it("derives minimal capabilities without eval when flow has no eval_js step", () => {
    const navOnly: FlowDocument = {
      name: "nav-only",
      steps: [{ id: "open-1", action: "navigate", value: "https://example.com" }],
    };
    expect(buildMcpFlowDescriptor(navOnly).derivedCapabilities).toEqual(["navigation"]);

    const readOnly: FlowDocument = {
      name: "read-only",
      steps: [{ id: "snap-1", read: "snapshot" }],
    };
    expect(buildMcpFlowDescriptor(readOnly).derivedCapabilities).toEqual(["read"]);
  });

  it("emits string+pattern JSON Schema and requires secrets capability for type: secret inputs", () => {
    const withSecret: FlowDocument = {
      name: "login-flow",
      locators: { pw_input: '[data-testid="password"]' },
      inputs: {
        password: { type: "secret", required: true, description: "Account password" },
      },
      steps: [
        { id: "open-1", action: "navigate", value: "https://example.com/login" },
        { id: "fill-1", action: "fill", target: "$pw_input", value: "{{ password }}" },
      ],
    };

    const desc = buildMcpFlowDescriptor(withSecret);
    expect(desc.derivedCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
    expect(desc.inputSchema.properties.password).toEqual({
      type: "string",
      pattern: "^[A-Z][A-Z0-9_]*$",
      description:
        "Account password (registered secret alias name from register_secret; never pass a raw secret value)",
    });
    expect(desc.inputSchema.required).toEqual(["password"]);

    const unsafeSecret: FlowDocument = {
      name: "leak-flow",
      inputs: { password: { type: "secret", required: true } },
      steps: [{ id: "open-1", action: "navigate", value: "https://example.com/?p={{ password }}" }],
    };
    expect(() => buildMcpFlowDescriptor(unsafeSecret)).toThrowError(FlowCompileError);
    try {
      buildMcpFlowDescriptor(unsafeSecret);
    } catch (err) {
      const ce = err as FlowCompileError;
      expect(ce.code).toBe("secret-input-unsafe-sink");
    }
  });
});

describe("compileFlowToMcp", () => {
  it("emits a self-contained runnable MCP server with capability checks and embedded descriptor", () => {
    const res = compileFlowToMcp(CONNECTOR_FLOW);
    expect(res.suggestedFilename).toBe("greenhouse-check.mcp.ts");
    expect(res.descriptor.name).toBe("greenhouse-check");
    expect(res.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);
    expect(res.warnings.some((w) => w.includes("[eval-capability]"))).toBe(true);

    expect(res.code).toContain(
      'import { Server } from "@modelcontextprotocol/sdk/server/index.js";',
    );
    expect(res.code).toContain(
      'import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";',
    );
    expect(res.code).toContain("export const FLOW_DESCRIPTOR =");
    expect(res.code).toContain(
      'export const REQUIRED_CAPABILITIES: readonly string[] = ["navigation","action","read","eval"];',
    );
    expect(res.code).toContain("function checkRequiredCapabilities(");
    expect(res.code).toContain("export function createCompiledFlowServer(): Server {");
    expect(res.code).toContain("export async function startCompiledFlowServer(): Promise<void> {");
    expect(res.code).toContain("export async function runGreenhouseCheck(");
    // ListTools handler spreads inputSchema and clones readonly required tuple into a mutable string[].
    expect(res.code).toContain("...FLOW_DESCRIPTOR.inputSchema,");
    expect(res.code).toContain("required: [...FLOW_DESCRIPTOR.inputSchema.required],");
    expect(res.code).not.toContain("inputSchema: FLOW_DESCRIPTOR.inputSchema,");
  });

  it("escapes injection payloads inside MCP descriptor and server code safely", () => {
    const malicious: FlowDocument = {
      name: "tool`*/${process.exit(1)}",
      description: 'desc "quote" `${process.exit(1)}` */\nline2\u2028',
      inputs: {
        q: { type: "string", default: 'val`${process.exit(1)}`"\n*/' },
      },
      steps: [{ id: "s1", action: "navigate", value: "https://example.com/?q={{ q }}" }],
    };

    const res = compileFlowToMcp(malicious);
    expect(res.code).not.toContain("\u2028");
    expect(res.code).not.toContain("\u2029");
    expect(res.descriptor.name).toMatch(/^[A-Za-z0-9_-]+$/);
    // Descriptor JSON is safely serialized as a literal constant.
    expect(res.code).toContain(JSON.stringify(malicious.description).replace(/\u2028/g, "\\u2028"));
  });

  it("refuses low-stability locators when strictStability is true", () => {
    const lowFlow: FlowDocument = {
      name: "low-mcp",
      locators: { fragile: "div > button:nth-child(3)" },
      steps: [{ id: "c1", action: "click", target: "$fragile" }],
    };
    expect(() => compileFlowToMcp(lowFlow, { strictStability: true })).toThrowError(
      FlowCompileError,
    );
  });

  it("refuses standalone compilation with secret-input-requires-daemon when type: secret inputs exist", () => {
    const withSecret: FlowDocument = {
      name: "login-flow",
      locators: { pw_input: '[data-testid="password"]' },
      inputs: { password: { type: "secret", required: true } },
      steps: [
        { id: "open-1", action: "navigate", value: "https://example.com/login" },
        { id: "fill-1", action: "fill", target: "$pw_input", value: "{{ password }}" },
      ],
    };
    expect(() => compileFlowToMcp(withSecret)).toThrowError(FlowCompileError);
    try {
      compileFlowToMcp(withSecret);
    } catch (err) {
      const ce = err as FlowCompileError;
      expect(ce.code).toBe("secret-input-requires-daemon");
      expect(ce.message).toContain("browxai run");
      expect(ce.message).toContain("browxai serve --socket");
      expect(ce.message).toContain("SecretRegistry");
    }
  });
});

describe("compileFlow unified dispatcher", () => {
  it("dispatches both ts and mcp targets and returns unified result metadata", () => {
    const tsRes = compileFlow(CONNECTOR_FLOW, { target: "ts" });
    expect(tsRes.target).toBe("ts");
    expect(tsRes.suggestedFilename).toBe("greenhouse-check.flow.ts");
    expect(tsRes.descriptor).toBeUndefined();
    expect(tsRes.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);

    const mcpRes = compileFlow(CONNECTOR_FLOW, { target: "mcp" });
    expect(mcpRes.target).toBe("mcp");
    expect(mcpRes.suggestedFilename).toBe("greenhouse-check.mcp.ts");
    expect(mcpRes.descriptor?.name).toBe("greenhouse-check");
    expect(mcpRes.derivedCapabilities).toEqual(["navigation", "action", "read", "eval"]);
  });

  it("throws FlowCompileError on unknown target", () => {
    expect(() => compileFlow(CONNECTOR_FLOW, { target: "python" as unknown as "ts" })).toThrowError(
      FlowCompileError,
    );
  });
});
