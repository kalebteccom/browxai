// Focused regression tests for `batch-human-tools`: await_human input bounds,
// stderr log sanitization, empty choose refusal, failedWait abort precedence,
// and batch AbortSignal propagation + label/expect bounds.

import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import { log } from "../util/logging.js";
import type { ToolCallContext, ToolResponse } from "./host.js";
import { registerBatchHumanTools } from "./batch-human-tools.js";

type Handler = (args: Record<string, unknown>, ctx?: ToolCallContext) => Promise<ToolResponse>;
type RegisteredDef = { description?: string; inputSchema?: Record<string, z.ZodTypeAny> };

function setup(
  opts: {
    toolHandlers?: Record<string, Handler>;
    awaitSignal?: () => Promise<unknown>;
    batchAllowedTools?: Set<string>;
  } = {},
) {
  const handlers: Record<string, Handler> = {};
  const defs: Record<string, RegisteredDef> = {};
  const entry = {
    id: "default",
    secrets: { register: vi.fn(), applyMaskDeep: <T>(x: T) => x },
    bridge: {
      world: "browxai-test",
      newTicket: () => "t1",
      answerHint: (call: string) => call,
      usesOperatorChannel: () => true,
      maskText: (text: string) => text,
      control: { cue: "cue", show: () => ({ hide: async () => {} }), countdown: () => {} },
      onDetectionPending: () => () => {},
      awaitSignal: opts.awaitSignal ?? (async () => ({ data: "ok" })),
    },
  };
  const host = {
    z,
    register: (name: string, def: RegisteredDef, handler: Handler) => {
      defs[name] = def;
      handlers[name] = handler;
    },
    gateCheck: () => null,
    entryFor: async () => entry,
    registry: { list: () => [] },
    toolHandlers: opts.toolHandlers ?? {},
    batchAllowedTools: opts.batchAllowedTools ?? new Set(["click"]),
  };
  registerBatchHumanTools(host as unknown as Parameters<typeof registerBatchHumanTools>[0]);
  return { handlers, defs };
}

function parseBody(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("await_human hardening", () => {
  it("bounds prompt and choices lengths in inputSchema", () => {
    const { defs } = setup();
    const schema = defs.await_human!.inputSchema!;
    expect(schema.prompt!.safeParse("").success).toBe(false);
    expect(schema.prompt!.safeParse("a".repeat(4_001)).success).toBe(false);
    expect(schema.prompt!.safeParse("ok").success).toBe(true);
    expect(schema.choices!.safeParse(["a".repeat(501)]).success).toBe(false);
    expect(schema.choices!.safeParse(Array.from({ length: 257 }, () => "x")).success).toBe(false);
    expect(schema.choices!.safeParse(Array.from({ length: 256 }, () => "x")).success).toBe(true);
  });

  it("refuses kind=choose with missing or empty choices before entryFor", async () => {
    const { handlers } = setup();
    const empty = parseBody(
      await handlers.await_human!({ kind: "choose", prompt: "pick", choices: [] }),
    );
    expect(empty.error).toBe('await_human: `kind: "choose"` requires a non-empty `choices` array.');
    const missing = parseBody(await handlers.await_human!({ kind: "choose", prompt: "pick" }));
    expect(missing.error).toBe(
      'await_human: `kind: "choose"` requires a non-empty `choices` array.',
    );
  });

  it("strips ANSI CSI/OSC, bidi format chars, and newlines and caps logged choices at 20", async () => {
    const spy = vi.spyOn(log, "info").mockImplementation(() => {});
    const { handlers } = setup();
    const choices = Array.from({ length: 25 }, (_, i) =>
      i === 0 ? "opt\x1b[31m0\x1b[0m\u202E\r\nfake" : `opt-${i}`,
    );
    await handlers.await_human!({
      kind: "choose",
      prompt: "hi\x1b]0;spoof\x07\x1b[2J\x9b31m\u202E\r\n\u2028\u2029spoofed",
      choices,
    });
    const line = String(spy.mock.calls[0]?.[0] ?? "");
    expect(line).not.toContain("\x1b");
    expect(line).not.toContain("\x9b");
    expect(line).not.toContain("\u202E");
    expect(line).not.toContain("\u2028");
    expect(line).not.toContain("\u2029");
    expect(line).not.toContain("spoof\x07");
    expect(line).toContain("hi spoofed");
    expect(line).toContain("[0] opt0 fake");
    expect(line).toContain("[19] opt-19");
    expect(line).not.toContain("[20]");
    expect(line).toContain("(+5 more)");
  });

  it("prefers aborted over timedOut when an abort message contains 'timed out'", async () => {
    const { handlers } = setup({
      awaitSignal: async () => {
        throw new Error("human-aborted: timed out waiting");
      },
    });
    const body = parseBody(await handlers.await_human!({ kind: "acknowledge", prompt: "go" }));
    expect(body.aborted).toBe(true);
    expect(body.timedOut).toBe(false);
    expect(String(body.error)).toContain("human-aborted:");
  });
});

describe("batch hardening", () => {
  it("returns aborted immediately when signal is pre-aborted", async () => {
    const click = vi.fn(async (): Promise<ToolResponse> => ({
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    }));
    const { handlers } = setup({ toolHandlers: { click } });
    const ac = new AbortController();
    ac.abort();
    const body = parseBody(
      await handlers.batch!({ calls: [{ tool: "click" }] }, { signal: ac.signal }),
    );
    expect(body).toMatchObject({ ok: false, aborted: true, error: "aborted: request cancelled" });
    expect(click).not.toHaveBeenCalled();
  });

  it("stops invoking inner handlers once signal aborts mid-batch even with stopOnError=false", async () => {
    const ac = new AbortController();
    const click = vi.fn(async (): Promise<ToolResponse> => {
      ac.abort();
      return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    });
    const { handlers } = setup({ toolHandlers: { click } });
    const body = parseBody(
      await handlers.batch!(
        { calls: [{ tool: "click" }, { tool: "click" }, { tool: "click" }], stopOnError: false },
        { signal: ac.signal },
      ),
    ) as { results: Array<{ ok: boolean; result?: { aborted?: boolean } }> };
    expect(click).toHaveBeenCalledTimes(1);
    expect(body.results[1]?.ok).toBe(false);
    expect(body.results[1]?.result?.aborted).toBe(true);
    expect(body.results[2]?.ok).toBe(false);
    expect(body.results[2]?.result?.aborted).toBe(true);
  });

  it("does not dispatch prototype keys and bounds label/expect strings", async () => {
    const { handlers, defs } = setup({
      toolHandlers: {},
      batchAllowedTools: new Set(["toString"]),
    });
    const body = parseBody(await handlers.batch!({ calls: [{ tool: "toString" }] })) as {
      failedAt: number | null;
      results: Array<{ ok: boolean; error?: string }>;
    };
    expect(body.failedAt).toBe(0);
    expect(body.results[0]?.ok).toBe(false);
    expect(body.results[0]?.error).toContain("unknown tool");

    const callsSchema = defs.batch!.inputSchema!.calls!;
    expect(callsSchema.safeParse([{ tool: "toString", label: "x".repeat(257) }]).success).toBe(
      false,
    );
    expect(
      callsSchema.safeParse([
        { tool: "toString", expect: { containerTextIncludes: "x".repeat(4_097) } },
      ]).success,
    ).toBe(false);
  });
});
