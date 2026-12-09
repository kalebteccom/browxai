// Architecture and equivalence invariants for `BROWX_TOOL_PROFILE=agy-compact`.
//
// Pins all five guarantees required for tight-budget MCP clients (Antigravity ACP):
//   1. Every tool descriptor in `agy-compact` serializes (`{ name, description, inputSchema }`)
//      to <= 1,100 UTF-8 bytes, total count <= 30, and every `CORE_TOOLS` entry is present.
//   2. Validation equivalence: compact schemas keep 100% of JSON Schema validation keywords
//      1:1 with the full schemas and accept/reject the exact same inputs.
//   3. Default / `full` / `core` profiles remain completely unchanged.
//   4. Capability gating holds identically in `agy-compact` (both direct server and
//      `browxai bridge` projection never advertise a tool whose capability is off).
//   5. Both standalone/daemon (`createServer` + `createClientServer`) and `browxai bridge`
//      with `BROWX_TOOL_PROFILE=agy-compact` project `tools/list` cleanly while leaving
//      default `browxai bridge` and `tools/call` untouched.

import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { createClientServer } from "../../src/cli/serve-client.js";
import { listenPrivate } from "../../src/cli/serve-socket.js";
import { runBridge, type BridgeIo } from "../../src/cli/bridge.js";
import { SocketTransport } from "../../src/transport/socket-transport.js";
import {
  AGY_COMPACT_MAX_TOOL_BYTES,
  compactToolDescriptor,
  toolDescriptorBytes,
} from "../../src/util/tool-compact.js";
import { CORE_TOOLS, TOOL_CATALOG_TOOL } from "../../src/util/tool-profile.js";

type BrowxServer = Awaited<ReturnType<typeof createServer>>;
type ToolEntry = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
};

const DEFAULTS = "read,navigation,action,human";
const AGY_MAX_TOOL_COUNT = 30;
const opened: Array<{ server: BrowxServer; client: Client; ws: string }> = [];

async function connect(env: { toolProfile?: string; toolList?: string; capabilities?: string }) {
  const keys = [
    "BROWX_TOOL_PROFILE",
    "BROWX_TOOL_LIST",
    "BROWX_CAPABILITIES",
    "BROWX_WORKSPACE",
  ] as const;
  const previous = keys.map((k) => process.env[k]);
  const set = (k: (typeof keys)[number], v: string | undefined) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };
  const ws = mkdtempSync(join(tmpdir(), "browxai-agy-compact-"));
  set("BROWX_TOOL_PROFILE", env.toolProfile);
  set("BROWX_TOOL_LIST", env.toolList);
  set("BROWX_CAPABILITIES", env.capabilities);
  set("BROWX_WORKSPACE", ws);
  let server: BrowxServer;
  try {
    server = await createServer({ headless: true });
  } finally {
    keys.forEach((k, i) => set(k, previous[i]));
  }
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  await server.start(serverEnd);
  const client = new Client({ name: "agy-compact-test", version: "0" });
  await client.connect(clientEnd);
  opened.push({ server, client, ws });
  return { server, client };
}

afterAll(async () => {
  for (const { server, client, ws } of opened) {
    await client.close().catch(() => undefined);
    await server.shutdown().catch(() => undefined);
    rmSync(ws, { recursive: true, force: true });
  }
});

function bodyOf(res: unknown): Record<string, unknown> {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content;
  const first = content?.[0];
  return JSON.parse(first?.type === "text" ? (first.text ?? "{}") : "{}") as Record<
    string,
    unknown
  >;
}

// Minimal JSON Schema validator covering every validation keyword emitted by Zod
// across the browxai core tool surface. Used to prove compact and full schemas
// accept and reject the exact same payloads.
const SUPPORTED_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "enum",
  "const",
  "items",
  "additionalProperties",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "anyOf",
  "oneOf",
  "allOf",
  "propertyNames",
  "description",
]);

function collectSchemaKeywords(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectSchemaKeywords(item, out);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    out.add(k);
    if (k === "properties" && v !== null && typeof v === "object" && !Array.isArray(v)) {
      for (const propSchema of Object.values(v as Record<string, unknown>)) {
        collectSchemaKeywords(propSchema, out);
      }
    } else {
      collectSchemaKeywords(v, out);
    }
  }
}

