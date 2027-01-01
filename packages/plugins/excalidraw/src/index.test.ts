// Unit-test the excalidraw plugin handlers against a mocked `api.callTool`.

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
    namespace: "excalidraw",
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
    if (expr.includes("typeof window.excalidrawAPI")) return evalEnvelope(true);
    seen.push(expr);
    return evalEnvelope(page);
  });
}

function failingEvalApi(response: ToolRes) {
  return makeApi(async (name, args) => {
    expect(name).toBe("eval_js");
    const expr = (args as { expr: string }).expr;
    if (expr.includes("typeof window.excalidrawAPI")) return evalEnvelope(true);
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

const element = { id: "el1", type: "rectangle", x: 0, y: 0, width: 100, height: 50 };
const appState = { viewBackgroundColor: "#fff", viewModeEnabled: false, zoom: { value: 1 } };

describe("@browxai/plugin-excalidraw handlers", () => {
  it.each<HappyRow>([
    {
      label: "get_scene_state returns the parsed scene state",
      tool: "get_scene_state",
      args: {},
      page: { elements: [element], appState },
      expected: { ok: true, elements: [element], appState },
    },
    {
      label: "get_viewport returns scroll and zoom",
      tool: "get_viewport",
      args: {},
      page: { scrollX: 100, scrollY: 200, zoom: 2 },
      expected: { ok: true, scrollX: 100, scrollY: 200, zoom: 2 },
    },
    {
      label: "add_element returns elementId",
      tool: "add_element",
      args: { type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
      page: { elementId: "abc-123" },
      expected: { ok: true, elementId: "abc-123" },
    },
    {
      label: "delete_element returns ok and elementId",
      tool: "delete_element",
      args: { elementId: "el1" },
      page: { removed: 1 },
      expected: { ok: true, elementId: "el1" },
    },
    {
      label: "set_scroll returns the new scroll position",
      tool: "set_scroll",
      args: { scrollX: 50, scrollY: 75 },
      page: { scrollX: 50, scrollY: 75 },
      expected: { ok: true, scrollX: 50, scrollY: 75 },
    },
  ])("$label", async (row) => {
    const res = await handlers[row.tool](loadedApi(row.page), row.args);
    expect(parseFirst(res)).toEqual(row.expected);
  });

  it("add_element forwards passthrough props and explicit id in eval_js expression", async () => {
    const seen: string[] = [];
    const res = await handlers.add_element(loadedApi({ elementId: "custom-1" }, seen), {
      type: "rectangle",
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      id: "custom-1",
      strokeColor: "#1e1e1e",
    });
    expect(parseFirst(res)).toEqual({ ok: true, elementId: "custom-1" });
    expect(seen.at(-1)).toContain('"id":"custom-1"');
    expect(seen.at(-1)).toContain('"strokeColor":"#1e1e1e"');
  });

  // Runs the tool's expression against a scene, and returns the element it stored.
  async function stored(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    let scene: unknown[] = [{ id: "first" }];
    const window = {
      excalidrawAPI: {
        getSceneElements: () => scene,
        updateScene: (next: { elements: unknown[] }) => {
          scene = next.elements;
        },
      },
    };
    const api = makeApi(async (_name, a) =>
      evalEnvelope(runInNewContext((a as { expr: string }).expr, { window })),
    );
    expect(parseFirst(await handlers.add_element(api, args)).ok).toBe(true);
    expect(scene).toHaveLength(2);
    return JSON.parse(JSON.stringify(scene[1])) as Record<string, unknown>;
  }

  it("add_element stores every field the renderer reads, with the caller's values on top", async () => {
    const box = { type: "rectangle", x: 1, y: 2, width: 30, height: 40 };
    const plain = await stored(box);
    expect(plain).toMatchObject({
      ...box,
      angle: 0,
      strokeColor: "#1e1e1e",
      backgroundColor: "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 1,
      opacity: 100,
      groupIds: [],
      frameId: null,
      roundness: null,
      version: 1,
      versionNonce: 0,
      isDeleted: false,
      boundElements: null,
      link: null,
      locked: false,
    });
    expect(plain.seed).toBeGreaterThan(0);
    expect(typeof plain.id).toBe("string");
    expect(await stored({ ...box, opacity: 40, groupIds: ["g"] })).toMatchObject({
      opacity: 40,
      groupIds: ["g"],
    });
  });

  it.each([
    ["text", { text: "hi" }, { text: "hi", originalText: "hi", fontSize: 20, lineHeight: 1.25 }],
    [
      "line",
      {},
      {
        points: [
          [0, 0],
          [30, 40],
        ],
        endArrowhead: null,
      },
    ],
    [
      "arrow",
      {},
      {
        points: [
          [0, 0],
          [30, 40],
        ],
        endArrowhead: "arrow",
        elbowed: false,
      },
    ],
    [
      "freedraw",
      {},
      {
        points: [
          [0, 0],
          [30, 40],
        ],
        pressures: [],
        simulatePressure: true,
      },
    ],
    ["image", {}, { status: "pending", fileId: null, scale: [1, 1] }],
  ])("add_element gives a %s element its own fields", async (type, extra, expected) => {
    const element = await stored({ type, x: 0, y: 0, width: 30, height: 40, ...extra });
    expect(element).toMatchObject(expected);
  });

  it("delete_element quotes elementId via JSON.stringify", async () => {
    const seen: string[] = [];
    const trickyId = `el-"1'\\2`;
    const res = await handlers.delete_element(loadedApi({ removed: 1 }, seen), {
      elementId: trickyId,
    });
    expect(parseFirst(res)).toEqual({ ok: true, elementId: trickyId });
    expect(seen.at(-1)).toContain(`e.id !== ${JSON.stringify(trickyId)}`);
  });

  it("set_scroll embeds scrollX and scrollY coords in eval_js expression", async () => {
    const seen: string[] = [];
    const res = await handlers.set_scroll(loadedApi({ scrollX: -12, scrollY: 34.5 }, seen), {
      scrollX: -12,
      scrollY: 34.5,
    });
    expect(parseFirst(res)).toEqual({ ok: true, scrollX: -12, scrollY: 34.5 });
    expect(seen.at(-1)).toContain("scrollX: -12, scrollY: 34.5");
  });

  it.each<NotLoadedRow>([
    { label: "get_scene_state", tool: "get_scene_state", args: {} },
    { label: "get_viewport", tool: "get_viewport", args: {} },
    {
      label: "add_element",
      tool: "add_element",
      args: { type: "rectangle", x: 0, y: 0, width: 100, height: 50 },
    },
    { label: "delete_element", tool: "delete_element", args: { elementId: "el1" } },
    { label: "set_scroll", tool: "set_scroll", args: { scrollX: 10, scrollY: 20 } },
  ])("$label returns excalidraw-not-loaded when probe returns false", async (row) => {
    const api = makeApi(async () => evalEnvelope(false));
    const parsed = parseFirst(await handlers[row.tool](api, row.args));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("excalidraw-not-loaded");
  });

  it("returns eval-failed when probe eval_js fails", async () => {
    const api = makeApi(async () => ({
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "boom" }) }],
    }));
    const parsed = parseFirst(await handlers.get_scene_state(api, {}));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("eval-failed");
  });

  it.each<BadArgRow>([
    {
      label: "add_element when type is missing",
      tool: "add_element",
      args: { x: 0, y: 0, width: 100, height: 50 },
    },
    {
      label: "add_element when type is empty",
      tool: "add_element",
      args: { type: "", x: 0, y: 0, width: 100, height: 50 },
    },
    {
      label: "add_element when x is not a number",
      tool: "add_element",
      args: { type: "rectangle", x: "0", y: 0, width: 100, height: 50 },
    },
    {
      label: "add_element when y is missing",
      tool: "add_element",
      args: { type: "rectangle", x: 0, width: 100, height: 50 },
    },
    {
      label: "add_element when width is not a number",
      tool: "add_element",
      args: { type: "rectangle", x: 0, y: 0, width: "100", height: 50 },
    },
    {
      label: "add_element when height is missing",
      tool: "add_element",
      args: { type: "rectangle", x: 0, y: 0, width: 100 },
    },
    {
      label: "delete_element when elementId is missing",
      tool: "delete_element",
      args: {},
    },
    {
      label: "delete_element when elementId is empty",
      tool: "delete_element",
      args: { elementId: "" },
    },
    {
      label: "delete_element when elementId is not a string",
      tool: "delete_element",
      args: { elementId: 123 },
    },
    {
      label: "set_scroll when scrollX is missing",
      tool: "set_scroll",
      args: { scrollY: 75 },
    },
    {
      label: "set_scroll when scrollX is not a number",
      tool: "set_scroll",
      args: { scrollX: "50", scrollY: 75 },
    },
    {
      label: "set_scroll when scrollY is missing",
      tool: "set_scroll",
      args: { scrollX: 50 },
    },
    {
      label: "set_scroll when scrollY is not a number",
      tool: "set_scroll",
      args: { scrollX: 50, scrollY: null },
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

  it("delete_element returns element-not-found when the element is absent", async () => {
    const parsed = parseFirst(
      await handlers.delete_element(loadedApi({ removed: 0 }), { elementId: "missing" }),
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("element-not-found");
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
    const parsed = parseFirst(await handlers.get_scene_state(failingEvalApi(response), {}));
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("eval-failed");
    expect(String(parsed.error)).toContain(errorMatch);
  });
});

describe("@browxai/plugin-excalidraw register()", () => {
  it("registers 5 namespaced tools with inputSchemas and default === register", () => {
    expect(registerDefault).toBe(register);
    const schemas = new Map<string, Record<string, unknown> | undefined>();
    const fakeApi = {
      namespace: "excalidraw",
      declaredCapabilities: ["eval", "canvas"],
      registerTool: (name: string, def: { inputSchema?: Record<string, unknown> }) => {
        schemas.set(name, def.inputSchema);
      },
      callTool: async () => ({ content: [] }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    };
    register(fakeApi);
    expect([...schemas.keys()].sort()).toEqual([
      "excalidraw.add_element",
      "excalidraw.delete_element",
      "excalidraw.get_scene_state",
      "excalidraw.get_viewport",
      "excalidraw.set_scroll",
    ]);
    expect(schemas.get("excalidraw.get_scene_state")).toEqual({});
    expect(schemas.get("excalidraw.get_viewport")).toEqual({});
    expect(schemas.get("excalidraw.add_element")).toMatchObject({
      type: "object",
      required: ["type", "x", "y", "width", "height"],
      additionalProperties: true,
    });
    expect(
      Object.keys(
        (schemas.get("excalidraw.add_element")?.properties as Record<string, unknown>) ?? {},
      ).sort(),
    ).toEqual(["height", "id", "type", "width", "x", "y"]);
    expect(schemas.get("excalidraw.delete_element")).toMatchObject({
      type: "object",
      properties: { elementId: { type: "string" } },
      required: ["elementId"],
    });
    expect(schemas.get("excalidraw.set_scroll")).toMatchObject({
      type: "object",
      properties: { scrollX: { type: "number" }, scrollY: { type: "number" } },
      required: ["scrollX", "scrollY"],
    });
  });
});
