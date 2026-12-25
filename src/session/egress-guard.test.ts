// Fail-closed wiring of the egress guard: no browser here, only the decisions
// about what happens when the request pause cannot be installed. The browser
// behavior is in test/keystone/egress-guard*.keystone.test.ts.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { EgressLog } from "../policy/egress-log.js";
import { BASE_EGRESS_POLICY } from "../policy/egress-policy.js";
import { installEgressGuard } from "./egress-guard.js";
import { childNode, EgressArmLimiter, rootNode } from "./egress-cdp-node.js";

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

describe("installEgressGuard - CDP command limits during arming", () => {
  it("fails closed when a page never answers Fetch.enable within commandTimeoutMs", async () => {
    const page = fakePage();
    const session = {
      send: vi.fn((m: string) => {
        if (m === "Target.getTargetInfo") {
          return Promise.resolve({ targetInfo: { targetId: "T1", type: "page" } });
        }
        if (m === "Fetch.enable") return new Promise(() => undefined);
        return Promise.resolve({});
      }),
      on: vi.fn(),
      once: vi.fn(),
      detach: vi.fn(async () => undefined),
    };
    const ctx = fakeContext([page], async () => session as never);
    await expect(
      installEgressGuard(new EgressLog(BASE_EGRESS_POLICY, async () => []), {
        context: ctx,
        cdp: true,
        limits: { commandTimeoutMs: 25 },
      }),
    ).rejects.toThrow(/egress-guard-arm|did not complete within 25ms/);
  });

  it("bounds concurrent target arms and fails closed past maxPendingArms", async () => {
    const root = new EventEmitter() as EventEmitter & {
      sent: Array<{ method: string; params: Record<string, unknown> }>;
      releaseAttaches: () => void;
    };
    let attached = 0;
    let maxInFlightAttach = 0;
    let inFlightAttach = 0;
    const pendingAttaches: Array<() => void> = [];
    Object.assign(root, {
      sent: [],
      detach: async () => undefined,
      releaseAttaches: () => {
        for (const fn of pendingAttaches.splice(0)) fn();
      },
      send: async (method: string, params: Record<string, unknown> = {}) => {
        root.sent.push({ method, params });
        if (method === "Target.getTargets") return { targetInfos: [] };
        if (method === "Target.attachToTarget") {
          if (params.targetId === "T1") return { sessionId: `S${++attached}` };
          inFlightAttach += 1;
          maxInFlightAttach = Math.max(maxInFlightAttach, inFlightAttach);
          await new Promise<void>((resolve) => pendingAttaches.push(resolve));
          inFlightAttach -= 1;
          return { sessionId: `S${++attached}` };
        }
        if (method === "Target.sendMessageToTarget") {
          const { id } = JSON.parse(String(params.message)) as { id: number };
          root.emit("Target.receivedMessageFromTarget", {
            sessionId: params.sessionId,
            message: JSON.stringify({ id, result: {} }),
          });
        }
        return {};
      },
    });
    const page = fakePage();
    const pageSession = Object.assign(new EventEmitter(), {
      send: async () => ({ targetInfo: { targetId: "T1", type: "page" } }),
      detach: async () => undefined,
    });
    const ctx = fakeContext([page], async () => pageSession as never);
    Object.assign(ctx, { browser: () => ({ newBrowserCDPSession: async () => root }) });
    const egress = new EgressLog(BASE_EGRESS_POLICY, async () => []);
    const t0 = Date.now();
    const guard = await installEgressGuard(egress, {
      context: ctx,
      cdp: true,
      limits: { maxConcurrentArms: 2, maxPendingArms: 4, commandTimeoutMs: 5_000 },
    });

    // Flood 6 new worker targets while arming slots are held open.
    for (let i = 1; i <= 6; i++) {
      root.emit("Target.targetCreated", {
        targetInfo: { targetId: `W${i}`, type: "service_worker" },
      });
    }
    await vi.waitFor(() => {
      const closed = root.sent.filter((m) => m.method === "Target.closeTarget");
      expect(closed.length).toBe(2);
    });
    // Concurrency on the wire never exceeded maxConcurrentArms (2).
    expect(maxInFlightAttach).toBe(2);
    expect(
      egress.since(t0).some((line) => line.includes("concurrent arming queue limit (4)")),
    ).toBe(true);

    // Release in-flight and queued attaches cleanly.
    root.releaseAttaches();
    await new Promise((r) => setImmediate(r));
    root.releaseAttaches();
    await guard.dispose();
  });

  it("caps in-flight CDP commands on childNode and rootNode", async () => {
    const raw = Object.assign(new EventEmitter(), {
      send: () => new Promise(() => undefined),
    }) as unknown as CDPSession;
    const root = rootNode(raw, { maxPending: 2 });
    void root.send("A").catch(() => undefined);
    void root.send("B").catch(() => undefined);
    await expect(root.send("C")).rejects.toThrow(/CDP in-flight command limit \(2\) exceeded/);

    const parent = {
      send: async () => ({}),
      on: () => () => undefined,
    };
    const child = childNode(parent, "S1", { maxPending: 2 });
    void child.send("Fetch.continueRequest").catch(() => undefined);
    void child.send("Fetch.continueRequest").catch(() => undefined);
    await expect(child.send("Fetch.continueRequest")).rejects.toThrow(
      /CDP in-flight command limit \(2\) exceeded for session S1/,
    );
  });

  it("never refuses the decision on a paused request at the in-flight limit", async () => {
    const raw = Object.assign(new EventEmitter(), {
      send: (method: string) =>
        method === "Fetch.continueRequest" ? Promise.resolve({}) : new Promise(() => undefined),
    }) as unknown as CDPSession;
    const root = rootNode(raw, { maxPending: 1 });
    void root.send("Hangs").catch(() => undefined);
    await expect(root.send("Fetch.continueRequest", {}, { uncapped: true })).resolves.toEqual({});

    const parent = {
      send: async () => ({}),
      on: () => () => undefined,
    };
    const child = childNode(parent, "S1", { maxPending: 1 });
    void child.send("Hangs").catch(() => undefined);
    let refused = false;
    void child
      .send("Fetch.failRequest", {}, { uncapped: true })
      .catch((e: Error) => (refused = /in-flight command limit/.test(e.message)));
    await new Promise((r) => setTimeout(r, 0));
    expect(refused).toBe(false);
  });

  it("never exceeds maxConcurrentArms when newcomers arrive during slot handoff", async () => {
    const limiter = new EgressArmLimiter({
      maxConcurrentArms: 2,
      maxPendingArms: 16,
      commandTimeoutMs: 5_000,
    });
    let active = 0;
    let maxActive = 0;
    const gates: Array<() => void> = [];

    const startTask = (): Promise<void> =>
      limiter.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise<void>((resolve) => gates.push(resolve));
        active -= 1;
      });

    // Fill both slots and queue two waiters.
    const t1 = startTask();
    const t2 = startTask();
    const q1 = startTask();
    const q2 = startTask();
    await Promise.resolve();
    expect(active).toBe(2);
    expect(gates).toHaveLength(2);

    // Release slot 1 (handing off to q1) and synchronously barge in with newcomers
    // before q1's microtask resumes.
    const newcomers: Array<Promise<void>> = [];
    const releaseFirst = gates.shift()!;
    releaseFirst();
    newcomers.push(startTask(), startTask());

    // Drain remaining gates until every task completes.
    for (let step = 0; step < 20; step++) {
      await new Promise((r) => setImmediate(r));
      while (gates.length > 0) {
        const g = gates.shift()!;
        g();
      }
    }
    await Promise.all([t1, t2, q1, q2, ...newcomers]);
    expect(maxActive).toBe(2);
    expect(active).toBe(0);
  });

  it("releases rootNode inFlight and childNode pending on sendBounded timeouts", async () => {
    const limiter = new EgressArmLimiter({ commandTimeoutMs: 15 });

    // Root node: repeated hung commands time out and release inFlight cleanly.
    let hangRoot = true;
    const lateResolvers: Array<(v: Record<string, unknown>) => void> = [];
    const raw = Object.assign(new EventEmitter(), {
      send: (method: string) => {
        if (hangRoot) {
          return new Promise<Record<string, unknown>>((resolve) => lateResolvers.push(resolve));
        }
        return Promise.resolve({ ok: method });
      },
    }) as unknown as CDPSession;
    const root = rootNode(raw, { maxPending: 2 });

    // 5 consecutive timeouts exceed maxPending (2) if inFlight leaked.
    for (let i = 0; i < 5; i++) {
      await expect(limiter.sendBounded(root, "Fetch.enable")).rejects.toThrow(
        /egress-guard-arm|did not complete within 15ms/,
      );
    }

    // Late resolution of all previously timed-out promises must not underflow inFlight.
    for (const resolve of lateResolvers.splice(0)) resolve({});
    await Promise.resolve();

    // Verify inFlight is strictly at 0 (not negative): 2 hung sends fill maxPending=2, 3rd rejects.
    const p1 = root.send("Hang1");
    const p2 = root.send("Hang2");
    await expect(root.send("Hang3")).rejects.toThrow(/CDP in-flight command limit \(2\) exceeded/);
    for (const resolve of lateResolvers.splice(0)) resolve({});
    await Promise.all([p1, p2]);

    // Normal command still succeeds after recovery.
    hangRoot = false;
    await expect(limiter.sendBounded(root, "Target.getTargets")).resolves.toEqual({
      ok: "Target.getTargets",
    });

    // Child node: repeated timed-out sends clear pending Map entries.
    const parentEmitter = new EventEmitter();
    let replyChild = false;
    const parentNode = {
      send: async (_method: string, params?: Record<string, unknown>) => {
        if (replyChild && params?.message) {
          const { id } = JSON.parse(String(params.message)) as { id: number };
          parentEmitter.emit("ev", "Target.receivedMessageFromTarget", {
            sessionId: params.sessionId,
            message: JSON.stringify({ id, result: { ok: true } }),
          });
        }
        return {};
      },
      on: (l: (m: string, p: Record<string, unknown>) => void) => {
        parentEmitter.on("ev", l);
        return () => void parentEmitter.off("ev", l);
      },
    };
    const child = childNode(parentNode, "S1", { maxPending: 2 });
    for (let i = 0; i < 5; i++) {
      await expect(limiter.sendBounded(child, "Fetch.enable")).rejects.toThrow(
        /egress-guard-arm|did not complete within 15ms/,
      );
    }
    replyChild = true;
    await expect(limiter.sendBounded(child, "Fetch.enable")).resolves.toEqual({ ok: true });
  });

  it("cleans up a timed-out waitingForDebugger child in adopt()", async () => {
    const root = new EventEmitter() as EventEmitter & {
      sent: Array<{ method: string; params: Record<string, unknown> }>;
    };
    let attached = 0;
    Object.assign(root, {
      sent: [],
      detach: async () => undefined,
      send: async (method: string, params: Record<string, unknown> = {}) => {
        root.sent.push({ method, params });
        if (method === "Target.attachToTarget") return { sessionId: `S${++attached}` };
        if (method === "Target.getTargets") return { targetInfos: [] };
        if (method === "Target.sendMessageToTarget") {
          // Answer commands for S1 (the main page), but hang child S_CHILD.
          if (params.sessionId === "S1") {
            const { id } = JSON.parse(String(params.message)) as { id: number };
            root.emit("Target.receivedMessageFromTarget", {
              sessionId: "S1",
              message: JSON.stringify({ id, result: {} }),
            });
          }
        }
        return {};
      },
    });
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
      limits: { commandTimeoutMs: 25 },
    });

    // Simulate page auto-attaching a waitingForDebugger child whose Fetch.enable hangs.
    root.emit("Target.receivedMessageFromTarget", {
      sessionId: "S1",
      message: JSON.stringify({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S_CHILD",
          waitingForDebugger: true,
          targetInfo: { targetId: "W_HUNG", type: "service_worker" },
        },
      }),
    });

    await vi.waitFor(() => {
      const closed = root.sent.some(
        (m) => m.method === "Target.closeTarget" && m.params.targetId === "W_HUNG",
      );
      expect(closed).toBe(true);
    });

    await guard.dispose();
    // S_CHILD was dropped after closeTarget, so dispose only detaches S1.
    const detached = root.sent
      .filter((m) => m.method === "Target.detachFromTarget")
      .map((m) => m.params.sessionId);
    expect(detached).toEqual(["S1"]);
  });

  it("keeps a running child it could not arm or close attached, so it never runs unwatched", async () => {
    const root = new EventEmitter() as EventEmitter & {
      sent: Array<{ method: string; params: Record<string, unknown> }>;
    };
    let attached = 0;
    Object.assign(root, {
      sent: [],
      detach: async () => undefined,
      send: async (method: string, params: Record<string, unknown> = {}) => {
        root.sent.push({ method, params });
        if (method === "Target.attachToTarget") return { sessionId: `S${++attached}` };
        if (method === "Target.getTargets") return { targetInfos: [] };
        if (method === "Target.closeTarget") throw new Error("no such target");
        if (method === "Target.sendMessageToTarget" && params.sessionId === "S1") {
          const { id } = JSON.parse(String(params.message)) as { id: number };
          root.emit("Target.receivedMessageFromTarget", {
            sessionId: "S1",
            message: JSON.stringify({ id, result: {} }),
          });
        }
        return {};
      },
    });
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
      limits: { commandTimeoutMs: 25 },
    });

    root.emit("Target.receivedMessageFromTarget", {
      sessionId: "S1",
      message: JSON.stringify({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S_RUN",
          waitingForDebugger: false,
          targetInfo: { targetId: "I_HUNG", type: "iframe" },
        },
      }),
    });

    await vi.waitFor(() => {
      const tried = root.sent.some(
        (m) => m.method === "Target.closeTarget" && m.params.targetId === "I_HUNG",
      );
      expect(tried).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));
    const detachedChild = root.sent.some(
      (m) =>
        m.method === "Target.sendMessageToTarget" &&
        String(m.params.message).includes("Target.detachFromTarget") &&
        String(m.params.message).includes("S_RUN"),
    );
    expect(detachedChild).toBe(false);
    await guard.dispose();
  });
});