function matchesType(value: unknown, type: string): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object")
    return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "null") return value === null;
  return false;
}

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const LITERAL_KEYS = new Set(["enum", "const", "default", "examples"]);

/** Independent structural check: verifies that `compactNode` keeps every non-prose
 *  JSON Schema key (types, required, enums, literals, bounds, property keys, nested
 *  subschemas) 1:1 with `fullNode` and removes string `description` prose, without
 *  calling the production `compactInputSchema` function. */
function assertSchemaStructurallyEquivalent(
  fullNode: unknown,
  compactNode: unknown,
  path: string,
): void {
  if (Array.isArray(fullNode)) {
    expect(Array.isArray(compactNode), `${path} array`).toBe(true);
    const compactArr = compactNode as unknown[];
    expect(compactArr.length, `${path} length`).toBe(fullNode.length);
    for (let i = 0; i < fullNode.length; i++) {
      assertSchemaStructurallyEquivalent(fullNode[i], compactArr[i], `${path}[${i}]`);
    }
    return;
  }
  if (fullNode === null || typeof fullNode !== "object") {
    expect(compactNode, path).toEqual(fullNode);
    return;
  }
  expect(
    compactNode !== null && typeof compactNode === "object" && !Array.isArray(compactNode),
    path,
  ).toBe(true);
  const fullObj = fullNode as Record<string, unknown>;
  const compactObj = compactNode as Record<string, unknown>;
  const expectedKeys = Object.keys(fullObj)
    .filter((k) => !(k === "description" && typeof fullObj[k] === "string"))
    .sort();
  expect(Object.keys(compactObj).sort(), `${path} keys`).toEqual(expectedKeys);
  expect(typeof compactObj.description, `${path} no prose description`).not.toBe("string");

  for (const key of expectedKeys) {
    const fv = fullObj[key];
    const cv = compactObj[key];
    if (LITERAL_KEYS.has(key)) {
      expect(cv, `${path}.${key} literal`).toEqual(fv);
    } else if (
      SCHEMA_MAP_KEYS.has(key) &&
      fv !== null &&
      typeof fv === "object" &&
      !Array.isArray(fv)
    ) {
      expect(
        cv !== null && typeof cv === "object" && !Array.isArray(cv),
        `${path}.${key} map`,
      ).toBe(true);
      const fullMap = fv as Record<string, unknown>;
      const compactMap = cv as Record<string, unknown>;
      expect(Object.keys(compactMap).sort(), `${path}.${key} map keys`).toEqual(
        Object.keys(fullMap).sort(),
      );
      for (const propName of Object.keys(fullMap)) {
        assertSchemaStructurallyEquivalent(
          fullMap[propName],
          compactMap[propName],
          `${path}.${key}.${propName}`,
        );
      }
    } else {
      assertSchemaStructurallyEquivalent(fv, cv, `${path}.${key}`);
    }
  }
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function validateSchema(schema: Record<string, unknown>, value: unknown): boolean {
  if (typeof schema.type === "string" && !matchesType(value, schema.type)) return false;
  if ("const" in schema && !deepEqualJson(value, schema.const)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqualJson(entry, value))) {
    return false;
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => validateSchema(sub as Record<string, unknown>, value))) {
      return false;
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const hits = schema.oneOf.filter((sub) =>
      validateSchema(sub as Record<string, unknown>, value),
    ).length;
    if (hits !== 1) return false;
  }
  if (Array.isArray(schema.allOf)) {
    if (!schema.allOf.every((sub) => validateSchema(sub as Record<string, unknown>, value))) {
      return false;
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum)
      return false;
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum)
      return false;
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      for (const item of value) {
        if (!validateSchema(schema.items as Record<string, unknown>, item)) return false;
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !(req in obj)) return false;
      }
    }
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const propNames =
      schema.propertyNames && typeof schema.propertyNames === "object"
        ? (schema.propertyNames as Record<string, unknown>)
        : undefined;
    for (const [k, v] of Object.entries(obj)) {
      if (propNames && !validateSchema(propNames, k)) return false;
      if (Object.hasOwn(props, k)) {
        if (!validateSchema(props[k]!, v)) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === "object" &&
        !validateSchema(schema.additionalProperties as Record<string, unknown>, v)
      ) {
        return false;
      }
    }
  }
  return true;
}

