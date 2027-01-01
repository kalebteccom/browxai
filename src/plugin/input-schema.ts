// Turns the `inputSchema` a plugin declares into the zod raw shape the MCP SDK's
// `registerTool` needs. The SDK builds an object schema from that shape and
// drops every key the shape does not name, so a tool that registers `{}` never
// sees its arguments over MCP.
//
// Two declaration forms are accepted:
//   - a zod raw shape (`{ msg: z.string() }`), passed through untouched;
//   - a JSON Schema object (`{ type: "object", properties, required }`), so a
//     plugin does not have to depend on zod. The converter covers the
//     everyday subset (string, number, integer, boolean, array, object, string
//     enum, descriptions, length and range bounds). Anything else becomes
//     `z.unknown()`, which accepts the value and drops nothing.

import { z } from "zod";

import type { PluginInputSchema, PluginJsonSchemaObject } from "./types.js";

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_SCHEMA_DEPTH = 32;
const MAX_SCHEMA_NODES = 500;

interface ConversionContext {
  readonly toolName: string;
  depth: number;
  readonly maxDepth: number;
  readonly budget: { remaining: number };
  readonly active: Set<object>;
}

const createContext = (toolName: string): ConversionContext => ({
  toolName,
  depth: 0,
  maxDepth: MAX_SCHEMA_DEPTH,
  budget: { remaining: MAX_SCHEMA_NODES },
  active: new Set<object>(),
});

function assertSafeKey(toolName: string, key: string): void {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`plugin tool "${toolName}": inputSchema forbids reserved key "${key}".`);
  }
}

function enterNode(ctx: ConversionContext, node: object): void {
  if (ctx.active.has(node)) {
    throw new Error(
      `plugin tool "${ctx.toolName}": inputSchema contains a cyclic object reference.`,
    );
  }
  if (ctx.depth > ctx.maxDepth) {
    throw new Error(
      `plugin tool "${ctx.toolName}": inputSchema exceeds maximum nesting depth (${ctx.maxDepth}).`,
    );
  }
  if (--ctx.budget.remaining < 0) {
    throw new Error(
      `plugin tool "${ctx.toolName}": inputSchema exceeds maximum node budget (${MAX_SCHEMA_NODES}).`,
    );
  }
  ctx.active.add(node);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** zod 3 keeps `_def` on schema instances and zod 4 keeps `_zod`; the MCP SDK
 *  makes the same test. */
const isZodSchema = (v: unknown): v is z.ZodTypeAny => isRecord(v) && ("_zod" in v || "_def" in v);

const isJsonSchemaObject = (v: unknown): v is PluginJsonSchemaObject =>
  isRecord(v) && v.type === "object" && (v.properties === undefined || isRecord(v.properties));

function cloneJsonValue(value: unknown, ctx: ConversionContext): unknown {
  if (value === null || typeof value !== "object") return value;
  enterNode(ctx, value);
  try {
    if (Array.isArray(value)) {
      const len = value.length;
      if (len > ctx.budget.remaining) {
        throw new Error(
          `plugin tool "${ctx.toolName}": inputSchema exceeds maximum node budget (${MAX_SCHEMA_NODES}).`,
        );
      }
      ctx.budget.remaining -= len;
      const copy: unknown[] = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        if (i in value) {
          const item: unknown = value[i];
          if (item !== null && typeof item === "object") {
            ctx.budget.remaining += 1;
            ctx.depth += 1;
            try {
              copy[i] = cloneJsonValue(item, ctx);
            } finally {
              ctx.depth -= 1;
            }
          } else {
            copy[i] = item;
          }
        }
      }
      return copy;
    }
    const entries = Object.entries(value);
    const copy: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      assertSafeKey(ctx.toolName, key);
      ctx.depth += 1;
      try {
        copy[key] = cloneJsonValue(entryValue, ctx);
      } finally {
        ctx.depth -= 1;
      }
    }
    return copy;
  } finally {
    ctx.active.delete(value);
  }
}

function withDescription(schema: z.ZodTypeAny, description: unknown): z.ZodTypeAny {
  return typeof description === "string" ? schema.describe(description) : schema;
}

function shapeFromProperties(
  properties: Record<string, unknown> | undefined,
  required: ReadonlySet<string>,
  ctx: ConversionContext,
): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  if (!properties) return shape;
  enterNode(ctx, properties);
  try {
    for (const [key, prop] of Object.entries(properties)) {
      assertSafeKey(ctx.toolName, key);
      ctx.depth += 1;
      let converted: z.ZodTypeAny;
      try {
        converted = fragmentToZod(isRecord(prop) ? prop : {}, ctx);
      } finally {
        ctx.depth -= 1;
      }
      shape[key] = required.has(key) ? converted : converted.optional();
    }
    return shape;
  } finally {
    ctx.active.delete(properties);
  }
}

function requiredSet(v: unknown): ReadonlySet<string> {
  return new Set(Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
}

function assertNonNegativeInt(toolName: string, field: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(
      `plugin tool "${toolName}": inputSchema "${field}" must be a non-negative integer.`,
    );
  }
  return value;
}

function assertFiniteNumber(toolName: string, field: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`plugin tool "${toolName}": inputSchema "${field}" must be a finite number.`);
  }
  return value;
}

