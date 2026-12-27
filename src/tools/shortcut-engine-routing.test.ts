// Handler unit tests for how `shortcut` routes per engine:
// - a browser engine with a Page keeps the page-side handled report;
// - a desktop-app engine sends the chords through its action substrate's
//   `shortcut` hook and never reaches `requirePage`;
// - safari, ios-app and android-app refuse by name before any substrate call;
// - a Page-free engine with no hook gets the standard sub-interface refusal.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  assertEngineRefuses,
  assertEngineSubInterface,
  type EngineKind,
  type EngineSubInterface,
} from "../engine/index.js";
import type { SessionEntry } from "../session/registry.js";
import type { SubstrateShortcutArgs } from "../page/action-substrate-types.js";
import { ClipboardBuffer } from "../page/clipboard.js";
import { registerActionCoreTools } from "./action-core-tools.js";
import type { ToolResponse } from "./host.js";
import { jsonResultWithEstimate } from "./json-result.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;
type Body = Record<string, unknown>;

function refusalText(
  refusal: { error: string; hint: string } | null,
  engine: EngineKind,
): ToolResponse | null {
  return refusal
    ? jsonResultWithEstimate({ ok: false, error: refusal.error, engine, hint: refusal.hint })
    : null;
}

function setup(
  engine: EngineKind,
  opts: {
    page?: unknown;
    shortcut?: (args: SubstrateShortcutArgs) => Promise<unknown>;
  } = {},
) {
  const handlers: Record<string, Handler> = {};
  const session = {
    engine,
    ...(opts.page ? { playwright: () => ({ page: opts.page, context: {} }) } : {}),
  };
  const entry = {
    id: "s1",
    refs: {},
    session,
    clipboard: new ClipboardBuffer(),
  } as unknown as SessionEntry;
  const actionsFor = vi.fn(() => (opts.shortcut ? { shortcut: opts.shortcut } : {}));
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => null,
    entryFor: async () => entry,
    engineGate: (tool: string, e: SessionEntry) =>
      refusalText(assertEngineRefuses(tool, e.session.engine), e.session.engine),
    subInterfaceGate: (tool: string, sub: EngineSubInterface, e: SessionEntry) =>
      refusalText(assertEngineSubInterface(tool, e.session.engine, sub), e.session.engine),
    asTarget: (args: { selector?: string }) => ({ selector: args.selector }),
    actionTimeout: () => ({ ms: 1000 }),
    actionsFor,
    caps: { enabled: new Set(["action"]) },
  };
  registerActionCoreTools(host as unknown as Parameters<typeof registerActionCoreTools>[0]);
  return { shortcut: handlers.shortcut!, actionsFor };
}

function bodyOf(res: ToolResponse): Body {
  return JSON.parse((res.content[0] as { text: string }).text) as Body;
}

describe("shortcut: per-engine routing", () => {
  it("keeps the page-side handled report on a browser engine", async () => {
    const press = vi.fn(async () => undefined);
    const page = {
      evaluate: vi.fn(async () => ({ events: [], active: null })),
      keyboard: { press },
    };
    const { shortcut } = setup("chromium", { page });
    const body = bodyOf(await shortcut({ keys: ["Control+A", "Control+Shift+K"] }));
    expect(press.mock.calls).toEqual([["Control+A"], ["Control+Shift+K"]]);
    expect(body).toMatchObject({ ok: true, keys: ["Control+A", "Control+Shift+K"] });
    expect(body.handled).toBe(false);
    expect(body.events).toEqual([]);
  });

  it("sends the chords through the desktop substrate without a page", async () => {
    const hook = vi.fn(async (args: SubstrateShortcutArgs) => ({
      ok: true,
      keys: args.keys,
      sent: args.keys.length,
      note: "sent as OS key events",
    }));
    const { shortcut } = setup("macos-app", { shortcut: hook });
    const body = bodyOf(await shortcut({ keys: "Meta+T" }));
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith({ keys: ["Meta+T"], target: undefined });
    expect(body).toMatchObject({ ok: true, keys: ["Meta+T"], sent: 1 });
    expect(JSON.stringify(body)).not.toMatch(/no browser page/);
  });

  it("passes a target to the desktop substrate", async () => {
    const hook = vi.fn(async (args: SubstrateShortcutArgs) => ({
      ok: true,
      keys: args.keys,
      sent: args.keys.length,
      note: "n",
    }));
    const { shortcut } = setup("linux-app", { shortcut: hook });
    await shortcut({ keys: ["Control+A"], selector: '[identifier="name"]' });
    expect(hook).toHaveBeenCalledWith({
      keys: ["Control+A"],
      target: { selector: '[identifier="name"]' },
    });
  });

  it.each(["safari", "ios-app", "android-app"] as const)(
    "refuses by name on %s before any substrate call",
    async (engine) => {
      const { shortcut, actionsFor } = setup(engine);
      const body = bodyOf(await shortcut({ keys: ["Meta+A"] }));
      expect(body.ok).toBe(false);
      expect(body.engine).toBe(engine);
      expect(body.error).toBe(`tool "shortcut" is refused on the "${engine}" engine`);
      expect(body.hint).toMatch(/no key-chord path/);
      expect(body.hint).toMatch(/`press`/);
      expect(actionsFor).not.toHaveBeenCalled();
    },
  );

  it("refuses with the page sub-interface envelope on a Page-free engine with no hook", async () => {
    const { shortcut } = setup("windows-app");
    const body = bodyOf(await shortcut({ keys: ["Control+A"] }));
    expect(body).toMatchObject({ ok: false, engine: "windows-app" });
    expect(body.error).toBe(
      'tool "shortcut" is not supported on the "windows-app" engine: it has no "page" sub-interface',
    );
    expect(typeof body.hint).toBe("string");
  });
});
