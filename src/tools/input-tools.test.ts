// Focused regression tests for `input-tools`: mouse_move required coords,
// coordinate and touch identifier bounds, snapshot/profile name constraints,
// and subInterfaceGate fallback before requirePlaywrightPage.

import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import type { ToolResponse } from "./host.js";
import { registerInputTools } from "./input-tools.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;
type RegisteredDef = { inputSchema?: Record<string, z.ZodTypeAny> };

function setup(opts: { subInterfaceGate?: () => ToolResponse | null } = {}) {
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
    actionsFor: undefined,
    cfgActionTimeout: () => 1_000,
    registry: { list: () => [], profiles: new Set() },
    workspace: { root: "/tmp/ws", defaultProfile: () => "/tmp/ws/profile" },
  };
  registerInputTools(host as unknown as Parameters<typeof registerInputTools>[0]);
  return { handlers, defs };
}

describe("input-tools hardening", () => {
  it("requires coords on mouse_move and keeps coords optional on mouse_down/mouse_up", () => {
    const { defs } = setup();
    expect(defs.mouse_move!.inputSchema!.coords!.safeParse(undefined).success).toBe(false);
    expect(defs.mouse_move!.inputSchema!.coords!.safeParse({ x: 1, y: 2 }).success).toBe(true);
    expect(defs.mouse_down!.inputSchema!.coords!.safeParse(undefined).success).toBe(true);
    expect(defs.mouse_up!.inputSchema!.coords!.safeParse(undefined).success).toBe(true);
  });

  it("bounds mouse and touch coords and touch identifier", () => {
    const { defs } = setup();
    expect(defs.mouse_move!.inputSchema!.coords!.safeParse({ x: 1_000_001, y: 0 }).success).toBe(
      false,
    );
    expect(
      defs.touch_start!.inputSchema!.coords!.safeParse({ x: 0, y: Number.POSITIVE_INFINITY })
        .success,
    ).toBe(false);
    expect(defs.touch_start!.inputSchema!.identifier!.safeParse(2_147_483_648).success).toBe(false);
    expect(defs.touch_start!.inputSchema!.identifier!.safeParse(2_147_483_647).success).toBe(true);
  });

  it("rejects leading-dot, dot-dot, empty, and oversized snapshot names and caps profile length", () => {
    const { defs } = setup();
    for (const tool of ["profile_snapshot", "profile_restore"] as const) {
      const snap = defs[tool]!.inputSchema!.snapshot!;
      expect(snap.safeParse(".hidden").success).toBe(false);
      expect(snap.safeParse("a..b").success).toBe(false);
      expect(snap.safeParse("../escape").success).toBe(false);
      expect(snap.safeParse("").success).toBe(false);
      expect(snap.safeParse("a".repeat(129)).success).toBe(false);
      expect(snap.safeParse("clean_snap-1.0").success).toBe(true);

      const profile = defs[tool]!.inputSchema!.profile!;
      expect(profile.safeParse("").success).toBe(false);
      expect(profile.safeParse("p".repeat(129)).success).toBe(false);
      expect(profile.safeParse("work").success).toBe(true);
    }
  });

  it("invokes subInterfaceGate before falling back to requirePlaywrightPage on mouse_*", async () => {
    const refusal: ToolResponse = {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "no page gate" }) }],
    };
    const subInterfaceGate = vi.fn(() => refusal);
    const { handlers } = setup({ subInterfaceGate });
    const res = await handlers.mouse_move!({ coords: { x: 1, y: 2 } });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
      ok: false,
      error: "no page gate",
    });
    expect(subInterfaceGate).toHaveBeenCalledWith("mouse_move", "page", expect.anything());
  });
});