describe("agy-compact profile: size budget and tool set", () => {
  it("lists every core tool plus tool_catalog, <= 30 tools, each strictly <= 1,100 UTF-8 bytes", async () => {
    const { client, server } = await connect({
      toolProfile: "agy-compact",
      capabilities: DEFAULTS,
    });
    const tools = (await client.listTools()).tools as ToolEntry[];
    const names = tools.map((t) => t.name);

    expect(tools.length).toBeLessThanOrEqual(AGY_MAX_TOOL_COUNT);
    expect(names.sort()).toEqual([...CORE_TOOLS, TOOL_CATALOG_TOOL].sort());
    expect(server.toolProfile).toBe("agy-compact");

    for (const tool of tools) {
      const bytes = toolDescriptorBytes(tool);
      expect(
        bytes,
        `${tool.name} exceeded ${AGY_COMPACT_MAX_TOOL_BYTES}B (${bytes}B)`,
      ).toBeLessThanOrEqual(AGY_COMPACT_MAX_TOOL_BYTES);
      expect(typeof tool.description).toBe("string");
      expect((tool.description ?? "").length, `${tool.name} description`).toBeGreaterThan(0);
    }

    // tool_catalog runs and reports the agy-compact profile
    const catalog = await client.callTool({ name: TOOL_CATALOG_TOOL, arguments: {} });
    expect(catalog.isError).not.toBe(true);
    expect(bodyOf(catalog).profile).toBe("agy-compact");
  });
});

