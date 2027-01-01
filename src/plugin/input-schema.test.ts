import { describe, expect, it } from "vitest";
import { z } from "zod";

import { toToolInput } from "./input-schema.js";
import type { PluginJsonSchemaObject } from "./types.js";

const shapeOf = (schema: PluginJsonSchemaObject): z.ZodRawShape => {
  const input = toToolInput("p.t", schema);
  if (!input) throw new Error("expected a converted input");
  return input.shape;
};

const parse = (shape: z.ZodRawShape, value: unknown) => z.object(shape).safeParse(value);

describe("toToolInput", () => {
  it("leaves an undeclared schema undeclared", () => {
    expect(toToolInput("p.t", undefined)).toBeUndefined();
  });

  it("keeps an empty declaration empty, so an argless tool stays argless", () => {
    expect(toToolInput("p.t", {})).toEqual({ shape: {}, passthrough: false });
  });

  it("returns a shallow copy of a zod raw shape", () => {
    const shape = { msg: z.string() };
    const input = toToolInput("p.t", shape);
    expect(input?.shape).toEqual(shape);
    expect(input?.shape).not.toBe(shape);
    expect(input?.passthrough).toBe(false);
  });

  it("rejects a raw shape that mixes zod versions", () => {
    const zod3Like = { _def: {} } as unknown as z.ZodTypeAny;
    expect(() => toToolInput("t.x", { a: z.string(), b: zod3Like })).toThrow(/mixes zod 3 and/);
    expect(toToolInput("t.x", { b: zod3Like })?.passthrough).toBe(false);
  });

  it("rejects a raw shape that holds a non-zod value, naming the tool and field", () => {
    const bad = { msg: { type: "string" } } as never;
    expect(() => toToolInput("p.t", bad)).toThrow(/plugin tool "p\.t".*field "msg"/);
  });

  it("converts a JSON Schema object so declared fields survive and others drop", () => {
    const shape = shapeOf({
      type: "object",
      properties: {
        msg: { type: "string", description: "text to echo" },
        count: { type: "integer", minimum: 1, maximum: 5 },
        loud: { type: "boolean" },
      },
      required: ["msg"],
    });
    const ok = parse(shape, { msg: "hi", count: 2, loud: true, stray: 1 });
    expect(ok.success).toBe(true);
    expect(ok.data).toEqual({ msg: "hi", count: 2, loud: true });
  });

  it("flags passthrough only for `additionalProperties: true`", () => {
    const base = { type: "object", properties: { a: { type: "number" } } } as const;
    expect(toToolInput("p.t", base)?.passthrough).toBe(false);
    expect(toToolInput("p.t", { ...base, additionalProperties: false })?.passthrough).toBe(false);
    expect(toToolInput("p.t", { ...base, additionalProperties: true })?.passthrough).toBe(true);
  });

  it("treats properties outside `required` as optional and enforces required ones", () => {
    const shape = shapeOf({
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a"],
    });
    expect(parse(shape, { a: 1 }).success).toBe(true);
    expect(parse(shape, { b: 1 }).success).toBe(false);
  });

  it("enforces types, integer and range bounds", () => {
    const shape = shapeOf({
      type: "object",
      properties: { n: { type: "integer", minimum: 1, maximum: 5 }, s: { type: "string" } },
    });
    expect(parse(shape, { n: 1.5 }).success).toBe(false);
    expect(parse(shape, { n: 6 }).success).toBe(false);
    expect(parse(shape, { s: 3 }).success).toBe(false);
  });

  it("converts string enums, arrays and nested objects", () => {
    const shape = shapeOf({
      type: "object",
      properties: {
        mode: { type: "string", enum: ["a", "b"] },
        ids: { type: "array", items: { type: "string" } },
        fill: {
          type: "object",
          properties: { r: { type: "number" }, g: { type: "number" } },
          required: ["r"],
        },
        bag: { type: "object" },
      },
    });
    expect(parse(shape, { mode: "c" }).success).toBe(false);
    expect(parse(shape, { ids: ["x", 2] }).success).toBe(false);
    expect(parse(shape, { fill: { g: 1 } }).success).toBe(false);
    const value = {
      mode: "a",
      ids: ["x"],
      fill: { r: 1, extra: true },
      bag: { anything: [1] },
    };
    expect(parse(shape, value).data).toEqual(value);
  });

  it("accepts any value for a keyword it does not convert", () => {
    const shape = shapeOf({
      type: "object",
      properties: { v: { anyOf: [{ type: "string" }, { type: "number" }] } },
    });
    expect(parse(shape, { v: 3 }).data).toEqual({ v: 3 });
    expect(parse(shape, { v: "x" }).data).toEqual({ v: "x" });
  });

  it("carries descriptions into the converted schema", () => {
    const shape = shapeOf({
      type: "object",
      properties: { msg: { type: "string", description: "text to echo" } },
      required: ["msg"],
    });
    expect((shape.msg as z.ZodType | undefined)?.description).toBe("text to echo");
  });

  it("rejects forbidden prototype-pollution keys in JSON Schema and raw zod shapes", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const props = Object.create(null) as Record<string, Record<string, unknown>>;
      Object.defineProperty(props, key, { value: { type: "string" }, enumerable: true });
      expect(() => toToolInput("p.t", { type: "object", properties: props })).toThrow(
        new RegExp(`plugin tool "p\\.t".*"${key}"`),
      );

      const raw = Object.create(null) as Record<string, z.ZodTypeAny>;
      Object.defineProperty(raw, key, { value: z.string(), enumerable: true });
      expect(() => toToolInput("p.t", raw)).toThrow(new RegExp(`plugin tool "p\\.t".*"${key}"`));
    }
  });

  it("rejects cyclic schemas, excessive nesting depth, and oversized node counts", () => {
    const cyclic: Record<string, unknown> = { type: "object" };
    cyclic.properties = { self: cyclic };
    expect(() => toToolInput("p.cyc", cyclic as unknown as PluginJsonSchemaObject)).toThrow(
      /plugin tool "p\.cyc".*cyclic/i,
    );

    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 40; i++) {
      deep = { type: "object", properties: { next: deep } };
    }
    expect(() => toToolInput("p.deep", deep as unknown as PluginJsonSchemaObject)).toThrow(
      /plugin tool "p\.deep".*depth/i,
    );

    const wideProps: Record<string, Record<string, unknown>> = {};
    for (let i = 0; i < 510; i++) {
      wideProps[`k${i}`] = { type: "string" };
    }
    expect(() => toToolInput("p.wide", { type: "object", properties: wideProps })).toThrow(
      /plugin tool "p\.wide".*budget/i,
    );
  });

  it("rejects non-object schemas and snapshots getter-backed raw shapes once", () => {
    for (const bad of [null, [], "str", 42, true]) {
      expect(() => toToolInput("p.bad", bad as never)).toThrow(/plugin tool "p\.bad"/);
    }
    let reads = 0;
    const raw: Record<string, z.ZodTypeAny> = {};
    Object.defineProperty(raw, "x", {
      enumerable: true,
      get: () => {
        reads += 1;
        return z.string();
      },
    });
    const input = toToolInput("p.getter", raw);
    expect(reads).toBe(1);
    expect(input?.shape).toHaveProperty("x");
    expect(input?.shape).not.toBe(raw);
  });

  it("validates string/number bounds, dense string enums, and nested additionalProperties: false", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2"]) {
      expect(() =>
        toToolInput("p.b", {
          type: "object",
          properties: { s: { type: "string", minLength: bad } },
        }),
      ).toThrow(/minLength/);
      expect(() =>
        toToolInput("p.b", {
          type: "object",
          properties: { s: { type: "string", maxLength: bad } },
        }),
      ).toThrow(/maxLength/);
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1"]) {
      expect(() =>
        toToolInput("p.b", {
          type: "object",
          properties: { n: { type: "number", minimum: bad } },
        }),
      ).toThrow(/minimum/);
      expect(() =>
        toToolInput("p.b", {
          type: "object",
          properties: { n: { type: "number", maximum: bad } },
        }),
      ).toThrow(/maximum/);
    }
    const sparse: string[] = new Array<string>(3);
    sparse[0] = "a";
    sparse[2] = "b";
    const sparseShape = shapeOf({
      type: "object",
      properties: { mode: { type: "string", enum: sparse } },
    });
    // Sparse enum is not treated as a valid string enum (falls back to z.string()).
    expect(parse(sparseShape, { mode: "anything" }).success).toBe(true);

    const strictNested = shapeOf({
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { r: { type: "number" } },
          additionalProperties: false,
        },
      },
    });
    const parsed = parse(strictNested, { nested: { r: 1, extra: true } });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ nested: { r: 1 } });
  });

  it("rejects oversized primitive and sparse arrays under the node budget", () => {
    const bigPrimitive = new Array<string>(510).fill("a");
    expect(() =>
      toToolInput("p.arr", {
        type: "object",
        properties: { mode: { type: "string", enum: bigPrimitive } },
      }),
    ).toThrow(/plugin tool "p\.arr".*budget/i);

    const bigSparse: string[] = [];
    bigSparse[1_000_000] = "a";
    expect(() =>
      toToolInput("p.sparse", {
        type: "object",
        properties: { mode: { type: "string", enum: bigSparse } },
      }),
    ).toThrow(/plugin tool "p\.sparse".*budget/i);
  });
});
