import { describe, it, expect } from "vitest";
import { registerToolCatalogTool, summaryOf } from "./tool-catalog-tools.js";
import type { ToolResponse } from "./host.js";

describe("summaryOf", () => {
  it("takes the first sentence", () => {
    expect(summaryOf("Click an element. Pass a ref or a selector.")).toBe("Click an element.");
  });

  it("does not stop at a dot inside a name", () => {
    expect(summaryOf("Run `example.echo` once. Then stop.")).toBe("Run `example.echo` once.");
  });

  it("collapses whitespace and keeps a description with no full stop whole", () => {
    expect(summaryOf("List\n  sessions")).toBe("List sessions");
  });

  it("cuts a long first sentence to the limit with three dots", () => {
    const out = summaryOf(`${"word ".repeat(60)}end.`, 40);
    expect(out.length).toBeLessThanOrEqual(40);
    expect(out.endsWith("...")).toBe(true);
  });
});

describe("tool_catalog load handler-boundary validation", () => {
  function setup() {
    let handler!: (args: { capability?: string; load?: string[] }) => Promise<ToolResponse>;
    const host = {
      register: (_name: string, _def: unknown, h: typeof handler) => {
        handler = h;
      },
      registrations: new Map(),
      caps: { enabled: new Set(["read"]), disabledTools: [], warnings: [] },
      toolHandlers: { known_tool: async () => ({ content: [{ type: "text", text: "{}" }] }) },
    } as unknown as Parameters<typeof registerToolCatalogTool>[0];
    const listing = {
      isListed: () => false,
      isRunnable: () => true,
      load: (names: readonly string[]) => [...names],
      onChange: () => () => undefined,
    };
    registerToolCatalogTool(host, listing, "core");
    return handler;
  }

  it("rejects empty load lists and non-string names on direct calls", async () => {
    const handler = setup();
    await expect(handler({ load: [] })).rejects.toThrow(/at least one tool name/i);
    await expect(handler({ load: [123 as unknown as string] })).rejects.toThrow(
      /non-empty strings/i,
    );
  });

  it("deduplicates and truncates oversized unknown tool names in errors", async () => {
    const handler = setup();
    const huge = "x".repeat(200);
    const err = await handler({ load: [huge, huge] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg.length).toBeLessThan(200);
    expect(msg).toContain("…");
  });
});
