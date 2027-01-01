// Unit-test the example plugin handlers in isolation — no runtime,
// no server, no MCP transport. The keystone covers the
// register-through-MCP-end-to-end path; this file just proves the
// handlers themselves do what they say.

import { describe, it, expect } from "vitest";
import registerDefault, { handlers, register } from "./index.js";

function parseFirst(res: {
  content: ReadonlyArray<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return JSON.parse(first.text!) as Record<string, unknown>;
}

describe("@browxai/plugin-example handlers", () => {
  it.each([
    {
      label: "echo returns the provided msg string",
      run: () => handlers.echo({ msg: "hello" }),
      expected: { ok: true, result: "hello" },
    },
    {
      label: "echo defaults to empty string when msg is missing",
      run: () => handlers.echo({}),
      expected: { ok: true, result: "" },
    },
    {
      label: "echo defaults to empty string when msg is not a string",
      run: () => handlers.echo({ msg: 42 }),
      expected: { ok: true, result: "" },
    },
    {
      label: "echo defaults to empty string when args is undefined",
      run: () => handlers.echo(undefined),
      expected: { ok: true, result: "" },
    },
    {
      label: "add sums two numbers",
      run: () => handlers.add({ a: 2, b: 3 }),
      expected: { ok: true, sum: 5 },
    },
    {
      label: "add supports negative and fractional numbers",
      run: () => handlers.add({ a: -1.5, b: 4 }),
      expected: { ok: true, sum: 2.5 },
    },
    {
      label: "add defaults missing args to 0",
      run: () => handlers.add({}),
      expected: { ok: true, sum: 0 },
    },
    {
      label: "add defaults non-number a to 0",
      run: () => handlers.add({ a: "2", b: 3 }),
      expected: { ok: true, sum: 3 },
    },
    {
      label: "add defaults non-number b to 0",
      run: () => handlers.add({ a: 2, b: null }),
      expected: { ok: true, sum: 2 },
    },
    {
      label: "add defaults undefined args to 0",
      run: () => handlers.add(undefined),
      expected: { ok: true, sum: 0 },
    },
  ])("$label", async ({ run, expected }) => {
    expect(parseFirst(await run())).toEqual(expected);
  });

  it("now returns ISO + matching epochMs", async () => {
    const res = await handlers.now();
    const parsed = parseFirst(res);
    expect(parsed.ok).toBe(true);
    expect(typeof parsed.iso).toBe("string");
    expect(typeof parsed.epochMs).toBe("number");
    expect(Date.parse(parsed.iso as string)).toBe(parsed.epochMs);
  });
});

describe("@browxai/plugin-example register()", () => {
  it("registers the 3 namespaced tools with expected inputSchemas and default === register", () => {
    expect(registerDefault).toBe(register);
    const schemas = new Map<string, Record<string, unknown> | undefined>();
    const fakeApi = {
      namespace: "example",
      declaredCapabilities: [],
      registerTool: (name: string, def: { inputSchema?: Record<string, unknown> }) => {
        schemas.set(name, def.inputSchema);
      },
      callTool: async () => ({ content: [] }),
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    };
    register(fakeApi);
    expect([...schemas.keys()].sort()).toEqual(["example.add", "example.echo", "example.now"]);
    expect(schemas.get("example.echo")).toMatchObject({
      type: "object",
      properties: { msg: { type: "string" } },
      required: ["msg"],
    });
    expect(schemas.get("example.add")).toMatchObject({
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    });
    expect(schemas.get("example.now")).toEqual({});
  });
});
