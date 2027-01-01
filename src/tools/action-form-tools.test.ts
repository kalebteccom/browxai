// Focused regression tests for `action-form-tools`: wait_for mutual exclusion /
// empty text / coords refusal, select bounds + coords refusal, scroll.by bounds,
// and choose_option bounds.

import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import type { ToolResponse } from "./host.js";
import { registerActionFormTools } from "./action-form-tools.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;
type RegisteredDef = { description?: string; inputSchema?: Record<string, z.ZodTypeAny> };

function setup(
  asTarget: () => unknown = () => ({ ref: "e1" }),
  opts: {
    hintFromTarget?: () => { selectorHint: string } | undefined;
    actionTimeout?: () => { ms: number; warning?: string };
  } = {},
) {
  const handlers: Record<string, Handler> = {};
  const defs: Record<string, RegisteredDef> = {};
  const select = vi.fn(async () => ({ ok: true }));
  const waitFor = vi.fn(async () => ({ ok: true }));
  const host = {
    z,
    register: (name: string, def: RegisteredDef, handler: Handler) => {
      defs[name] = def;
      handlers[name] = handler;
    },
    gateCheck: () => null,
    entryFor: async () => ({ id: "default", refs: {} }),
    asTarget,
    hintFromTarget: opts.hintFromTarget ?? (() => undefined),
    actionTimeout: opts.actionTimeout ?? (() => ({ ms: 5_000 })),
    actionsFor: () => ({ select, waitFor }),
    asActionResultText: async (p: Promise<unknown>): Promise<ToolResponse> => ({
      content: [{ type: "text", text: JSON.stringify(await p) }],
    }),
  };
  registerActionFormTools(host as unknown as Parameters<typeof registerActionFormTools>[0]);
  return { handlers, defs, select, waitFor };
}

function parseBody(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("action-form-tools validation", () => {
  it("wait_for rejects empty/oversized text, drops coords from description, and refuses text+target or coords", async () => {
    const { handlers, defs, waitFor } = setup(() => ({ coords: { x: 1, y: 2 } }));
    const textSchema = defs.wait_for!.inputSchema!.text!;
    expect(textSchema.safeParse("").success).toBe(false);
    expect(textSchema.safeParse("x".repeat(10_001)).success).toBe(false);
    expect(textSchema.safeParse("Ready").success).toBe(true);
    expect(defs.wait_for!.description).not.toContain("coords");

    const both = parseBody(await handlers.wait_for!({ text: "Ready", ref: "e1" }));
    expect(both.ok).toBe(false);
    expect(String(both.error)).toContain("not both");

    const coords = parseBody(await handlers.wait_for!({ coords: { x: 1, y: 2 } }));
    expect(coords).toEqual({
      ok: false,
      error: "wait_for requires a ref/selector/named target or text, not coords",
    });
    expect(waitFor).not.toHaveBeenCalled();
  });

  it("select bounds values and refuses coords before dispatch", async () => {
    const { handlers, defs, select } = setup(() => ({ coords: { x: 10, y: 20 } }));
    const valuesSchema = defs.select!.inputSchema!.values!;
    expect(valuesSchema.safeParse(["a".repeat(4_097)]).success).toBe(false);
    expect(valuesSchema.safeParse(Array.from({ length: 501 }, () => "v")).success).toBe(false);
    expect(valuesSchema.safeParse(["a", "b"]).success).toBe(true);

    const body = parseBody(await handlers.select!({ coords: { x: 10, y: 20 }, values: ["a"] }));
    expect(body).toEqual({
      ok: false,
      error: "select requires a ref/selector/named target, not coords",
    });
    expect(select).not.toHaveBeenCalled();
  });

  it("select forwards all options on the happy path", async () => {
    const hint = { selectorHint: "#country" };
    const { handlers, select } = setup(() => ({ ref: "e7" }), {
      hintFromTarget: () => hint,
      actionTimeout: () => ({ ms: 3_210, warning: "clamped" }),
    });
    const body = parseBody(
      await handlers.select!({
        ref: "e7",
        values: ["US", "CA"],
        mode: "tree_diff",
        maxResultTokens: 1_200,
      }),
    );
    expect(body).toEqual({ ok: true });
    expect(select).toHaveBeenCalledWith({
      target: { ref: "e7" },
      values: ["US", "CA"],
      mode: "tree_diff",
      maxResultTokens: 1_200,
      recordingHint: hint,
      deadlineMs: 3_210,
      deadlineWarning: "clamped",
    });
  });

  it("scroll bounds by.x and by.y to finite [-1_000_000, 1_000_000]", () => {
    const { defs } = setup();
    const bySchema = defs.scroll!.inputSchema!.by!;
    expect(bySchema.safeParse({ x: Number.NaN }).success).toBe(false);
    expect(bySchema.safeParse({ y: 1_000_001 }).success).toBe(false);
    expect(bySchema.safeParse({ x: -1_000_001 }).success).toBe(false);
    expect(bySchema.safeParse({ x: 100, y: -200 }).success).toBe(true);
  });

  it("choose_option bounds option to non-empty <= 4096 chars", () => {
    const { defs } = setup();
    const optionSchema = defs.choose_option!.inputSchema!.option!;
    expect(optionSchema.safeParse("").success).toBe(false);
    expect(optionSchema.safeParse("o".repeat(4_097)).success).toBe(false);
    expect(optionSchema.safeParse("Beta").success).toBe(true);
  });
});
