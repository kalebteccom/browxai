import { describe, expect, it } from "vitest";
import {
  AGY_COMPACT_MAX_TOOL_BYTES,
  compactInputSchema,
  compactToolDescriptor,
  isProfileToolEntry,
  summaryOf,
  toolDescriptorBytes,
} from "./tool-compact.js";
import { TOOL_CATALOG_TOOL } from "./tool-profile.js";

describe("summaryOf", () => {
  it("keeps the first sentence and cuts long lines with an ellipsis", () => {
    expect(summaryOf("Click an element. More prose here.")).toBe("Click an element.");
    expect(summaryOf("One   line\nwith   gaps")).toBe("One line with gaps");
    expect(summaryOf("a".repeat(200), 20)).toBe(`${"a".repeat(17)}...`);
  });
});

describe("compactInputSchema", () => {
  it("strips prose description fields while preserving every validation keyword", () => {
    const schema = {
      type: "object",
      description: "Top-level prose",
      properties: {
        mode: {
          type: "string",
          enum: ["a", "b"],
          description: "Mode prose",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Count prose",
        },
        items: {
          type: "array",
          minItems: 1,
          items: {
            anyOf: [
              { type: "string", minLength: 2, description: "String variant" },
              { type: "number", exclusiveMinimum: 0, description: "Number variant" },
            ],
          },
          description: "Items prose",
        },
      },
      required: ["mode"],
      additionalProperties: false,
    };

    expect(compactInputSchema(schema)).toEqual({
      type: "object",
      properties: {
        mode: { type: "string", enum: ["a", "b"] },
        count: { type: "integer", minimum: 1, maximum: 10 },
        items: {
          type: "array",
          minItems: 1,
          items: {
            anyOf: [
              { type: "string", minLength: 2 },
              { type: "number", exclusiveMinimum: 0 },
            ],
          },
        },
      },
      required: ["mode"],
      additionalProperties: false,
    });
  });

  it("preserves a user property literally named `description` inside `properties`", () => {
    const schema = {
      type: "object",
      properties: {
        description: {
          type: "string",
          minLength: 1,
          description: "Prose about the description property",
        },
      },
      required: ["description"],
      additionalProperties: false,
    };

    expect(compactInputSchema(schema)).toEqual({
      type: "object",
      properties: {
        description: { type: "string", minLength: 1 },
      },
      required: ["description"],
      additionalProperties: false,
    });
  });
});

describe("compactToolDescriptor", () => {
  it("fits a descriptor with multi-byte UTF-8 description strictly within the byte budget", () => {
    const tool = {
      name: "demo_tool",
      description: "日本語の説明 ".repeat(40),
      inputSchema: {
        type: "object",
        properties: {
          a: { type: "string", description: "Long prose ".repeat(20) },
          b: { type: "string", enum: ["x", "y"], description: "Another prose" },
        },
        required: ["a"],
        additionalProperties: false,
      },
      _meta: { "browxai/capability": "read" },
    };

    const compacted = compactToolDescriptor(tool, { maxBytes: 260 }) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(compacted), "utf8")).toBeLessThanOrEqual(260);
    expect(toolDescriptorBytes(compacted)).toBeLessThanOrEqual(260);
    expect((compacted.description as string).length).toBeGreaterThan(0);
    expect(compacted.name).toBe("demo_tool");
    expect(compacted._meta).toEqual({ "browxai/capability": "read" });
    expect(compacted.inputSchema).toEqual({
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "string", enum: ["x", "y"] },
      },
      required: ["a"],
      additionalProperties: false,
    });
  });

  it("drops _meta when stripMeta is true", () => {
    const tool = {
      name: "click",
      description: "Click target. Extra.",
      inputSchema: { type: "object", properties: {} },
      _meta: { "browxai/capability": "action" },
    };
    const compacted = compactToolDescriptor(tool, { stripMeta: true }) as Record<string, unknown>;
    expect(compacted).not.toHaveProperty("_meta");
    expect(toolDescriptorBytes(compacted)).toBeLessThanOrEqual(AGY_COMPACT_MAX_TOOL_BYTES);
  });

  it("passes non-object values through unchanged", () => {
    expect(compactToolDescriptor(null)).toBeNull();
    expect(compactToolDescriptor("odd")).toBe("odd");
  });
});

describe("isProfileToolEntry", () => {
  it("keeps everything under full", () => {
    expect(isProfileToolEntry({ name: "eval_js" }, "full")).toBe(true);
    expect(isProfileToolEntry({ name: "open_session" }, "full")).toBe(true);
  });

  it("keeps core tools, tool_catalog, and plugin tools under core and agy-compact", () => {
    for (const profile of ["core", "agy-compact"] as const) {
      expect(isProfileToolEntry({ name: "click" }, profile)).toBe(true);
      expect(isProfileToolEntry({ name: TOOL_CATALOG_TOOL }, profile)).toBe(true);
      expect(
        isProfileToolEntry(
          { name: "acme.lookup", _meta: { "browxai/capability": "plugin" } },
          profile,
        ),
      ).toBe(true);
      expect(isProfileToolEntry({ name: "acme.lookup" }, profile)).toBe(true);
      expect(
        isProfileToolEntry(
          { name: "custom_plugin", _meta: { "browxai/capability": "plugin" } },
          profile,
        ),
      ).toBe(true);
      expect(isProfileToolEntry({ name: "eval_js" }, profile)).toBe(false);
      expect(isProfileToolEntry({ name: "open_session" }, profile)).toBe(false);
      expect(isProfileToolEntry({ name: "get_config" }, profile)).toBe(false);
    }
  });
});
