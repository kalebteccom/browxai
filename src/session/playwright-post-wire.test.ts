// What a session whose wiring fails takes off its browser. The egress guard has to hold a
// launched browser until the caller has closed it; an attached one goes on without us.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { PostWireDeps } from "../engine/registry.js";
import type { SessionEntry } from "./registry.js";

const guard = vi.hoisted(() => ({ dispose: vi.fn(async () => undefined) }));
vi.mock("./egress-guard.js", () => ({ installEgressGuard: async () => guard }));

import { playwrightPostWire } from "./playwright-post-wire.js";

function entry(mode: "attached" | "persistent") {
  const context = Object.assign(new EventEmitter(), { pages: () => [] });
  const page = Object.assign(new EventEmitter(), { context: () => context });
  const consoleOff = vi.fn();
  const detach = vi.fn(async () => undefined);
  const e = {
    mode,
    session: { engine: "chromium", page: () => page },
    console: { attach: () => consoleOff },
    bridge: {
      attach: async () => {
        throw new Error("Target closed");
      },
      detach,
    },
  } as unknown as SessionEntry;
  return { e, consoleOff, detach };
}

describe("playwrightPostWire that fails", () => {
  it.each([
    { mode: "attached" as const, cleaned: 1 },
    { mode: "persistent" as const, cleaned: 0 },
  ])("$mode: takes off $cleaned of the guard, bridge and listeners", async ({ mode, cleaned }) => {
    guard.dispose.mockClear();
    const { e, consoleOff, detach } = entry(mode);
    await expect(playwrightPostWire(e, {} as PostWireDeps)).rejects.toThrow("Target closed");
    expect(guard.dispose).toHaveBeenCalledTimes(cleaned);
    expect(detach).toHaveBeenCalledTimes(cleaned);
    expect(consoleOff).toHaveBeenCalledTimes(cleaned);
    expect(e.egressGuard).toBe(cleaned ? undefined : guard);
  });
});
