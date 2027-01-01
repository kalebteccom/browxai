// Focused regression tests for `action-gesture-tools`: coordinate bounds,
// strict single-target resolution in toActionTarget, and subInterfaceGate fallback.

import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import type { ToolResponse } from "./host.js";
import { registerActionGestureTools } from "./action-gesture-tools.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;
type RegisteredDef = { inputSchema?: Record<string, z.ZodTypeAny> };

function setup(opts: { subInterfaceGate?: () => ToolResponse | null; actions?: object } = {}) {
  const handlers: Record<string, Handler> = {};
  const defs: Record<string, RegisteredDef> = {};
  const host = {
    z,
    register: (name: string, def: RegisteredDef, handler: Handler) => {
      defs[name] = def;
      handlers[name] = handler;
    },
    gateCheck: () => null,
    subInterfaceGate: opts.subInterfaceGate,
    entryFor: async () => ({ id: "default", session: { engine: "stub" } }),
    actionsFor: opts.actions ? () => opts.actions : undefined,
    elementFor: () => ({}),
    cfgActionTimeout: () => 1_000,
  };
  registerActionGestureTools(host as unknown as Parameters<typeof registerActionGestureTools>[0]);
  return { handlers, defs };
}

function parseBody(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("action-gesture-tools hardening", () => {
  it("bounds coords to finite [-1_000_000, 1_000_000] and ref/selector lengths", () => {
    const { defs } = setup();
    const fromSchema = defs.drag!.inputSchema!.from!;
    expect(fromSchema.safeParse({ coords: { x: Infinity, y: 0 } }).success).toBe(false);
    expect(fromSchema.safeParse({ coords: { x: -1_000_001, y: 0 } }).success).toBe(false);
    expect(fromSchema.safeParse({ coords: { x: 0, y: 1_000_001 } }).success).toBe(false);
    expect(fromSchema.safeParse({ coords: { x: 10, y: 20 } }).success).toBe(true);
    expect(fromSchema.safeParse({ ref: "" }).success).toBe(false);
    expect(fromSchema.safeParse({ ref: "r".repeat(257) }).success).toBe(false);
    expect(fromSchema.safeParse({ selector: "" }).success).toBe(false);
    expect(fromSchema.safeParse({ selector: "s".repeat(16_385) }).success).toBe(false);
  });

  it("rejects empty or ambiguous gesture targets in toActionTarget", async () => {
    const drag = vi.fn(async () => ({ ok: true }));
    const doubleClick = vi.fn(async () => ({ ok: true }));
    const { handlers } = setup({ actions: { drag, doubleClick } });

    const empty = parseBody(await handlers.double_click!({ target: {} }));
    expect(empty.ok).toBe(false);
    expect(String(empty.error)).toBe("target requires exactly one of ref / selector / coords");

    const ambig = parseBody(
      await handlers.drag!({
        from: { ref: "e1", selector: "#a" },
        to: { coords: { x: 1, y: 2 } },
      }),
    );
    expect(ambig.ok).toBe(false);
    expect(String(ambig.error)).toBe("target requires exactly one of ref / selector / coords");
    expect(drag).not.toHaveBeenCalled();
    expect(doubleClick).not.toHaveBeenCalled();
  });

  it("invokes subInterfaceGate before falling back to requirePlaywrightPage", async () => {
    const refusal: ToolResponse = {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "no page gate" }) }],
    };
    const subInterfaceGate = vi.fn(() => refusal);
    const { handlers } = setup({ subInterfaceGate });

    const dragRes = parseBody(await handlers.drag!({ from: { ref: "e1" }, to: { ref: "e2" } }));
    expect(dragRes).toEqual({ ok: false, error: "no page gate" });
    const dblRes = parseBody(await handlers.double_click!({ target: { ref: "e1" } }));
    expect(dblRes).toEqual({ ok: false, error: "no page gate" });
    expect(subInterfaceGate).toHaveBeenCalledWith("drag", "page", expect.anything());
    expect(subInterfaceGate).toHaveBeenCalledWith("double_click", "page", expect.anything());
  });
});