describe("agy-compact profile: schema and validation equivalence", () => {
  it("matches full schemas 1:1 on all validation keywords and accepts/rejects identical inputs", async () => {
    const compactConn = await connect({ toolProfile: "agy-compact", capabilities: DEFAULTS });
    const coreConn = await connect({ toolProfile: "core", capabilities: DEFAULTS });

    const compactTools = new Map(
      ((await compactConn.client.listTools()).tools as ToolEntry[]).map((t) => [t.name, t]),
    );
    const coreTools = new Map(
      ((await coreConn.client.listTools()).tools as ToolEntry[]).map((t) => [t.name, t]),
    );

    expect([...compactTools.keys()].sort()).toEqual([...coreTools.keys()].sort());

    const observedKeywords = new Set<string>();
    for (const [name, fullTool] of coreTools) {
      const compactTool = compactTools.get(name)!;
      collectSchemaKeywords(fullTool.inputSchema, observedKeywords);
      // Independent 1:1 structural equivalence check (no self-assertion against compactInputSchema)
      assertSchemaStructurallyEquivalent(fullTool.inputSchema, compactTool.inputSchema, name);
    }
    const unsupported = [...observedKeywords].filter((k) => !SUPPORTED_KEYWORDS.has(k));
    expect(unsupported, "validator covers every keyword in core schemas").toEqual([]);

    // Literal `description` keys inside const/enum/default/examples must remain intact
    // and preserve exact validation equivalence.
    const literalFull = {
      name: "literal_probe",
      description: "Tool with literal description values.",
      inputSchema: {
        type: "object",
        description: "Outer prose",
        properties: {
          fixed: { const: { description: "exact" }, description: "Fixed prose" },
          choice: { enum: [{ description: "a" }, { description: "b" }], description: "Enum prose" },
          fallback: {
            type: "object",
            default: { description: "def" },
            examples: [{ description: "ex" }],
            description: "Default prose",
          },
        },
        required: ["fixed", "choice"],
      },
    };
    const literalCompact = compactToolDescriptor(literalFull) as ToolEntry;
    assertSchemaStructurallyEquivalent(
      literalFull.inputSchema,
      literalCompact.inputSchema,
      "literal_probe",
    );
    const literalValid = { fixed: { description: "exact" }, choice: { description: "a" } };
    const literalInvalid = [
      { fixed: {}, choice: { description: "a" } },
      { fixed: { description: "exact" }, choice: {} },
      { fixed: { description: "other" }, choice: { description: "b" } },
    ];
    expect(validateSchema(literalFull.inputSchema, literalValid)).toBe(true);
    expect(validateSchema(literalCompact.inputSchema, literalValid)).toBe(true);
    for (const bad of literalInvalid) {
      expect(validateSchema(literalFull.inputSchema, bad)).toBe(false);
      expect(validateSchema(literalCompact.inputSchema, bad)).toBe(false);
    }

    const fixtures: Array<{
      tool: string;
      valid: Array<Record<string, unknown>>;
      invalid: Array<Record<string, unknown>>;
    }> = [
      {
        tool: "click",
        valid: [
          { ref: "e1" },
          { selector: "#ok", button: "right", force: true, dispatch: "direct", mode: "none" },
          { coords: { x: 10, y: 20.5 }, timeoutMs: 1000, maxResultTokens: 500 },
        ],
        invalid: [
          { button: "invalid-btn" },
          { dispatch: "raw" },
          { coords: { x: 10 } },
          { coords: { x: "10", y: 20 } },
          { force: "yes" },
          { timeoutMs: 0 },
          { timeoutMs: 3_600_001 },
          { maxResultTokens: 20_001 },
        ],
      },
      {
        tool: "fill_form",
        valid: [
          { fields: [{ ref: "e1", value: "hello" }] },
          {
            fields: [
              { selector: "#a", value: "x" },
              { named: "email", value: "a@b.c" },
            ],
            submit: { ref: "e9" },
            mode: "tree_diff",
          },
        ],
        invalid: [
          {},
          { fields: [] },
          { fields: [{ ref: "e1" }] },
          { fields: [{ value: 123 }] },
          { fields: [{ value: "ok" }], submit: { ref: 99 } },
          { fields: [{ value: "ok" }], mode: "bad" },
        ],
      },
      {
        tool: "scroll",
        valid: [
          { to: "bottom" },
          { by: { x: 0, y: 300 }, intoView: false },
          { ref: "e2", mode: "scoped_snapshot" },
        ],
        invalid: [
          { to: "diagonal" },
          { by: { y: "300" } },
          { intoView: "no" },
          { maxResultTokens: 0 },
        ],
      },
      {
        tool: "navigate",
        valid: [
          { url: "https://example.com" },
          { url: "https://example.com", mode: "full", timeoutMs: 5000 },
        ],
        invalid: [{}, { url: 42 }, { url: "https://example.com", mode: "never" }],
      },
      {
        tool: "screenshot",
        valid: [{}, { fullPage: true, format: "jpeg", quality: 80, scale: "css" }],
        invalid: [{ fullPage: "true" }, { format: "bmp" }, { quality: 101 }, { scale: "retina" }],
      },
      {
        tool: "verify_count",
        valid: [
          { selector: ".row", n: 3 },
          { text: "Item", n: 0 },
        ],
        invalid: [{ selector: ".row" }, { selector: ".row", n: "3" }, { selector: ".row", n: -1 }],
      },
      {
        tool: "tool_catalog",
        valid: [{}, { capability: "eval" }],
        invalid: [{ capability: 123 }, { capability: true }],
      },
    ];

    for (const f of fixtures) {
      const fullSchema = coreTools.get(f.tool)!.inputSchema;
      const compactSchema = compactTools.get(f.tool)!.inputSchema;
      for (const payload of f.valid) {
        const fullOk = validateSchema(fullSchema, payload);
        const compactOk = validateSchema(compactSchema, payload);
        expect(fullOk, `${f.tool} full valid ${JSON.stringify(payload)}`).toBe(true);
        expect(compactOk, `${f.tool} compact valid ${JSON.stringify(payload)}`).toBe(fullOk);
      }
      for (const payload of f.invalid) {
        const fullOk = validateSchema(fullSchema, payload);
        const compactOk = validateSchema(compactSchema, payload);
        expect(fullOk, `${f.tool} full invalid ${JSON.stringify(payload)}`).toBe(false);
        expect(compactOk, `${f.tool} compact invalid ${JSON.stringify(payload)}`).toBe(fullOk);
      }
    }

    // Wire-level runtime validation equivalence on an invalid argument
    const compactErr = await compactConn.client.callTool({
      name: "tool_catalog",
      arguments: { capability: 123 },
    });
    const coreErr = await coreConn.client.callTool({
      name: "tool_catalog",
      arguments: { capability: 123 },
    });
    expect(compactErr.isError).toBe(true);
    expect(coreErr.isError).toBe(true);
  });
});

