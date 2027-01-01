// Unit-test the figma plugin handlers against a mocked `api.callTool`.
// No real Figma page is needed — the eval_js round-trip is mocked.

import { describe, it, expect } from "vitest";
import registerDefault, { handlers, register } from "./index.js";

type ToolRes = {
  content: ReadonlyArray<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
};

type CallToolFn = (name: string, args?: Record<string, unknown>) => Promise<ToolRes>;

function evalEnvelope(value: unknown): ToolRes {
  return { content: [{ type: "text", text: JSON.stringify({ ok: true, value }) }] };
}

function makeApi(callTool: CallToolFn) {
  return {
    namespace: "figma",
    declaredCapabilities: ["eval", "canvas"],
    registerTool: () => undefined,
    callTool,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  } as never;
}

function parseFirst(res: {
  content: ReadonlyArray<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return JSON.parse(first.text!) as Record<string, unknown>;
}

// A loaded page answers the typeof probe with true and everything else with `page`.
function loadedApi(page: unknown, seen: string[] = []) {
  return makeApi(async (name, args) => {
    expect(name).toBe("eval_js");
    const expr = (args as { expr: string }).expr;
    if (expr.includes("typeof figma")) return evalEnvelope(true);
    seen.push(expr);
    return evalEnvelope(page);
  });
}

function failingEvalApi(response: ToolRes) {
  return makeApi(async (name, args) => {
    expect(name).toBe("eval_js");
    const expr = (args as { expr: string }).expr;
    if (expr.includes("typeof figma")) return evalEnvelope(true);
    return response;
  });
}

const node = { id: "1:2", name: "Rect", type: "RECTANGLE", x: 10, y: 20, width: 100, height: 50 };

interface HappyRow {
  label: string;
  tool: keyof typeof handlers;
  args: Record<string, unknown>;
  page: unknown;
  expected: Record<string, unknown>;
}

interface NotLoadedRow {
  label: string;
  tool: keyof typeof handlers;
  args: Record<string, unknown>;
}

interface BadArgRow {
  label: string;
  tool: keyof typeof handlers;
  args: unknown;
}

describe("@browxai/plugin-figma handlers", () => {
  it.each<HappyRow>([
    {
      label: "get_selection returns the parsed selection",
      tool: "get_selection",
      args: {},
      page: { nodes: [node] },
      expected: { ok: true, nodes: [node] },
    },
    {
      label: "get_viewport returns center and zoom",
      tool: "get_viewport",
      args: {},
      page: { center: { x: 100, y: 200 }, zoom: 1.5 },
      expected: { ok: true, center: { x: 100, y: 200 }, zoom: 1.5 },
    },
    {
      label: "select_node returns ok and nodeId",
      tool: "select_node",
      args: { nodeId: "1:2" },
      page: { found: true, nodeId: "1:2" },
      expected: { ok: true, nodeId: "1:2" },
    },
    {
      label: "move_node returns the post-move position",
      tool: "move_node",
      args: { nodeId: "1:2", dx: 10, dy: 20 },
      page: { found: true, nodeId: "1:2", x: 110, y: 220 },
      expected: { ok: true, nodeId: "1:2", x: 110, y: 220 },
    },
  ])("$label", async (row) => {
    const res = await handlers[row.tool](loadedApi(row.page), row.args);
    expect(parseFirst(res)).toEqual(row.expected);
  });

  it("create_rectangle returns nodeId and sends a fill for fillColor", async () => {
    const seen: string[] = [];
    const res = await handlers.create_rectangle(loadedApi({ nodeId: "1:99" }, seen), {
      x: 0,
      y: 0,
      width: 100,
      height: 50,
      fillColor: { r: 1, g: 0.5, b: 0 },
    });
    expect(parseFirst(res)).toEqual({ ok: true, nodeId: "1:99" });
    expect(seen.at(-1)).toContain("rect.fills");
    expect(seen.at(-1)).toContain("createRectangle");
  });

  it("create_rectangle without fillColor omits rect.fills and resizes the rectangle", async () => {
    const seen: string[] = [];
    const res = await handlers.create_rectangle(loadedApi({ nodeId: "1:100" }, seen), {
      x: 12,
      y: 24,
      width: 100,
      height: 50,
    });
    expect(parseFirst(res)).toEqual({ ok: true, nodeId: "1:100" });
    expect(seen.at(-1)).not.toContain("rect.fills");
    expect(seen.at(-1)).toContain("rect.resize(100, 50)");
  });

  it("select_node and move_node quote nodeId via JSON.stringify", async () => {
    const seen: string[] = [];
    const trickyId = `1:"2'\\3`;
    await handlers.select_node(loadedApi({ found: true, nodeId: trickyId }, seen), {
      nodeId: trickyId,
    });
    await handlers.move_node(loadedApi({ found: true, nodeId: trickyId, x: 5, y: 6 }, seen), {
      nodeId: trickyId,
      dx: 5,
      dy: 6,
    });
    expect(seen[0]).toContain(`figma.getNodeById(${JSON.stringify(trickyId)})`);
    expect(seen[1]).toContain(`figma.getNodeById(${JSON.stringify(trickyId)})`);
  });

  it.each<NotLoadedRow>([
    { label: "get_selection", tool: "get_selection", args: {} },
    { label: "get_viewport", tool: "get_viewport", args: {} },
    { label: "select_node", tool: "select_node", args: { nodeId: "1:2" } },
    { label: "move_node", tool: "move_node", args: { nodeId: "1:2", dx: 10, dy: 20 } },
    {
      label: "create_rectangle",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: 100, height: 50 },
    },
  ])("$label returns figma-not-loaded when probe returns false", async (row) => {
    const api = makeApi(async () => evalEnvelope(false));
    const parsed = parseFirst(await handlers[row.tool](api, row.args));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("figma-not-loaded");
  });

  it("returns eval-failed when probe eval_js fails", async () => {
    const api = makeApi(async () => ({
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "boom" }) }],
    }));
    const parsed = parseFirst(await handlers.get_selection(api, {}));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("eval-failed");
  });

  it.each<BadArgRow>([
    { label: "select_node when nodeId is missing", tool: "select_node", args: {} },
    { label: "select_node when nodeId is empty", tool: "select_node", args: { nodeId: "" } },
    { label: "select_node when nodeId is not a string", tool: "select_node", args: { nodeId: 42 } },
    { label: "move_node when nodeId is missing", tool: "move_node", args: { dx: 10, dy: 20 } },
    {
      label: "move_node when nodeId is empty",
      tool: "move_node",
      args: { nodeId: "", dx: 10, dy: 20 },
    },
    { label: "move_node when dx is missing", tool: "move_node", args: { nodeId: "1:2", dy: 0 } },
    {
      label: "move_node when dx is not a number",
      tool: "move_node",
      args: { nodeId: "1:2", dx: "10", dy: 0 },
    },
    { label: "move_node when dy is missing", tool: "move_node", args: { nodeId: "1:2", dx: 10 } },
    {
      label: "move_node when dy is not a number",
      tool: "move_node",
      args: { nodeId: "1:2", dx: 10, dy: null },
    },
    {
      label: "create_rectangle when x is not a number",
      tool: "create_rectangle",
      args: { x: "0", y: 0, width: 100, height: 50 },
    },
    {
      label: "create_rectangle when y is missing",
      tool: "create_rectangle",
      args: { x: 0, width: 100, height: 50 },
    },
    {
      label: "create_rectangle when width is zero",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: 0, height: 50 },
    },
    {
      label: "create_rectangle when width is negative",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: -10, height: 50 },
    },
    {
      label: "create_rectangle when height is zero",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: 100, height: 0 },
    },
    {
      label: "create_rectangle when height is negative",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: 100, height: -5 },
    },
    {
      label: "create_rectangle when fillColor channel is missing",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: 100, height: 50, fillColor: { r: 1, b: 0 } },
    },
    {
      label: "create_rectangle when fillColor channel is not a number",
      tool: "create_rectangle",
      args: { x: 0, y: 0, width: 100, height: 50, fillColor: { r: 1, g: "0.5", b: 0 } },
    },
  ])("returns bad-arg without calling api.callTool: $label", async (row) => {
    let calls = 0;
    const api = makeApi(async () => {
      calls += 1;
      return evalEnvelope(true);
    });
    const parsed = parseFirst(await handlers[row.tool](api, row.args));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("bad-arg");
    expect(calls).toBe(0);
  });

  it("select_node returns node-not-found when getNodeById returns null", async () => {
    const parsed = parseFirst(
      await handlers.select_node(loadedApi({ found: false }), { nodeId: "missing" }),
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("node-not-found");
  });

  it("move_node returns node-not-found when getNodeById returns null", async () => {
    const parsed = parseFirst(
      await handlers.move_node(loadedApi({ found: false }), { nodeId: "missing", dx: 5, dy: 10 }),
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("node-not-found");
  });

  it.each<{ label: string; response: ToolRes; errorMatch: string }>([
    {
      label: "eval_js envelope ok:false",
      response: {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: "page threw" }) }],
      },
      errorMatch: "page threw",
    },
    {
      label: "invalid JSON envelope",
      response: { content: [{ type: "text", text: "{not-json" }] },
      errorMatch: "parse failure",
    },
    {
      label: "empty content array",
      response: { content: [] },
      errorMatch: "no text content",
    },
    {
      label: "non-text content item",
      response: { content: [{ type: "image", data: "", mimeType: "image/png" }] },
      errorMatch: "no text content",
    },
  ])("returns eval-failed on $label", async ({ response, errorMatch }) => {
    const parsed = parseFirst(await handlers.get_selection(failingEvalApi(response), {}));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("eval-failed");
    expect(String(parsed.error)).toContain(errorMatch);
  });
});

