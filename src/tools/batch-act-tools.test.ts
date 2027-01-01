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
import type { ToolCallContext, ToolResponse } from "./host.js";
import { jsonResultWithEstimate } from "./json-result.js";
import { registerBatchActTools } from "./batch-act-tools.js";

type Handler = (args: Record<string, unknown>, ctx?: ToolCallContext) => Promise<ToolResponse>;
type RegisteredDef = { inputSchema?: Record<string, z.ZodTypeAny> };

interface SetupOpts {
  engine?: EngineKind;
  cfgActionTimeout?: () => number;
  asTarget?: () => unknown;
  toolHandlers?: Record<string, Handler>;
  batchAllowedTools?: Set<string>;
  page?: unknown;
}

function setup(engineOrOpts: EngineKind | SetupOpts = "chromium") {
  const opts: SetupOpts =
    typeof engineOrOpts === "string" ? { engine: engineOrOpts } : engineOrOpts;
  const engine = opts.engine ?? "chromium";
  const handlers: Record<string, Handler> = {};
  const defs: Record<string, RegisteredDef> = {};
  const innerClick = vi.fn(async (): Promise<ToolResponse> => ({
    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
  }));
  const entry = {
    id: "default",
    refs: {},
    session: {
      engine,
      ...(opts.page ? { playwright: () => ({ page: opts.page }) } : {}),
    },
  } as unknown as SessionEntry;

  const host = {
    z,
    register: (name: string, def: RegisteredDef, handler: Handler) => {
      defs[name] = def;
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
    asTarget: opts.asTarget ?? (() => ({ ref: "e1" })),
    cfgActionTimeout: opts.cfgActionTimeout ?? (() => 5_000),
    toolHandlers: opts.toolHandlers ?? { click: innerClick },
    egressFor: () => ({ maskDeep: <T>(x: T) => x }),
    batchAllowedTools: opts.batchAllowedTools ?? new Set(["click"]),
  };

  registerBatchActTools(host as unknown as Parameters<typeof registerBatchActTools>[0]);
  return { handlers, defs, innerClick };
}

function parseBody(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("act_and_diff handler engine and page gates", () => {
  it.each(["android-app", "ios-app"] as const)(
    "returns the standard engine refusal on %s without invoking the inner handler",
    async (engine) => {
      const { handlers, innerClick } = setup(engine);
      const res = await handlers.act_and_diff!({
        action: { tool: "click", args: { ref: "e1" } },
      });
      const body = parseBody(res);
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
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(body.engine).toBe("safari");
    expect(body.error).toContain('no "page" sub-interface');
    expect(typeof body.hint).toBe("string");
    expect(typeof body.tokensEstimate).toBe("number");
    expect(innerClick).not.toHaveBeenCalled();
  });

  it("returns aborted without calling inner handler or DOM capture when signal is aborted", async () => {
    const evaluate = vi.fn(async () => []);
    const { handlers, innerClick } = setup({ page: { evaluate } });
    const ac = new AbortController();
    ac.abort();
    const res = await handlers.act_and_diff!(
      { action: { tool: "click", args: { ref: "e1" } } },
      { signal: ac.signal },
    );
    const body = parseBody(res);
    expect(body).toMatchObject({ ok: false, aborted: true, error: "aborted: request cancelled" });
    expect(innerClick).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("skips after captureDomMap if signal aborts during the inner handler", async () => {
    const ac = new AbortController();
    const evaluate = vi.fn(async () => ({ tag: "BODY", children: [] }));
    const inner = vi.fn(async (): Promise<ToolResponse> => {
      ac.abort();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    });
    const { handlers } = setup({ page: { evaluate }, toolHandlers: { click: inner } });
    const res = await handlers.act_and_diff!(
      { action: { tool: "click", args: { ref: "e1" } } },
      { signal: ac.signal },
    );
    const body = parseBody(res);
    expect(body).toMatchObject({ ok: false, aborted: true });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("bounds captureDomMap with withDeadline using cfgActionTimeout", async () => {
    const evaluate = vi.fn(() => new Promise(() => {}));
    const { handlers, innerClick } = setup({
      page: { evaluate },
      cfgActionTimeout: () => 25,
    });
    const res = await handlers.act_and_diff!({ action: { tool: "click", args: { ref: "e1" } } });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain('anti-wedge timeout: "act_and_diff"');
    expect(innerClick).not.toHaveBeenCalled();
  });

  it("rejects prototype or missing inner handlers before calling captureDomMap", async () => {
    const evaluate = vi.fn(async () => []);
    const { handlers } = setup({
      page: { evaluate },
      toolHandlers: {},
      batchAllowedTools: new Set(["toString", "missing_tool"]),
    });
    const protoRes = parseBody(await handlers.act_and_diff!({ action: { tool: "toString" } }));
    expect(protoRes.ok).toBe(false);
    expect(String(protoRes.error)).toContain("unknown inner tool");
    const missRes = parseBody(await handlers.act_and_diff!({ action: { tool: "missing_tool" } }));
    expect(missRes.ok).toBe(false);
    expect(String(missRes.error)).toContain("unknown inner tool");
    expect(evaluate).not.toHaveBeenCalled();
  });
});

describe("act_and_sample hardening", () => {
  it("runs engineGate before subInterfaceGate on refused engines", async () => {
    const { handlers, innerClick } = setup("android-app");
    const res = await handlers.act_and_sample!({
      action: { tool: "click" },
      metric: "scrollTop",
      durationMs: 50,
    });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(body.engine).toBe("android-app");
    expect(innerClick).not.toHaveBeenCalled();
  });

  it("catches asTarget errors and returns a structured batchJsonError", async () => {
    const evaluate = vi.fn(async () => ({ series: [] }));
    const { handlers, innerClick } = setup({
      page: { evaluate },
      asTarget: () => {
        throw new Error("ambiguous target");
      },
    });
    const res = await handlers.act_and_sample!({
      action: { tool: "click" },
      ref: "e1",
      metric: "scrollTop",
      durationMs: 50,
    });
    const body = parseBody(res);
    expect(body).toEqual({ ok: false, error: "ambiguous target" });
    expect(innerClick).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("bounds sampleMetric with withDeadline(durationMs + cfgActionTimeout)", async () => {
    const evaluate = vi.fn(() => new Promise(() => {}));
    const { handlers } = setup({
      page: { evaluate },
      cfgActionTimeout: () => 20,
    });
    const res = await handlers.act_and_sample!({
      action: { tool: "click" },
      metric: "scrollTop",
      durationMs: 10,
    });
    const body = parseBody(res);
    expect(String((body.sample as { error?: string }).error)).toContain(
      'anti-wedge timeout: "act_and_sample"',
    );
  });

  it("strips __proto__ keys when parsing the inner tool response", async () => {
    const evaluate = vi.fn(async () => []);
    const inner = vi.fn(async (): Promise<ToolResponse> => ({
      content: [{ type: "text", text: '{"ok":true,"__proto__":{"polluted":true}}' }],
    }));
    const { handlers } = setup({ page: { evaluate }, toolHandlers: { click: inner } });
    const res = await handlers.act_and_sample!({
      action: { tool: "click" },
      metric: "scrollTop",
      durationMs: 10,
    });
    const body = parseBody(res);
    expect(Object.hasOwn(body.action as object, "__proto__")).toBe(false);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("returns aborted without launching sampler or inner handler when signal is aborted", async () => {
    const evaluate = vi.fn(async () => []);
    const { handlers, innerClick } = setup({ page: { evaluate } });
    const ac = new AbortController();
    ac.abort();
    const res = await handlers.act_and_sample!(
      { action: { tool: "click" }, metric: "scrollTop", durationMs: 50 },
      { signal: ac.signal },
    );
    const body = parseBody(res);
    expect(body).toMatchObject({ ok: false, aborted: true, error: "aborted: request cancelled" });
    expect(innerClick).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("rejects missing or prototype inner handlers before launching sampler", async () => {
    const evaluate = vi.fn(async () => []);
    const { handlers } = setup({
      page: { evaluate },
      toolHandlers: {},
      batchAllowedTools: new Set(["toString"]),
    });
    const res = await handlers.act_and_sample!({
      action: { tool: "toString" },
      metric: "scrollTop",
      durationMs: 50,
    });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("unknown inner tool");
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("handles synchronous throws from innerHandler (Error and non-Error) cleanly", async () => {
    const evaluate = vi.fn(async () => []);
    const errorThrower = vi.fn(() => {
      throw new Error("sync boom");
    });
    const nonErrorThrower = vi.fn(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw "sync string boom";
    });
    const errSetup = setup({
      page: { evaluate },
      toolHandlers: { click: errorThrower as unknown as Handler },
    });
    const errBody = parseBody(
      await errSetup.handlers.act_and_sample!({
        action: { tool: "click" },
        metric: "scrollTop",
        durationMs: 10,
      }),
    );
    expect(errBody.action).toEqual({ ok: false, error: "sync boom" });

    const strSetup = setup({
      page: { evaluate },
      toolHandlers: { click: nonErrorThrower as unknown as Handler },
    });
    const strBody = parseBody(
      await strSetup.handlers.act_and_sample!({
        action: { tool: "click" },
        metric: "scrollTop",
        durationMs: 10,
      }),
    );
    expect(strBody.action).toEqual({ ok: false, error: "sync string boom" });
  });

  it("bounds act_and_diff scope to non-empty <= 16384 chars", () => {
    const { defs } = setup();
    const scopeSchema = defs.act_and_diff!.inputSchema!.scope!;
    expect(scopeSchema.safeParse("").success).toBe(false);
    expect(scopeSchema.safeParse("s".repeat(16_385)).success).toBe(false);
    expect(scopeSchema.safeParse("#main").success).toBe(true);
  });
});

describe("flake_check hardening", () => {
  it("returns aborted immediately when signal is pre-aborted", async () => {
    const { handlers, innerClick } = setup();
    const ac = new AbortController();
    ac.abort();
    const res = await handlers.flake_check!(
      { calls: [{ tool: "click" }], n: 3 },
      {
        signal: ac.signal,
      },
    );
    expect(parseBody(res)).toMatchObject({ ok: false, aborted: true });
    expect(innerClick).not.toHaveBeenCalled();
  });

  it("stops invoking inner handlers once signal aborts mid-run", async () => {
    const ac = new AbortController();
    const inner = vi.fn(async (): Promise<ToolResponse> => {
      ac.abort();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    });
    const { handlers } = setup({ toolHandlers: { click: inner } });
    const res = await handlers.flake_check!(
      { calls: [{ tool: "click" }, { tool: "click" }], n: 3 },
      { signal: ac.signal },
    );
    const body = parseBody(res);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(body.allGreen).toBe(false);
  });

  it("does not dispatch prototype or unknown inner tool names", async () => {
    const { handlers } = setup({
      toolHandlers: {},
      batchAllowedTools: new Set(["toString", "missing"]),
    });
    const res = await handlers.flake_check!({
      calls: [{ tool: "toString" }, { tool: "missing" }],
      n: 3,
    });
    const body = parseBody(res) as {
      steps: Array<{ tool: string; ok: number; errors: string[] }>;
    };
    expect(body.steps[0]?.ok).toBe(0);
    expect(body.steps[0]?.errors[0]).toContain("unknown tool");
    expect(body.steps[1]?.ok).toBe(0);
    expect(body.steps[1]?.errors[0]).toContain("unknown tool");
  });

  it("bounds label and expect string lengths in inputSchema", () => {
    const { defs } = setup();
    const callsSchema = defs.flake_check!.inputSchema!.calls!;
    expect(callsSchema.safeParse([{ tool: "click", label: "x".repeat(257) }]).success).toBe(false);
    expect(
      callsSchema.safeParse([{ tool: "click", expect: { valueEquals: "x".repeat(4_097) } }])
        .success,
    ).toBe(false);
    expect(
      callsSchema.safeParse([
        {
          tool: "click",
          label: "ok",
          expect: { displayTextIncludes: "ok", controlChanged: true },
        },
      ]).success,
    ).toBe(true);
  });
});
