// Unit tests for the `page` sub-interface gate on `fill_form`, `watch`, and
// `act_and_sample`. On engines that declare no `page` sub-interface (native
// phone, desktop, Safari), each handler must return the standard structured
// engine refusal envelope before touching `ctxFor` / `requirePage` or
// dispatching any inner action.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  assertEngineSubInterface,
  type EngineKind,
  type EngineSubInterface,
} from "../engine/index.js";
import type { SessionEntry } from "../session/registry.js";
import { registerFormsFillTools } from "./forms-fill-tools.js";
import { registerReadObserveBufferTools } from "./read-observe-buffer-tools.js";
import { registerBatchActTools } from "./batch-act-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";
import { jsonResultWithEstimate } from "./json-result.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function realSubInterfaceGate(
  toolName: string,
  sub: EngineSubInterface,
  e: SessionEntry,
): ToolResponse | null {
  const refusal = assertEngineSubInterface(toolName, e.session.engine, sub);
  if (!refusal) return null;
  return jsonResultWithEstimate({
    ok: false,
    error: refusal.error,
    engine: e.session.engine,
    hint: refusal.hint,
  });
}

function makeHost(engine: EngineKind) {
  const handlers: Record<string, Handler> = {};
  const ctxFor = vi.fn(() => {
    throw new Error(`ctxFor must not run on ${engine}`);
  });
  const asTarget = vi.fn(() => {
    throw new Error(`asTarget must not run on ${engine}`);
  });
  const innerClick = vi.fn(async () => jsonResultWithEstimate({ ok: true }));
  const subInterfaceGate = vi.fn(realSubInterfaceGate);

  const entry = {
    id: "s1",
    refs: { refByNameLookup: vi.fn() },
    session: { engine },
  } as unknown as SessionEntry;

  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => null,
    engineGate: () => null,
    subInterfaceGate,
    entryFor: async () => entry,
    actionTimeout: () => ({ ms: 1000 }),
    asActionResultText: vi.fn(() => {
      throw new Error(`asActionResultText must not run on ${engine}`);
    }),
    ctxFor,
    asTarget,
    egressFor: () => ({ maskDeep: (x: unknown) => x }),
    toolHandlers: { click: innerClick },
    batchAllowedTools: new Set(["click"]),
  } as unknown as ToolHost;

  registerFormsFillTools(host);
  registerReadObserveBufferTools(host);
  registerBatchActTools(host);

  return { handlers, ctxFor, asTarget, innerClick, subInterfaceGate, entry };
}

function parseBody(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

const PAGE_FREE_ENGINES: readonly EngineKind[] = [
  "ios-app",
  "android-app",
  "macos-app",
  "windows-app",
  "linux-app",
  "safari",
];

describe("page sub-interface gates on fill_form, watch, and act_and_sample", () => {
  it.each(PAGE_FREE_ENGINES)(
    "fill_form refuses with the standard envelope on %s without calling ctxFor",
    async (engine) => {
      const { handlers, ctxFor, subInterfaceGate, entry } = makeHost(engine);
      const res = await handlers.fill_form!({
        fields: [{ ref: "e1", value: "hello" }],
      });
      const body = parseBody(res);
      expect(body.ok).toBe(false);
      expect(body.engine).toBe(engine);
      expect(String(body.error)).toContain("fill_form");
      expect(typeof body.hint).toBe("string");
      expect(typeof body.tokensEstimate).toBe("number");
      expect(subInterfaceGate).toHaveBeenCalledWith("fill_form", "page", entry);
      expect(ctxFor).not.toHaveBeenCalled();
    },
  );

  it.each(PAGE_FREE_ENGINES)(
    "watch refuses with the standard envelope on %s without calling ctxFor",
    async (engine) => {
      const { handlers, ctxFor, subInterfaceGate, entry } = makeHost(engine);
      const res = await handlers.watch!({ durationMs: 100 });
      const body = parseBody(res);
      expect(body.ok).toBe(false);
      expect(body.engine).toBe(engine);
      expect(String(body.error)).toContain("watch");
      expect(typeof body.hint).toBe("string");
      expect(typeof body.tokensEstimate).toBe("number");
      expect(subInterfaceGate).toHaveBeenCalledWith("watch", "page", entry);
      expect(ctxFor).not.toHaveBeenCalled();
    },
  );

  it.each(PAGE_FREE_ENGINES)(
    "act_and_sample refuses with the standard envelope on %s without running the inner action",
    async (engine) => {
      const { handlers, asTarget, innerClick, subInterfaceGate, entry } = makeHost(engine);
      const res = await handlers.act_and_sample!({
        action: { tool: "click", args: { ref: "e1" } },
        metric: "scrollTop",
        durationMs: 100,
        ref: "e1",
      });
      const body = parseBody(res);
      expect(body.ok).toBe(false);
      expect(body.engine).toBe(engine);
      expect(String(body.error)).toContain("act_and_sample");
      expect(typeof body.hint).toBe("string");
      expect(typeof body.tokensEstimate).toBe("number");
      expect(subInterfaceGate).toHaveBeenCalledWith("act_and_sample", "page", entry);
      expect(asTarget).not.toHaveBeenCalled();
      expect(innerClick).not.toHaveBeenCalled();
    },
  );
});
