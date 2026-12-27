// RFC 0006 Slice 2: MCP server flow compiler (`--target mcp`).
//
// Produces both:
//   1. `buildMcpFlowDescriptor(doc)`: pure JSON Schema MCP tool definition with
//      `additionalProperties: false`, required/default metadata, output bindings,
//      derived browxai capabilities, and locator stability summary.
//   2. `compileFlowToMcp(doc, options?)`: self-contained runnable MCP server
//      TypeScript module exposing the compiled flow as a single MCP tool,
//      enforcing derived capabilities fail-closed at call time and embedding the
//      typed runner emitted by `compile-ts.ts`.

import type { Capability } from "../util/capabilities.js";
import { resolveStepFailurePolicy, type FlowFailureMode } from "./failure-policy.js";
import { SECRET_ALIAS_RE, type FlowInputScalar } from "./interpolation.js";
import type { FlowDocument, FlowOutputType, NormalizedFlowDocument } from "./schema.js";
import type { FlowStalenessAssessment } from "./staleness.js";
import type { LocatorContractReport, LocatorContractSummary } from "./stability.js";
import {
  assertNoSecretInputsForStandaloneTarget,
  commentSafe,
  inputIsRequired,
  jsJson,
  jsString,
  prepareFlowForCompile,
  toMcpToolName,
  toSafeFilenameSlug,
  type CompileCommonOptions,
  type PreparedFlow,
} from "./compile-shared.js";
import { renderFlowRunnerBody } from "./compile-ts.js";

export type McpJsonSchemaType = "string" | "number" | "boolean";

export interface McpFlowInputProperty {
  type: McpJsonSchemaType;
  pattern?: string;
  description?: string;
  default?: FlowInputScalar;
}

const SECRET_SCHEMA_DESC_SUFFIX =
  "(registered secret alias name from register_secret; never pass a raw secret value)";

export interface McpFlowInputSchema {
  type: "object";
  additionalProperties: false;
  properties: Record<string, McpFlowInputProperty>;
  required: string[];
}

export interface McpFlowOutputBinding {
  type: FlowOutputType;
  from: string;
  description?: string;
}

export interface McpStepFailurePolicySummary {
  mode: FlowFailureMode;
  retries?: number;
  retryDelayMs?: number;
}

export interface McpFlowDescriptor {
  name: string;
  description: string;
  recordedAgainst?: string;
  inputSchema: McpFlowInputSchema;
  defaults: Record<string, FlowInputScalar>;
  outputBindings: Record<string, McpFlowOutputBinding>;
  derivedCapabilities: Capability[];
  stabilitySummary: LocatorContractSummary;
  stepFailurePolicies?: Record<string, McpStepFailurePolicySummary>;
}

export interface CompileMcpOptions extends CompileCommonOptions {
  /** Optional override for the exposed MCP tool name. */
  toolName?: string;
  /** Optional custom name for the embedded runner function. */
  functionName?: string;
}

export interface CompileMcpResult {
  code: string;
  suggestedFilename: string;
  descriptor: McpFlowDescriptor;
  warnings: string[];
  derivedCapabilities: Capability[];
  stability: LocatorContractReport;
  staleness: FlowStalenessAssessment;
}

function buildDescriptorFromPrepared(
  prepared: PreparedFlow,
  toolNameOverride?: string,
): McpFlowDescriptor {
  const { flow, stability, derivedCapabilities } = prepared;
  const toolName =
    toolNameOverride !== undefined && toolNameOverride.trim().length > 0
      ? toMcpToolName(toolNameOverride)
      : toMcpToolName(flow.name);

  const properties: Record<string, McpFlowInputProperty> = {};
  const required: string[] = [];
  const defaults: Record<string, FlowInputScalar> = {};

  for (const [name, spec] of Object.entries(flow.inputs)) {
    let prop: McpFlowInputProperty;
    if (spec.type === "secret") {
      const desc =
        spec.description !== undefined && spec.description.trim().length > 0
          ? `${spec.description} ${SECRET_SCHEMA_DESC_SUFFIX}`
          : `Secret alias handle ${SECRET_SCHEMA_DESC_SUFFIX}`;
      prop = {
        type: "string",
        pattern: SECRET_ALIAS_RE.source,
        description: desc,
        ...(spec.default !== undefined ? { default: spec.default } : {}),
      };
    } else {
      prop = {
        type: spec.type,
        ...(spec.description !== undefined ? { description: spec.description } : {}),
        ...(spec.default !== undefined ? { default: spec.default } : {}),
      };
    }
    properties[name] = prop;
    if (inputIsRequired(spec)) required.push(name);
    if (spec.default !== undefined) defaults[name] = spec.default;
  }

  const outputBindings: Record<string, McpFlowOutputBinding> = {};
  for (const [name, spec] of Object.entries(flow.outputs)) {
    outputBindings[name] = {
      type: spec.type,
      from: spec.from,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
    };
  }

  const stepFailurePolicies: Record<string, McpStepFailurePolicySummary> = {};
  for (const step of flow.steps) {
    const policy = resolveStepFailurePolicy(step);
    if (policy.mode !== "abort") {
      stepFailurePolicies[step.id] =
        policy.mode === "retry"
          ? { mode: "retry", retries: policy.retries, retryDelayMs: policy.retryDelayMs }
          : { mode: "continue" };
    }
  }

  return {
    name: toolName,
    description: flow.description ?? `Compiled browxai flow: ${flow.name}`,
    ...(flow.recordedAgainst !== undefined ? { recordedAgainst: flow.recordedAgainst } : {}),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties,
      required,
    },
    defaults,
    outputBindings,
    derivedCapabilities,
    stabilitySummary: stability.summary,
    ...(Object.keys(stepFailurePolicies).length > 0 ? { stepFailurePolicies } : {}),
  };
}