describe("agy-compact profile: default profiles unchanged and capability gating identical", () => {
  it("leaves unset/full and core listings untouched with full prose descriptions", async () => {
    const unset = await connect({ toolList: "enabled", capabilities: DEFAULTS });
    const explicitFull = await connect({
      toolProfile: "full",
      toolList: "enabled",
      capabilities: DEFAULTS,
    });
    const core = await connect({ toolProfile: "core", capabilities: DEFAULTS });

    const unsetTools = (await unset.client.listTools()).tools as ToolEntry[];
    const fullTools = (await explicitFull.client.listTools()).tools as ToolEntry[];
    const coreTools = (await core.client.listTools()).tools as ToolEntry[];

    expect(JSON.stringify(fullTools)).toBe(JSON.stringify(unsetTools));
    expect(unsetTools.length).toBeGreaterThan(100);
    // Core keeps full descriptions and per-property descriptions (e.g. click is well over 1,100 B)
    const coreClick = coreTools.find((t) => t.name === "click")!;
    expect(toolDescriptorBytes(coreClick)).toBeGreaterThan(AGY_COMPACT_MAX_TOOL_BYTES);
    const fullClick = unsetTools.find((t) => t.name === "click")!;
    expect(JSON.stringify(coreClick)).toBe(JSON.stringify(fullClick));
  });

  it("enforces identical capability gates on direct server (listing and call refusal)", async () => {
    const narrow = "read,navigation,human";
    const compact = await connect({
      toolProfile: "agy-compact",
      toolList: "enabled",
      capabilities: narrow,
    });
    const full = await connect({
      toolProfile: "full",
      toolList: "enabled",
      capabilities: narrow,
    });

    const compactNames = (await compact.client.listTools()).tools.map((t) => t.name);
    expect(compactNames).not.toContain("click");
    expect(compactNames).toContain("snapshot");
    expect(compactNames).toContain("navigate");
    expect(compactNames).toContain(TOOL_CATALOG_TOOL);

    // Calling a gated tool returns the exact same refusal and hint
    const compactRefusal = await compact.client.callTool({
      name: "click",
      arguments: { selector: "#x" },
    });
    const fullRefusal = await full.client.callTool({
      name: "click",
      arguments: { selector: "#x" },
    });
    expect(compactRefusal.content).toEqual(fullRefusal.content);
    expect(bodyOf(compactRefusal).requiredCapability).toBe("action");
  });
});

