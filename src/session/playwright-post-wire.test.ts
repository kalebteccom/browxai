// What a session whose wiring fails takes off its browser. The egress guard has to hold a
// launched browser until the caller has closed it; an attached one goes on without us.

import { EventEmitter } from "node:events";
import type { BrowserContext } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import type { PostWireDeps } from "../engine/registry.js";
import type { SessionEntry } from "./registry.js";
import { POST_WIRE_PAGE_CALL_MS } from "../util/deadline.js";
import { applyOverlayHide } from "../helper/overlay-hide.js";
import { attachPermissionPolicy, PermissionPolicyState } from "./permission.js";

const guard = vi.hoisted(() => ({ dispose: vi.fn(async () => undefined) }));
vi.mock("./egress-guard.js", () => ({ installEgressGuard: async () => guard }));

import { playwrightPostWire, wireContext } from "./playwright-post-wire.js";

function entry(mode: "attached" | "persistent") {
  const context = Object.assign(new EventEmitter(), { pages: () => [] });
  const page = Object.assign(new EventEmitter(), { context: () => context });
  const consoleOff = vi.fn();
  const detach = vi.fn(async () => undefined);
  const e = {
    mode,
    session: { engine: "chromium", playwright: () => ({ page, context }) },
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

describe("bounded per-page init-script injection on hung tabs", () => {
  it("skips a hung page after POST_WIRE_PAGE_CALL_MS and still wires healthy pages", async () => {
    vi.useFakeTimers();
    try {
      const hungPage = { evaluate: () => new Promise(() => undefined) };
      const healthyEval = vi.fn(async () => undefined);
      const healthyPage = { evaluate: healthyEval };
      const ctx = {
        addInitScript: vi.fn(async () => undefined),
        exposeBinding: vi.fn(async () => undefined),
        pages: () => [hungPage, healthyPage],
      } as unknown as BrowserContext;

      const overlayDone = applyOverlayHide(ctx, [".cookie-banner"]);
      await vi.advanceTimersByTimeAsync(POST_WIRE_PAGE_CALL_MS);
      await overlayDone;
      expect(healthyEval).toHaveBeenCalledTimes(1);

      const permDone = attachPermissionPolicy(ctx, new PermissionPolicyState(), async () => "deny");
      await vi.advanceTimersByTimeAsync(POST_WIRE_PAGE_CALL_MS);
      await permDone;
      expect(healthyEval).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("eager ws-interactive installation", () => {
  it("installs the WebSocket wrapper during wireContext when action is enabled", async () => {
    const context = Object.assign(new EventEmitter(), {
      pages: () => [],
      addInitScript: vi.fn(async () => undefined),
      exposeBinding: vi.fn(async () => undefined),
      grantPermissions: vi.fn(async () => undefined),
    });
    const page = Object.assign(new EventEmitter(), {
      context: () => context,
      evaluate: vi.fn(async () => undefined),
    });
    const wsInstall = vi.fn(async () => undefined);
    const workersInstall = vi.fn(async () => undefined);
    const e = {
      mode: "incognito",
      session: { engine: "chromium", playwright: () => ({ page, context }) },
      console: { attach: () => () => undefined },
      bridge: { attach: async () => undefined, detach: async () => undefined },
      dialog: { current: () => ({ mode: "dismiss" }) },
      permission: { hasContext: () => true, current: () => ({ default: "deny", overrides: {} }) },
      notification: { hasContext: () => true, current: () => ({ mode: "allow" }) },
      fsPicker: { hasContext: () => true },
      downloads: { isCapturing: () => false },
      webDeviceEmulation: { hasContext: () => true },
      deviceEmulation: {},
      wsInteractive: { install: wsInstall },
      workers: { installPageWrapper: workersInstall },
      secrets: null,
    } as unknown as SessionEntry;
    const deps = {
      caps: { enabled: new Set(["read", "navigation", "action"]) },
      configStore: { resolve: () => ({ hideOverlaySelectors: [] }) },
      workspace: { root: "/tmp/ws" },
    } as unknown as PostWireDeps;

    const offs: Array<() => void> = [];
    await wireContext(e, e.session, deps, offs);
    expect(wsInstall).toHaveBeenCalledTimes(1);
    expect(wsInstall).toHaveBeenCalledWith(page, undefined);
    expect(workersInstall).toHaveBeenCalledTimes(1);
    for (const off of offs) off();
  });
});
