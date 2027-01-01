import { describe, expect, it, vi } from "vitest";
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

  it("preserves `description` keys inside literal const, enum, default, and examples values", () => {
    const schema = {
      type: "object",
      description: "Outer prose to drop",
      properties: {
        fixed: {
          description: "Const prose to drop",
          const: { description: "keep-const", nested: { description: "keep-nested" } },
        },
        choice: {
          description: "Enum prose to drop",
          enum: [{ description: "keep-enum-a" }, { description: "keep-enum-b" }],
        },
        fallback: {
          type: "object",
          description: "Default prose to drop",
          default: { description: "keep-default" },
          examples: [{ description: "keep-example-1" }, { description: "keep-example-2" }],
        },
      },
    };

    const compacted = compactInputSchema(schema) as Record<string, unknown>;
    expect(compacted).toEqual({
      type: "object",
      properties: {
        fixed: {
          const: { description: "keep-const", nested: { description: "keep-nested" } },
        },
        choice: {
          enum: [{ description: "keep-enum-a" }, { description: "keep-enum-b" }],
        },
        fallback: {
          type: "object",
          default: { description: "keep-default" },
          examples: [{ description: "keep-example-1" }, { description: "keep-example-2" }],
        },
      },
    });
    // Mutating the compacted copy must not alias the original literal objects.
    const props = compacted.properties as { fixed: { const: { description: string } } };
    props.fixed.const.description = "mutated";
    expect(schema.properties.fixed.const.description).toBe("keep-const");
  });

  it("preserves literal __proto__ keys as own data properties without mutating prototypes", () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string","description":"drop"}}}',
    ) as unknown;
    const compacted = compactInputSchema(schema) as { properties: Record<string, unknown> };
    expect(Object.getPrototypeOf(compacted.properties)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(compacted.properties, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(compacted.properties, "__proto__")?.value).toEqual({
      type: "string",
    });
    const tool = JSON.parse(
      '{"name":"demo","description":"Desc.","inputSchema":{"type":"object"},"__proto__":{"safe":true}}',
    ) as unknown;
    const compactedTool = compactToolDescriptor(tool) as Record<string, unknown>;
    expect(Object.getPrototypeOf(compactedTool)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(compactedTool, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(compactedTool, "__proto__")?.value).toEqual({
      safe: true,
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

  it("warns on stderr with only tool name, size, and budget when schema alone exceeds maxBytes", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const properties: Record<string, { type: string; enum: string[] }> = {};
      for (let i = 0; i < 20; i++) {
        properties[`secret_field_${i}`] = {
          type: "string",
          enum: [`SECRET_VALUE_TOKEN_${i}`],
        };
      }
      const oversized = {
        name: "acme.giant_plugin",
        description: "Plugin with a huge schema.",
        inputSchema: { type: "object", properties },
      };
      const out = compactToolDescriptor(oversized) as Record<string, unknown>;
      const actualBytes = Buffer.byteLength(JSON.stringify(out), "utf8");
      expect(actualBytes).toBeGreaterThan(AGY_COMPACT_MAX_TOOL_BYTES);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain('tool "acme.giant_plugin"');
      expect(lines[0]).toContain(`${actualBytes} bytes`);
      expect(lines[0]).toContain(`budget ${AGY_COMPACT_MAX_TOOL_BYTES} bytes`);
      // Warning must remain value-free (no schema keys, enum values, or prose)
      expect(lines[0]).not.toContain("SECRET_VALUE_TOKEN");
      expect(lines[0]).not.toContain("secret_field_");
      expect(lines[0]).not.toContain("huge schema");

      // A tool that fits after description trimming emits no warning
      lines.length = 0;
      compactToolDescriptor({
        name: "acme.normal_plugin",
        description: "Short tool. " + "Extra prose. ".repeat(50),
        inputSchema: { type: "object", properties: { a: { type: "string" } } },
      });
      expect(lines).toEqual([]);
    } finally {
      spy.mockRestore();
    }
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

  it("keeps a tool the daemon marks as loaded, and only on a literal true", () => {
    for (const profile of ["core", "agy-compact"] as const) {
      expect(
        isProfileToolEntry({ name: "get_config", _meta: { "browxai/loaded": true } }, profile),
      ).toBe(true);
      expect(
        isProfileToolEntry({ name: "get_config", _meta: { "browxai/loaded": "true" } }, profile),
      ).toBe(false);
      expect(
        isProfileToolEntry({ name: "get_config", _meta: { "browxai/loaded": false } }, profile),
      ).toBe(false);
    }
  });
});
