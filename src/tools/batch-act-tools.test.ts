// Handler unit tests for `act_and_diff`: engine refusal on phone engines and
// the `page` sub-interface backstop on Page-free engines without `refusedTools`.

import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  assertEngineRefuses,
  assertEngineSubInterface,
  type EngineKind,
  type EngineSubInterface,
} from "../engine/index.js";
import type { SessionEntry } from "../session/registry.js";
import type { ToolResponse } from "./host.js";
import { jsonResultWithEstimate } from "./json-result.js";
import { registerBatchActTools } from "./batch-act-tools.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function setup(engine: EngineKind) {
  const handlers: Record<string, Handler> = {};
  const innerClick = vi.fn(async (): Promise<ToolResponse> => ({
    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
  }));
  const entry = {
    id: "default",
    session: { engine },
  } as unknown as SessionEntry;

  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => null,
    engineGate: (toolName: string, e: SessionEntry) => {
      const refusal = assertEngineRefuses(toolName, e.session.engine);
      return refusal
        ? jsonResultWithEstimate({
            ok: false,
            error: refusal.error,
            engine: e.session.engine,
            hint: refusal.hint,
          })
        : null;
    },
    subInterfaceGate: (toolName: string, sub: EngineSubInterface, e: SessionEntry) => {
      const refusal = assertEngineSubInterface(toolName, e.session.engine, sub);
      return refusal
        ? jsonResultWithEstimate({
            ok: false,
            error: refusal.error,
            engine: e.session.engine,
            hint: refusal.hint,
          })
        : null;
    },
    entryFor: async () => entry,
    asTarget: () => ({ ref: "e1" }),
    toolHandlers: { click: innerClick },
    egressFor: () => ({ maskDeep: <T>(x: T) => x }),
    batchAllowedTools: new Set(["click"]),
  };

  registerBatchActTools(host as unknown as Parameters<typeof registerBatchActTools>[0]);
  return { handlers, innerClick };
}

describe("act_and_diff handler engine and page gates", () => {
  it.each(["android-app", "ios-app"] as const)(
    "returns the standard engine refusal on %s without invoking the inner handler",
    async (engine) => {
      const { handlers, innerClick } = setup(engine);
      const res = await handlers.act_and_diff!({
        action: { tool: "click", args: { ref: "e1" } },
      });
      const body = JSON.parse((res.content[0] as { text: string }).text) as {
        ok?: boolean;
        error?: string;
        engine?: string;
        hint?: string;
        tokensEstimate?: number;
      };
      expect(body.ok).toBe(false);
      expect(body.engine).toBe(engine);
      expect(body.error).toBe(`tool "act_and_diff" is refused on the "${engine}" engine`);
      expect(body.hint).toContain("snapshot");
      expect(typeof body.tokensEstimate).toBe("number");
      expect(innerClick).not.toHaveBeenCalled();
    },
  );

  it("falls back to the page sub-interface gate on a Page-free engine without refusedTools", async () => {
    const { handlers, innerClick } = setup("safari");
    const res = await handlers.act_and_diff!({
      action: { tool: "click", args: { ref: "e1" } },
    });
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok?: boolean;
      error?: string;
      engine?: string;
      hint?: string;
      tokensEstimate?: number;
    };
    expect(body.ok).toBe(false);
    expect(body.engine).toBe("safari");
    expect(body.error).toContain('no "page" sub-interface');
    expect(typeof body.hint).toBe("string");
    expect(typeof body.tokensEstimate).toBe("number");
    expect(innerClick).not.toHaveBeenCalled();
  });
});