function fragmentToZod(fragment: Record<string, unknown>, ctx: ConversionContext): z.ZodTypeAny {
  enterNode(ctx, fragment);
  try {
    const {
      enum: enumValues,
      type,
      description,
      minLength,
      maxLength,
      minimum,
      maximum,
      items,
      properties,
      required,
      additionalProperties,
    } = fragment;
    if (Array.isArray(enumValues) && enumValues.length > 0) {
      const copy: string[] = [];
      let allStrings = true;
      for (let i = 0; i < enumValues.length; i++) {
        if (!(i in enumValues) || typeof enumValues[i] !== "string") {
          allStrings = false;
          break;
        }
        copy.push(enumValues[i] as string);
      }
      if (allStrings) {
        return withDescription(z.enum(copy as [string, ...string[]]), description);
      }
    }
    let schema: z.ZodTypeAny;
    switch (type) {
      case "string": {
        let s = z.string();
        if (minLength !== undefined) {
          s = s.min(assertNonNegativeInt(ctx.toolName, "minLength", minLength));
        }
        if (maxLength !== undefined) {
          s = s.max(assertNonNegativeInt(ctx.toolName, "maxLength", maxLength));
        }
        schema = s;
        break;
      }
      case "number":
      case "integer": {
        let n = z.number();
        if (type === "integer") n = n.int();
        if (minimum !== undefined) {
          n = n.min(assertFiniteNumber(ctx.toolName, "minimum", minimum));
        }
        if (maximum !== undefined) {
          n = n.max(assertFiniteNumber(ctx.toolName, "maximum", maximum));
        }
        schema = n;
        break;
      }
      case "boolean":
        schema = z.boolean();
        break;
      case "array": {
        ctx.depth += 1;
        let itemSchema: z.ZodTypeAny;
        try {
          itemSchema = isRecord(items) ? fragmentToZod(items, ctx) : z.unknown();
        } finally {
          ctx.depth -= 1;
        }
        schema = z.array(itemSchema);
        break;
      }
      case "object":
        if (isRecord(properties)) {
          ctx.depth += 1;
          let obj: z.ZodObject<Record<string, z.ZodTypeAny>>;
          try {
            obj = z.object(shapeFromProperties(properties, requiredSet(required), ctx));
          } finally {
            ctx.depth -= 1;
          }
          schema = additionalProperties === false ? obj : obj.passthrough();
        } else {
          schema = z.record(z.string(), z.unknown());
        }
        break;
      default:
        schema = z.unknown();
    }
    return withDescription(schema, description);
  } finally {
    ctx.active.delete(fragment);
  }
}

/** A plugin tool's input, ready for `registerTool`. `passthrough` is set when
 *  the declaration is a JSON Schema object with `additionalProperties: true`:
 *  a raw shape cannot say "keep the other keys", so the caller wraps the shape
 *  in a loose zod object. */
export interface ToolInput {
  readonly shape: z.ZodRawShape;
  readonly passthrough: boolean;
}

/** Snapshotted schema + converted {@link ToolInput} so the runtime can validate
 *  and later pass a detached copy to `host.registerTool` without holding live
 *  mutable references to the plugin's declaration object. */
export interface SnapshottedToolInput {
  readonly input: ToolInput | undefined;
  readonly schema: PluginInputSchema | undefined;
}

/**
 * Validate and snapshot a plugin tool's declared `inputSchema` in a single
 * enumeration pass. Returns detached copies (deep-cloned for JSON Schema
 * objects, shallow-copied for raw zod shapes) alongside the converted
 * {@link ToolInput}.
 */
export function snapshotPluginInput(
  toolName: string,
  schema: PluginInputSchema | undefined,
): SnapshottedToolInput {
  if (schema === undefined) return { input: undefined, schema: undefined };
  if (!isRecord(schema)) {
    throw new Error(
      `plugin tool "${toolName}": inputSchema must be a plain object (zod raw shape or JSON Schema object).`,
    );
  }
  const entries = Object.entries(schema);
  for (const [key] of entries) {
    assertSafeKey(toolName, key);
  }
  const shallow = Object.fromEntries(entries);
  if (isJsonSchemaObject(shallow)) {
    const cloned = cloneJsonValue(shallow, createContext(toolName)) as PluginJsonSchemaObject;
    const ctx = createContext(toolName);
    enterNode(ctx, cloned);
    try {
      return {
        input: {
          shape: shapeFromProperties(cloned.properties, requiredSet(cloned.required), ctx),
          passthrough: cloned.additionalProperties === true,
        },
        schema: cloned,
      };
    } finally {
      ctx.active.delete(cloned);
    }
  }
  const shapeCopy: Record<string, z.ZodTypeAny> = {};
  let zod4Fields = 0;
  for (const [key, value] of entries) {
    if (!isZodSchema(value)) {
      throw new Error(
        `plugin tool "${toolName}": inputSchema field "${key}" is not a zod schema. ` +
          `Declare fields with zod, or pass a JSON Schema object ({ type: "object", properties, required }).`,
      );
    }
    if ("_zod" in value) zod4Fields += 1;
    shapeCopy[key] = value;
  }
  // The SDK refuses a shape that mixes the two, after the tool is half registered.
  if (zod4Fields > 0 && zod4Fields < entries.length) {
    throw new Error(
      `plugin tool "${toolName}": inputSchema mixes zod 3 and zod 4 schemas. Declare every field with one zod version.`,
    );
  }
  return { input: { shape: shapeCopy, passthrough: false }, schema: shapeCopy };
}

/**
 * The registration input for a plugin tool's declared `inputSchema`.
 * `undefined` stays `undefined` and `{}` becomes an empty shape (an argless
 * tool). Throws when a raw shape holds a value that is not a zod schema, or
 * mixes zod versions, or when a schema is invalid/cyclic/too deep/uses reserved
 * keys, so a malformed declaration fails the plugin's load with a message that
 * says why.
 */
export function toToolInput(
  toolName: string,
  schema: PluginInputSchema | undefined,
): ToolInput | undefined {
  return snapshotPluginInput(toolName, schema).input;
}