describe("@browxai/plugin-figma register()", () => {
  it("registers 5 namespaced tools with inputSchemas and default === register", () => {
    expect(registerDefault).toBe(register);
    const schemas = new Map<string, Record<string, unknown> | undefined>();
    const fakeApi = {
      namespace: "figma",
      declaredCapabilities: ["eval", "canvas"],
      registerTool: (name: string, def: { inputSchema?: Record<string, unknown> }) => {
        schemas.set(name, def.inputSchema);
      },
      callTool: async () => ({ content: [] }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    };
    register(fakeApi);
    expect([...schemas.keys()].sort()).toEqual([
      "figma.create_rectangle",
      "figma.get_selection",
      "figma.get_viewport",
      "figma.move_node",
      "figma.select_node",
    ]);
    expect(schemas.get("figma.get_selection")).toEqual({});
    expect(schemas.get("figma.get_viewport")).toEqual({});
    expect(schemas.get("figma.select_node")).toMatchObject({
      type: "object",
      properties: { nodeId: { type: "string" } },
      required: ["nodeId"],
    });
    expect(schemas.get("figma.move_node")).toMatchObject({
      type: "object",
      properties: { nodeId: { type: "string" }, dx: { type: "number" }, dy: { type: "number" } },
      required: ["nodeId", "dx", "dy"],
    });
    expect(schemas.get("figma.create_rectangle")).toMatchObject({
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        width: { type: "number" },
        height: { type: "number" },
        fillColor: {
          type: "object",
          properties: { r: { type: "number" }, g: { type: "number" }, b: { type: "number" } },
          required: ["r", "g", "b"],
        },
      },
      required: ["x", "y", "width", "height"],
    });
  });
});