describe("agy-compact profile: daemon socket and browxai bridge end-to-end", () => {
  type Msg = Record<string, unknown>;

  function fakeBridgeProcess(env: Record<string, string | undefined>) {
    const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
    const stdout = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    stdout.on("data", (chunk: Buffer) => out.push(chunk.toString("utf8")));
    const io: BridgeIo = {
      env,
      stdin,
      stdout,
      stderr: (t) => void err.push(t),
      onStop: () => undefined,
    };
    return {
      io,
      stdin,
      err: () => err.join(""),
      messages: () =>
        out
          .join("")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Msg),
      send: (m: Msg) => stdin.write(`${JSON.stringify(m)}\n`),
    };
  }

  async function waitUntil(cond: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    // cap: ends at `deadline`.
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  async function startDaemonSocket(server: BrowxServer) {
    const dir = mkdtempSync(join(tmpdir(), "browx-agy-sock-"));
    const socketPath = join(dir, "browxai.sock");
    const sockets = new Set<Socket>();
    const netServer: NetServer = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      void createClientServer(server).connect(new SocketTransport(socket));
    });
    await listenPrivate(netServer, socketPath);
    return {
      socketPath,
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => netServer.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("projects a full daemon's tools/list through browxai bridge with BROWX_TOOL_PROFILE=agy-compact", async () => {
    // Full daemon with `action` disabled so we also prove daemon capability gating is authoritative.
    const { server: fullDaemonServer } = await connect({
      toolProfile: "full",
      toolList: "enabled",
      capabilities: "read,navigation,human",
    });
    const daemon = await startDaemonSocket(fullDaemonServer);
    try {
      const initMsg: Msg = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "agy-test", version: "1.0" },
        },
      };

      // 1. Bridge WITH BROWX_TOOL_PROFILE=agy-compact
      const compactBridge = fakeBridgeProcess({
        BROWX_SOCKET: daemon.socketPath,
        BROWX_TOOL_PROFILE: "agy-compact",
      });
      const compactDone = runBridge([], compactBridge.io);
      compactBridge.send(initMsg);
      await waitUntil(() => compactBridge.messages().length === 1, "compact bridge init");
      compactBridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      compactBridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      compactBridge.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "click", arguments: { selector: "#btn" } },
      });
      await waitUntil(() => compactBridge.messages().length === 3, "compact bridge list+call");
      const compactList = (
        compactBridge.messages().find((m) => m.id === 2)!.result as { tools: ToolEntry[] }
      ).tools;
      expect(compactList.length).toBeLessThanOrEqual(AGY_MAX_TOOL_COUNT);
      expect(compactList.length).toBeGreaterThan(0);
      // Daemon omitted `click` (`action` capability off) -> bridge must NOT re-add it
      expect(compactList.map((t) => t.name)).not.toContain("click");
      expect(compactList.map((t) => t.name)).toContain("snapshot");
      expect(compactList.map((t) => t.name)).toContain("navigate");
      expect(compactList.map((t) => t.name)).not.toContain("get_config");
      for (const tool of compactList) {
        expect(toolDescriptorBytes(tool), tool.name).toBeLessThanOrEqual(
          AGY_COMPACT_MAX_TOOL_BYTES,
        );
      }
      // tools/call still hits the daemon's capability gate unchanged
      const callResp = compactBridge.messages().find((m) => m.id === 3)!.result;
      expect(bodyOf(callResp).requiredCapability).toBe("action");
      compactBridge.stdin.end();
      expect(await compactDone).toBe(0);
      expect(compactBridge.err()).toBe("");

      // 2. Bridge WITHOUT BROWX_TOOL_PROFILE passes the daemon's full listing through unchanged
      const plainBridge = fakeBridgeProcess({ BROWX_SOCKET: daemon.socketPath });
      const plainDone = runBridge([], plainBridge.io);
      plainBridge.send(initMsg);
      await waitUntil(() => plainBridge.messages().length === 1, "plain bridge init");
      plainBridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      await waitUntil(() => plainBridge.messages().length === 2, "plain bridge list");
      const plainList = (
        plainBridge.messages().find((m) => m.id === 2)!.result as { tools: ToolEntry[] }
      ).tools;
      expect(plainList.length).toBeGreaterThan(50);
      expect(plainList.map((t) => t.name)).toContain("get_config");
      const plainSnapshot = plainList.find((t) => t.name === "snapshot")!;
      expect(toolDescriptorBytes(plainSnapshot)).toBeGreaterThan(AGY_COMPACT_MAX_TOOL_BYTES);
      plainBridge.stdin.end();
      expect(await plainDone).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it("emits compact descriptors directly from createClientServer when daemon runs agy-compact", async () => {
    const { server: compactDaemonServer } = await connect({
      toolProfile: "agy-compact",
      toolList: "enabled",
      capabilities: DEFAULTS,
    });
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    const clientServer = createClientServer(compactDaemonServer);
    await clientServer.connect(serverEnd);
    const client = new Client({ name: "socket-compact-test", version: "0" });
    await client.connect(clientEnd);
    try {
      const tools = (await client.listTools()).tools as ToolEntry[];
      expect(tools.length).toBeLessThanOrEqual(AGY_MAX_TOOL_COUNT);
      expect(tools.map((t) => t.name).sort()).toEqual([...CORE_TOOLS, TOOL_CATALOG_TOOL].sort());
      for (const tool of tools) {
        expect(toolDescriptorBytes(tool), tool.name).toBeLessThanOrEqual(
          AGY_COMPACT_MAX_TOOL_BYTES,
        );
        expect(Buffer.byteLength(JSON.stringify(tool), "utf8"), tool.name).toBeLessThanOrEqual(
          AGY_COMPACT_MAX_TOOL_BYTES,
        );
      }
    } finally {
      await client.close();
      await clientServer.close();
    }
  });
});
