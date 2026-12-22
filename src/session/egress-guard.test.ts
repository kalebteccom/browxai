// Fail-closed wiring of the egress guard: no browser here, only the decisions
// about what happens when the request pause cannot be installed. The browser
// behavior is in test/keystone/egress-guard*.keystone.test.ts.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import { EgressLog } from "../policy/egress-log.js";
import { BASE_EGRESS_POLICY } from "../policy/egress-policy.js";
import { installEgressGuard } from "./egress-guard.js";

function fakePage(): Page & EventEmitter {
  const p = new EventEmitter() as Page & EventEmitter;
  Object.assign(p, {
    close: vi.fn(async () => undefined),
    url: () => "about:blank",
    opener: async () => null,
    isClosed: () => false,
  });
  return p;
}

function fakeContext(pages: Page[], newCDPSession: () => Promise<never>): BrowserContext {
  const c = new EventEmitter() as unknown as BrowserContext & EventEmitter;
  Object.assign(c, {
    pages: () => pages,
    browser: () => null,
    newCDPSession,
    addInitScript: async () => ({ dispose: async () => undefined }),
  });
  return c;
}

describe("installEgressGuard fails closed", () => {
  it("rejects when the session's first page cannot be watched, so the session does not open", async () => {
    const page = fakePage();
    const ctx = fakeContext([page], async () => {
      throw new Error("target closed");
    });
    await expect(
      installEgressGuard(new EgressLog(BASE_EGRESS_POLICY, async () => []), {
        context: ctx,
        cdp: true,
      }),
    ).rejects.toThrow("target closed");
  });

  it("closes a later page it cannot watch, and says so", async () => {
    let fail = false;
    const first = fakePage();
    const later = fakePage();
    const session = {
      send: vi.fn(async (m: string) =>
        m === "Target.getTargetInfo" ? { targetInfo: { targetId: "T1", type: "page" } } : {},
      ),
      on: vi.fn(),
      once: vi.fn(),
      detach: vi.fn(async () => undefined),
    };
    const ctx = fakeContext([first], async () => {
      if (fail) throw new Error("target closed");
      return session as never;
    }) as BrowserContext & EventEmitter;
    const egress = new EgressLog(BASE_EGRESS_POLICY, async () => []);
    const t0 = Date.now();
    await installEgressGuard(egress, { context: ctx, cdp: true });
    fail = true;
    ctx.emit("page", later);
    await vi.waitFor(() => expect(later.close).toHaveBeenCalled());
    expect(egress.since(t0)).toEqual([
      "egress-guard: could not watch a new page (target closed), so it was closed",
    ]);
  });
});

describe("installEgressGuard and targets that close", () => {
  /** A browser-level CDP session whose child sessions answer every command. */
  function browserSession() {
    const s = new EventEmitter() as EventEmitter & { sent: Array<Record<string, unknown>> };
    let attached = 0;
    Object.assign(s, {
      sent: [],
      detach: async () => undefined,
      send: async (method: string, params: Record<string, unknown> = {}) => {
        s.sent.push({ method, ...params });
        if (method === "Target.attachToTarget") return { sessionId: `S${++attached}` };
        if (method === "Target.getTargets") return { targetInfos: [] };
        if (method === "Target.sendMessageToTarget") {
          const { id } = JSON.parse(String(params.message)) as { id: number };
          s.emit("Target.receivedMessageFromTarget", {
            sessionId: params.sessionId,
            message: JSON.stringify({ id, result: {} }),
          });
        }
        return {};
      },
    });
    return s;
  }

  it("forgets the session of a target the browser detached", async () => {
    const root = browserSession();
    const page = fakePage();
    const pageSession = Object.assign(new EventEmitter(), {
      send: async () => ({ targetInfo: { targetId: "T1", type: "page" } }),
      detach: async () => undefined,
    });
    const ctx = fakeContext([page], async () => pageSession as never);
    Object.assign(ctx, { browser: () => ({ newBrowserCDPSession: async () => root }) });
    const guard = await installEgressGuard(new EgressLog(BASE_EGRESS_POLICY, async () => []), {
      context: ctx,
      cdp: true,
    });
    const worker = { targetId: "W1", type: "service_worker" };
    root.emit("Target.targetCreated", { targetInfo: worker });
    const attaches = () => root.sent.filter((m) => m.method === "Target.attachToTarget").length;
    await vi.waitFor(() => expect(attaches()).toBe(2));
    await new Promise((r) => setImmediate(r));
    root.emit("Target.detachedFromTarget", { sessionId: "S2" });

    await guard.dispose();
    const detached = root.sent
      .filter((m) => m.method === "Target.detachFromTarget")
      .map((m) => m.sessionId);
    expect(detached).toEqual(["S1"]);
  });
});
