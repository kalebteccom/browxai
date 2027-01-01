import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerDeviceEmulationTools } from "./device-emulation-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";

type CapturedDef = { inputSchema?: z.ZodRawShape };
type CapturedHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function setup(extraHost: Record<string, unknown> = {}) {
  const defs: Record<string, CapturedDef> = {};
  const handlers: Record<string, CapturedHandler> = {};
  const set = vi.fn((_api: string, devices: unknown[]) => ({ devices }));
  const entry = {
    id: "s1",
    mode: "incognito",
    session: { engine: "chromium" },
    webDeviceEmulation: { set },
  };
  const host = {
    z,
    register: (name: string, def: CapturedDef, handler: CapturedHandler) => {
      defs[name] = def;
      handlers[name] = handler;
    },
    gateCheck: () => null,
    subInterfaceGate: () => null,
    entryFor: async () => entry,
    ...extraHost,
  } as unknown as ToolHost;

  registerDeviceEmulationTools(host);
  return { defs, handlers, set, entry };
}

function bodyOf(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { type: "text"; text: string }).text) as Record<
    string,
    unknown
  >;
}

describe("device-emulation-tools", () => {
  it("enforces schema bounds for arrays, strings, and 16/8-bit numeric fields", () => {
    const { defs } = setup();
    const schema = z.object(defs.emulate_hid!.inputSchema);
    expect(schema.safeParse({ devices: [{ vendorId: 0xffff, productId: 0xffff }] }).success).toBe(
      true,
    );
    expect(schema.safeParse({ devices: [{ vendorId: 0x1_0000 }] }).success).toBe(false);
    expect(schema.safeParse({ devices: [{ productId: 0x1_0000 }] }).success).toBe(false);
    expect(schema.safeParse({ devices: [{ deviceClass: 0x100 }] }).success).toBe(false);
    expect(schema.safeParse({ devices: [{ deviceSubclass: 0x100 }] }).success).toBe(false);
    expect(schema.safeParse({ devices: [{ deviceProtocol: 0x100 }] }).success).toBe(false);
    expect(schema.safeParse({ devices: [{ name: "x".repeat(257) }] }).success).toBe(false);
    expect(schema.safeParse({ devices: [{ services: Array(65).fill("180d") }] }).success).toBe(
      false,
    );
    expect(schema.safeParse({ devices: [{ collections: Array(33).fill({}) }] }).success).toBe(
      false,
    );
    expect(schema.safeParse({ devices: Array(33).fill({}) }).success).toBe(false);
  });

  it("checks subInterfaceGate('page') before mutating device catalog", async () => {
    const refusal: ToolResponse = {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: "no page" }) }],
    };
    const subInterfaceGate = vi.fn(() => refusal);
    const { handlers, set, entry } = setup({ subInterfaceGate });
    const res = await handlers.emulate_usb!({ devices: [] });
    expect(res).toBe(refusal);
    expect(subInterfaceGate).toHaveBeenCalledWith("emulate_usb", "page", entry);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects non-JSON, forbidden-key, circular, deep, and oversized collections without mutating state", async () => {
    const { handlers, set } = setup();

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } };
    const manyUndefinedKeys = Object.fromEntries(
      Array.from({ length: 33 * 1024 }, (_, i) => [`k${i}`, undefined]),
    );

    const badCases: Array<[string, unknown[]]> = [
      ["bigint", [{ usage: 1n }]],
      ["function", [{ fn: () => 1 }]],
      ["symbol", [{ s: Symbol("x") }]],
      ["circular", [circular]],
      ["__proto__", [protoObj]],
      ["constructor", [{ constructor: {} }]],
      ["prototype", [{ prototype: {} }]],
      ["too deep", [deep]],
      ["oversized", [{ blob: "a".repeat(33 * 1024) }]],
      ["undefined-key spam", [manyUndefinedKeys]],
    ];

    for (const [label, collections] of badCases) {
      const body = bodyOf(await handlers.emulate_hid!({ devices: [{ collections }] }));
      expect(body.ok, label).toBe(false);
    }
    expect(set).not.toHaveBeenCalled();
  });

  it("deep-clones valid collections so caller mutations do not alias stored state", async () => {
    const { handlers, set } = setup();
    const input = [{ usagePage: 1, children: [{ usage: 6 }] }];
    const body = bodyOf(await handlers.emulate_hid!({ devices: [{ collections: input }] }));
    expect(body.ok).toBe(true);
    expect(set).toHaveBeenCalledTimes(1);
    const stored = (set.mock.calls[0]![1] as Array<{ collections: typeof input }>)[0]!.collections;
    input[0]!.children[0]!.usage = 99;
    expect(stored[0]!.children[0]!.usage).toBe(6);
  });
});
