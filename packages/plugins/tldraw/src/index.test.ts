// Unit-test the tldraw plugin handlers against a mocked `api.callTool`.

import { runInNewContext } from "node:vm";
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
    namespace: "tldraw",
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
    if (expr.includes("typeof window.editor")) return evalEnvelope(true);
    seen.push(expr);
    return evalEnvelope(page);
  });
}

function failingEvalApi(response: ToolRes) {
  return makeApi(async (name, args) => {
    expect(name).toBe("eval_js");
    const expr = (args as { expr: string }).expr;
    if (expr.includes("typeof window.editor")) return evalEnvelope(true);
    return response;
  });
}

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

const shape = { id: "shape:1", type: "geo", x: 10, y: 20, props: { w: 100, h: 50 } };

describe("@browxai/plugin-tldraw handlers", () => {
  it.each<HappyRow>([
    {
      label: "get_selected_shapes returns the parsed shapes",
      tool: "get_selected_shapes",
      args: {},
      page: { shapes: [shape] },
      expected: { ok: true, shapes: [shape] },
    },
    {
      label: "get_viewport returns bounds and zoom",
      tool: "get_viewport",
      args: {},
      page: { x: 0, y: 0, w: 1024, h: 768, zoom: 1.25 },
      expected: { ok: true, x: 0, y: 0, w: 1024, h: 768, zoom: 1.25 },
    },
    {
      label: "create_shape returns shapeId",
      tool: "create_shape",
      args: { type: "geo", x: 0, y: 0, props: { w: 10 } },
      page: { shapeId: "shape:99" },
      expected: { ok: true, shapeId: "shape:99" },
    },
    {
      label: "delete_shape returns ok and shapeId",
      tool: "delete_shape",
      args: { shapeId: "shape:1" },
      page: { found: true, deleted: true },
      expected: { ok: true, shapeId: "shape:1" },
    },
    {
      label: "select_shapes returns ok and shapeIds",
      tool: "select_shapes",
      args: { shapeIds: ["shape:1", "shape:2"] },
      page: { selected: ["shape:1", "shape:2"] },
      expected: { ok: true, shapeIds: ["shape:1", "shape:2"] },
    },
  ])("$label", async (row) => {
    const res = await handlers[row.tool](loadedApi(row.page), row.args);
    expect(parseFirst(res)).toEqual(row.expected);
  });

  // An editor that deletes only unlocked shapes, and none at all when read-only.
  function editorApi(shapes: Map<string, { locked: boolean }>, readOnly = false) {
    const editor = {
      getShape: (id: string) => shapes.get(id),
      deleteShapes: (ids: string[]) => {
        for (const id of ids) if (!readOnly && !shapes.get(id)?.locked) shapes.delete(id);
      },
    };
    return makeApi(async (_name, a) =>
      evalEnvelope(runInNewContext((a as { expr: string }).expr, { window: { editor } })),
    );
  }

  it.each([
    ["an open shape", "open", false, { ok: true, shapeId: "open" }],
    ["a locked shape", "locked", false, { ok: false, code: "delete-failed" }],
    ["a shape in a read-only editor", "open", true, { ok: false, code: "delete-failed" }],
    ["an unknown id", "gone", false, { ok: false, code: "shape-not-found" }],
  ])("delete_shape reports what happened to %s", async (_label, shapeId, readOnly, expected) => {
    const shapes = new Map([
      ["open", { locked: false }],
      ["locked", { locked: true }],
    ]);
    const res = await handlers.delete_shape(editorApi(shapes, readOnly), { shapeId });
    expect(parseFirst(res)).toMatchObject(expected);
  });

  it("escapes user strings via JSON.stringify in generated eval_js expressions", async () => {
    const seen: string[] = [];
    const trickyId = `shape:"1'\\2`;
    await handlers.create_shape(loadedApi({ shapeId: "shape:99" }, seen), {
      type: `geo"type`,
      x: 1,
      y: 2,
      props: { text: `hi "there"` },
    });
    await handlers.delete_shape(loadedApi({ found: true, deleted: true }, seen), {
      shapeId: trickyId,
    });
    await handlers.select_shapes(loadedApi({ selected: [trickyId] }, seen), {
      shapeIds: [trickyId],
    });
    expect(seen[0]).toContain(
      JSON.stringify({ type: `geo"type`, x: 1, y: 2, props: { text: `hi "there"` } }),
    );
    expect(seen[1]).toContain(`e.deleteShapes([${JSON.stringify(trickyId)}])`);
    expect(seen[2]).toContain(`e.setSelectedShapes(${JSON.stringify([trickyId])})`);
  });

  it.each<NotLoadedRow>([
    { label: "get_selected_shapes", tool: "get_selected_shapes", args: {} },
    { label: "get_viewport", tool: "get_viewport", args: {} },
    { label: "create_shape", tool: "create_shape", args: { type: "geo", x: 0, y: 0 } },
    { label: "delete_shape", tool: "delete_shape", args: { shapeId: "shape:1" } },
    { label: "select_shapes", tool: "select_shapes", args: { shapeIds: ["shape:1"] } },
  ])("$label returns tldraw-not-loaded when probe returns false", async (row) => {
    const api = makeApi(async () => evalEnvelope(false));
    const parsed = parseFirst(await handlers[row.tool](api, row.args));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("tldraw-not-loaded");
  });

  it("returns eval-failed when probe eval_js fails", async () => {
    const api = makeApi(async () => ({
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "boom" }) }],
    }));
    const parsed = parseFirst(await handlers.get_selected_shapes(api, {}));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("eval-failed");
  });

  it.each<BadArgRow>([
    { label: "create_shape when type is missing", tool: "create_shape", args: { x: 0, y: 0 } },
    {
      label: "create_shape when type is empty",
      tool: "create_shape",
      args: { type: "", x: 0, y: 0 },
    },
    {
      label: "create_shape when x is not a number",
      tool: "create_shape",
      args: { type: "geo", x: "0", y: 0 },
    },
    { label: "create_shape when y is missing", tool: "create_shape", args: { type: "geo", x: 0 } },
    {
      label: "create_shape when props is null",
      tool: "create_shape",
      args: { type: "geo", x: 0, y: 0, props: null },
    },
    {
      label: "create_shape when props is not an object",
      tool: "create_shape",
      args: { type: "geo", x: 0, y: 0, props: "bad" },
    },
    { label: "delete_shape when shapeId is missing", tool: "delete_shape", args: {} },
    { label: "delete_shape when shapeId is empty", tool: "delete_shape", args: { shapeId: "" } },
    {
      label: "delete_shape when shapeId is not a string",
      tool: "delete_shape",
      args: { shapeId: 42 },
    },
    { label: "select_shapes when shapeIds is missing", tool: "select_shapes", args: {} },
    {
      label: "select_shapes when shapeIds is not an array",
      tool: "select_shapes",
      args: { shapeIds: "shape:1" },
    },
    {
      label: "select_shapes when shapeIds contains a non-string",
      tool: "select_shapes",
      args: { shapeIds: ["shape:1", 99] },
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

  it("create_shape returns create-failed when no new shape id is detected", async () => {
    const parsed = parseFirst(
      await handlers.create_shape(loadedApi({ shapeId: null }), { type: "geo", x: 0, y: 0 }),
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("create-failed");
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
    const parsed = parseFirst(await handlers.get_selected_shapes(failingEvalApi(response), {}));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("eval-failed");
    expect(String(parsed.error)).toContain(errorMatch);
  });
});

describe("@browxai/plugin-tldraw register()", () => {
  it("registers 5 namespaced tools with inputSchemas and default === register", () => {
    expect(registerDefault).toBe(register);
    const schemas = new Map<string, Record<string, unknown> | undefined>();
    const fakeApi = {
      namespace: "tldraw",
      declaredCapabilities: ["eval", "canvas"],
      registerTool: (name: string, def: { inputSchema?: Record<string, unknown> }) => {
        schemas.set(name, def.inputSchema);
      },
      callTool: async () => ({ content: [] }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    };
    register(fakeApi);
    expect([...schemas.keys()].sort()).toEqual([
      "tldraw.create_shape",
      "tldraw.delete_shape",
      "tldraw.get_selected_shapes",
      "tldraw.get_viewport",
      "tldraw.select_shapes",
    ]);
    expect(schemas.get("tldraw.get_selected_shapes")).toEqual({});
    expect(schemas.get("tldraw.get_viewport")).toEqual({});
    expect(schemas.get("tldraw.create_shape")).toMatchObject({
      type: "object",
      properties: {
        type: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        props: { type: "object" },
      },
      required: ["type", "x", "y"],
    });
    expect(schemas.get("tldraw.delete_shape")).toMatchObject({
      type: "object",
      properties: { shapeId: { type: "string" } },
      required: ["shapeId"],
    });
    expect(schemas.get("tldraw.select_shapes")).toMatchObject({
      type: "object",
      properties: {
        shapeIds: { type: "array", items: { type: "string" } },
      },
      required: ["shapeIds"],
    });
  });
});