/** Build a pure JSON Schema MCP tool descriptor from a FlowDocument.
 *  Fails closed on invalid flows, unsafe secret sinks, unsafe identifiers, or
 *  strict stability violations. `type: "secret"` inputs emit string+pattern
 *  schemas for `register_secret` alias handles and require `"secrets"`. */
export function buildMcpFlowDescriptor(
  doc: FlowDocument | NormalizedFlowDocument,
  options: CompileMcpOptions = {},
): McpFlowDescriptor {
  const prepared = prepareFlowForCompile(doc, options);
  return buildDescriptorFromPrepared(prepared, options.toolName);
}

/** Compile a validated FlowDocument into a self-contained runnable MCP server
 *  TypeScript module exposing the flow as a single MCP tool. Fails closed with
 *  `secret-input-requires-daemon` if the flow declares any `type: "secret"`
 *  input, because standalone Playwright servers have no `register_secret` runtime. */
export function compileFlowToMcp(
  doc: FlowDocument | NormalizedFlowDocument,
  options: CompileMcpOptions = {},
): CompileMcpResult {
  const prepared = prepareFlowForCompile(doc, options);
  assertNoSecretInputsForStandaloneTarget(prepared.flow, "mcp");
  const descriptor = buildDescriptorFromPrepared(prepared, options.toolName);
  const runner = renderFlowRunnerBody(prepared, {
    target: "mcp",
    ...(options.functionName !== undefined ? { functionName: options.functionName } : {}),
  });

  const pwTypeImports = runner.usesLocatorType ? ", type Page, type Locator" : ", type Page";
  const serverName = `browxai-flow-${toSafeFilenameSlug(prepared.flow.name)}`;

  const header: string[] = [
    "// Generated by browxai compile --target mcp",
    `// Flow: ${commentSafe(prepared.flow.name)}`,
    ...(prepared.flow.recordedAgainst !== undefined
      ? [`// Recorded against: ${commentSafe(prepared.flow.recordedAgainst)}`]
      : []),
    `// MCP Tool: ${commentSafe(descriptor.name)}`,
    `// Derived capabilities: ${descriptor.derivedCapabilities.join(", ") || "none"}`,
    `// Locator stability summary: total=${descriptor.stabilitySummary.total}, high=${descriptor.stabilitySummary.high}, medium=${descriptor.stabilitySummary.medium}, low=${descriptor.stabilitySummary.low}, snapshotOnly=${descriptor.stabilitySummary.unverifiedDurability}`,
  ];
  for (const w of prepared.warnings) {
    header.push(`// WARNING: ${commentSafe(w)}`);
  }

  const lines: string[] = [
    ...header,
    "",
    'import { pathToFileURL } from "node:url";',
    ...runner.imports,
    'import { Server } from "@modelcontextprotocol/sdk/server/index.js";',
    'import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";',
    'import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";',
    `import { chromium${pwTypeImports} } from "playwright-core";`,
    "",
    `export const FLOW_DESCRIPTOR = ${jsJson(descriptor)} as const;`,
    `export const REQUIRED_CAPABILITIES: readonly string[] = ${jsJson(descriptor.derivedCapabilities)};`,
    `export const FLOW_WARNINGS: readonly string[] = ${jsJson(prepared.warnings)};`,
    'const DEFAULT_GRANTED_CAPABILITIES: readonly string[] = ["read", "navigation", "action", "human"];',
    "",
    ...runner.lines,
    "",
    "function checkRequiredCapabilities(env: NodeJS.ProcessEnv = process.env): string[] {",
    "  const raw = env.BROWX_CAPABILITIES?.trim();",
    "  const granted = new Set(",
    '    raw && raw.length > 0 ? raw.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_GRANTED_CAPABILITIES,',
    "  );",
    "  return REQUIRED_CAPABILITIES.filter((cap) => !granted.has(cap));",
    "}",
    "",
    "export function createCompiledFlowServer(): Server {",
    "  const server = new Server(",
    `    { name: ${jsString(serverName)}, version: "1.0.0" },`,
    "    { capabilities: { tools: {} } },",
    "  );",
    "",
    "  server.setRequestHandler(ListToolsRequestSchema, () => ({",
    "    tools: [",
    "      {",
    "        name: FLOW_DESCRIPTOR.name,",
    "        description: FLOW_DESCRIPTOR.description,",
    "        inputSchema: {",
    "          ...FLOW_DESCRIPTOR.inputSchema,",
    "          required: [...FLOW_DESCRIPTOR.inputSchema.required],",
    "        },",
    "      },",
    "    ],",
    "  }));",
    "",
    "  server.setRequestHandler(CallToolRequestSchema, async (request) => {",
    "    if (request.params.name !== FLOW_DESCRIPTOR.name) {",
    "      return {",
    "        isError: true,",
    '        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "Unknown tool: " + request.params.name }) }],',
    "      };",
    "    }",
    "    const missing = checkRequiredCapabilities();",
    "    if (missing.length > 0) {",
    "      return {",
    "        isError: true,",
    "        content: [",
    "          {",
    '            type: "text",',
    "            text: JSON.stringify({",
    "              ok: false,",
    '              error: "Missing required capabilities: " + missing.join(", ") + ". Grant them in BROWX_CAPABILITIES.",',
    "              missingCapabilities: missing,",
    "            }),",
    "          },",
    "        ],",
    "      };",
    "    }",
    `    const rawArgs = (request.params.arguments ?? {}) as unknown as ${runner.inputsTypeName};`,
    "    try {",
    "      resolveFlowInputsRuntime(rawArgs);",
    "    } catch (err) {",
    "      const message = err instanceof Error ? err.message : String(err);",
    "      return {",
    "        isError: true,",
    '        content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],',
    "      };",
    "    }",
    '    const headless = process.env.BROWX_HEADLESS !== "0" && process.env.BROWX_HEADLESS !== "false";',
    "    const browser = await chromium.launch({ headless });",
    "    try {",
    "      const context = await browser.newContext();",
    "      const page = await context.newPage();",
    ...(runner.usesFailurePolicy
      ? [
          "      const stepErrors: FlowStepError[] = [];",
          `      const outputs = await ${runner.functionName}(page, rawArgs, {`,
          "        onStepError: (stepError) => stepErrors.push(stepError),",
          "      });",
          "      return {",
          "        content: [",
          "          {",
          '            type: "text",',
          "            text: JSON.stringify(",
          "              stepErrors.length > 0 ? { ok: true, outputs, stepErrors } : { ok: true, outputs },",
          "            ),",
          "          },",
          "        ],",
          "      };",
        ]
      : [
          `      const outputs = await ${runner.functionName}(page, rawArgs);`,
          "      return {",
          '        content: [{ type: "text", text: JSON.stringify({ ok: true, outputs }) }],',
          "      };",
        ]),
    "    } catch (err) {",
    "      const message = err instanceof Error ? err.message : String(err);",
    "      return {",
    "        isError: true,",
    '        content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],',
    "      };",
    "    } finally {",
    "      await browser.close().catch(() => undefined);",
    "    }",
    "  });",
    "",
    "  return server;",
    "}",
    "",
    "export async function startCompiledFlowServer(): Promise<void> {",
    "  for (const warning of FLOW_WARNINGS) {",
    '    process.stderr.write("[flow-warning] " + warning + "\\n");',
    "  }",
    "  const server = createCompiledFlowServer();",
    "  const transport = new StdioServerTransport();",
    "  await server.connect(transport);",
    "}",
    "",
    "if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {",
    "  startCompiledFlowServer().catch((err) => {",
    "    const message = err instanceof Error ? err.message : String(err);",
    '    process.stderr.write("Compiled flow MCP server failed: " + message + "\\n");',
    "    process.exit(1);",
    "  });",
    "}",
    "",
  ];

  const slug = toSafeFilenameSlug(prepared.flow.name);
  return {
    code: lines.join("\n"),
    suggestedFilename: `${slug}.mcp.ts`,
    descriptor,
    warnings: prepared.warnings,
    derivedCapabilities: prepared.derivedCapabilities,
    stability: prepared.stability,
    staleness: prepared.staleness,
  };
}
