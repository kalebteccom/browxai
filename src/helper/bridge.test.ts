import { describe, it, expect, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import { BrowxBridge } from "./bridge.js";
import { CDP_OPEN_MS } from "../util/cdp-open.js";
import { TEARDOWN_PAGE_CALL_MS } from "../util/deadline.js";
import type { OperatorAsk, OperatorChannel } from "./operator-channel.js";

describe("BrowxBridge — detach state", () => {
  it("isDetached() is false until detach() runs, and a second detach() is a no-op", async () => {
    const b = new BrowxBridge();
    expect(b.isDetached()).toBe(false);
    await b.detach();
    expect(b.isDetached()).toBe(true);
    await b.detach();
    expect(b.isDetached()).toBe(true);
  });

  it("detach() ends when the page never answers the binding removal", async () => {
    vi.useFakeTimers();
    try {
      const b = new BrowxBridge();
      const detachCdp = vi.fn(async () => undefined);
      const cdp = { send: () => new Promise(() => undefined), detach: detachCdp };
      (b as unknown as { channels: Map<unknown, unknown> }).channels.set({}, { cdp });
      const detached = b.detach();
      await vi.advanceTimersByTimeAsync(TEARDOWN_PAGE_CALL_MS);
      await detached;
      expect(detachCdp).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("detach() ends when the page never answers the CDP detach either", async () => {
    vi.useFakeTimers();
    try {
      const b = new BrowxBridge();
      const never = () => new Promise(() => undefined);
      (b as unknown as { channels: Map<unknown, unknown> }).channels.set(
        {},
        { cdp: { send: never, detach: never } },
      );
      const ended = vi.fn();
      void b.detach().then(ended);
      await vi.advanceTimersByTimeAsync(TEARDOWN_PAGE_CALL_MS);
      expect(ended).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, boolean, "respond" | "proceed", RegExp]>([
    // An unattached bridge stands in for an engine without CDP: there is no
    // isolated world to answer from, so a caller must not be left waiting.
    [
      "awaitSignal() refuses at once when no page carries the human channel",
      false,
      "respond",
      /^no-human-channel:/,
    ],
    ["awaitSignal() refuses after detach()", true, "proceed", /no-human-channel/],
  ])("%s", async (_label, detach, signal, message) => {
    const b = new BrowxBridge();
    if (detach) await b.detach();
    else expect(b.humanChannelAvailable()).toBe(false);
    await expect(b.awaitSignal(signal, 0)).rejects.toThrow(message);
  });
});

describe("BrowxBridge — operator channel", () => {
  const approval = {
    kind: "approval",
    scope: "byob_action",
    tool: "click",
    summary: "click on an attached browser",
  } as const;

  function withOperator(ask: OperatorChannel["ask"]) {
    return new BrowxBridge({
      operator: { ask, close: () => undefined },
      sessionId: "alpha",
      mask: <T>(v: T): T => v,
    });
  }

  it("counts as a human channel with no CDP page attached", async () => {
    const b = withOperator(async () => ({ decision: "approve" }));
    expect(b.humanChannelAvailable()).toBe(true);
    expect(b.usesOperatorChannel()).toBe(true);
    await b.detach();
    expect(b.humanChannelAvailable()).toBe(false);
  });

  it("maps approve and deny to the confirm signal the callers parse", async () => {
    const b = withOperator(async (req) => ({
      decision:
        req.prompt.kind === "approval" && req.prompt.scope === "byob_action" ? "approve" : "deny",
    }));
    await expect(b.awaitSignal("respond", 1_000, "t", approval)).resolves.toMatchObject({
      name: "respond",
      data: { kind: "confirm", value: true },
    });
    await expect(
      b.awaitSignal("respond", 1_000, "t", { ...approval, scope: "other" }),
    ).resolves.toMatchObject({ data: { kind: "confirm", value: false } });
  });

  it("maps human answers to the signal shapes await_human parses", async () => {
    const answers = [
      { decision: "done" as const },
      { decision: "done" as const, value: 2 },
      { decision: "done" as const, value: "typed" },
    ];
    const b = withOperator(async () => answers.shift()!);
    await expect(
      b.awaitSignal("proceed", 1_000, "t", {
        kind: "human",
        humanKind: "acknowledge",
        prompt: "p",
      }),
    ).resolves.toMatchObject({ name: "proceed", data: null });
    await expect(
      b.awaitSignal("respond", 1_000, "t", {
        kind: "human",
        humanKind: "choose",
        prompt: "p",
        choices: ["a", "b", "c"],
      }),
    ).resolves.toMatchObject({ name: "respond", data: { kind: "choose", value: 2 } });
    await expect(
      b.awaitSignal("respond", 1_000, "t", { kind: "human", humanKind: "input", prompt: "p" }),
    ).resolves.toMatchObject({ data: { kind: "input", value: "typed" } });
  });

  it("passes a grant through on the signal", async () => {
    const b = withOperator(async () => ({
      decision: "approve",
      grant: { scope: "session", ttlSeconds: 60 },
    }));
    const sig = await b.awaitSignal("respond", 1_000, "t", approval);
    expect(sig.grant).toEqual({ scope: "session", ttlSeconds: 60 });
  });

  it("rejects an operator abort", async () => {
    const b = withOperator(async () => ({ decision: "abort" }));
    await expect(b.awaitSignal("respond", 1_000, "t", approval)).rejects.toThrow(
      /operator-aborted/,
    );
  });

  it("refuses a prompt with no operator form instead of leaving it to DevTools", async () => {
    const ask = vi.fn();
    const b = withOperator(ask);
    await expect(b.awaitSignal("respond", 1_000, "t")).rejects.toThrow(/no operator form/);
    expect(ask).not.toHaveBeenCalled();
  });

  it("ignores a DevTools answer while a request is out", async () => {
    let release!: (a: { decision: "approve" | "deny" }) => void;
    const b = withOperator(() => new Promise((r) => (release = r)));
    const pending = b.awaitSignal("respond", 1_000, "abc123", approval);
    let settled = false;
    void pending.then(() => (settled = true));
    // The signal a DevTools console call would produce, with the right ticket.
    (b as unknown as { onSignal(s: unknown): void }).onSignal({
      name: "respond",
      data: { kind: "confirm", value: true },
      ticket: "abc123",
      ts: Date.now(),
    });
    // Negative window: confirm the DevTools signal does not settle the operator request within 20 ms.
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    release({ decision: "deny" });
    await expect(pending).resolves.toMatchObject({ data: { value: false } });
  });

  it("sends the session id and a bounded timeout, never zero", async () => {
    const ask = vi.fn(async (_req: OperatorAsk) => ({ decision: "approve" as const }));
    const b = withOperator(ask);
    await b.awaitSignal("respond", 0, "t", approval);
    expect(ask.mock.calls[0]![0]).toMatchObject({ session: "alpha", timeoutMs: 300_000 });
  });

  it("aborts requests that are out when the bridge detaches", async () => {
    let signal: AbortSignal | undefined;
    let markAsked!: () => void;
    const asked = new Promise<void>((r) => {
      markAsked = r;
    });
    const b = withOperator((_req, s) => {
      signal = s;
      markAsked();
      return new Promise(() => undefined);
    });
    void b.awaitSignal("respond", 1_000, "t", approval).catch(() => undefined);
    await asked;
    await b.detach();
    expect(signal?.aborted).toBe(true);
  });

  it("a successor keeps the operator wiring, and the plain bridge has none", () => {
    const b = withOperator(async () => ({ decision: "approve" }));
    expect(b.successor().usesOperatorChannel()).toBe(true);
    expect(new BrowxBridge().usesOperatorChannel()).toBe(false);
  });
});

describe("BrowxBridge — wirePage CDP send limit", () => {
  function fakeContextWithCdp(
    send: (method: string) => Promise<unknown>,
    detach = vi.fn(async () => undefined),
  ) {
    const cdp = { on: vi.fn(), send, detach };
    const context = {
      addInitScript: async () => undefined,
      pages: () => [page],
      on: vi.fn(),
      off: vi.fn(),
      newCDPSession: async () => cdp,
    } as unknown as BrowserContext;
    const page = {
      evaluate: async () => undefined,
      on: vi.fn(),
      context: () => context,
    } as unknown as Page;
    return { context, detach };
  }

  it("stops wiring and detaches CDP when a wirePage send never answers", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      const { context, detach } = fakeContextWithCdp((method) => {
        sent.push(method);
        if (method === "Runtime.enable") return new Promise(() => undefined);
        return Promise.resolve({});
      });
      const b = new BrowxBridge();
      const attaching = b.attach(context);
      await vi.advanceTimersByTimeAsync(CDP_OPEN_MS);
      await attaching;

      expect(sent).toContain("Runtime.enable");
      expect(sent).not.toContain("Page.enable");
      expect(detach).toHaveBeenCalledOnce();
      expect(b.humanChannelAvailable()).toBe(false);
      await b.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one CDP_OPEN_MS budget across all wirePage CDP sends", async () => {
    vi.useFakeTimers();
    try {
      const { context, detach } = fakeContextWithCdp((method) => {
        if (method === "Runtime.enable") {
          return new Promise((resolve) => setTimeout(() => resolve({}), CDP_OPEN_MS / 2));
        }
        if (method === "Page.getFrameTree") {
          return Promise.resolve({ frameTree: { frame: { id: "f1" } } });
        }
        if (method === "Page.createIsolatedWorld")
          return Promise.resolve({ executionContextId: 1 });
        if (method === "Runtime.evaluate") return new Promise(() => undefined);
        return Promise.resolve({});
      });
      const b = new BrowxBridge();
      let done = false;
      const attaching = b.attach(context).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(CDP_OPEN_MS);
      await attaching;

      expect(done).toBe(true);
      expect(detach).toHaveBeenCalledOnce();
      expect(b.humanChannelAvailable()).toBe(false);
      await b.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("unwatches control when wireBridgePage fails mid-setup", async () => {
    const { context, detach } = fakeContextWithCdp((method) => {
      if (method === "Runtime.enable") return Promise.reject(new Error("boom"));
      return Promise.resolve({});
    });
    const b = new BrowxBridge();
    const watch = vi.spyOn(b.control, "watch").mockImplementation(() => undefined);
    const unwatch = vi.spyOn(b.control, "unwatch").mockImplementation(() => undefined);
    await b.attach(context);
    expect(watch).toHaveBeenCalledOnce();
    expect(unwatch).toHaveBeenCalledOnce();
    expect(detach).toHaveBeenCalledOnce();
    expect(b.humanChannelAvailable()).toBe(false);
    await b.detach();
  });

  it("attach() after detach() is a no-op and double attach() replaces the page listener", async () => {
    const { context } = fakeContextWithCdp((method) => {
      if (method === "Page.getFrameTree") {
        return Promise.resolve({ frameTree: { frame: { id: "f1" } } });
      }
      if (method === "Page.createIsolatedWorld") {
        return Promise.resolve({ executionContextId: 1 });
      }
      return Promise.resolve({});
    });
    const bDetached = new BrowxBridge();
    const addInit = vi.spyOn(context, "addInitScript");
    await bDetached.detach();
    await bDetached.attach(context);
    expect(addInit).not.toHaveBeenCalled();

    const b = new BrowxBridge();
    const onSpy = context.on as unknown as ReturnType<typeof vi.fn>;
    const offSpy = context.off as unknown as ReturnType<typeof vi.fn>;
    await b.attach(context);
    await b.attach(context);
    expect(onSpy).toHaveBeenCalledTimes(2);
    expect(offSpy).toHaveBeenCalledTimes(1);
    await b.detach();
    expect(offSpy).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent wirePage() calls and cleans up close listeners on detach()", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const newCDPSession = vi.fn(async () => {
      await gate;
      return {
        on: vi.fn(),
        send: async (method: string) => {
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          return {};
        },
        detach: async () => undefined,
      };
    });
    const offPage = vi.fn();
    const page = {
      evaluate: async () => undefined,
      on: vi.fn(),
      off: offPage,
      isClosed: () => false,
      context: () => context,
    } as unknown as Page;
    const context = {
      addInitScript: async () => undefined,
      pages: () => [page],
      on: vi.fn(),
      off: vi.fn(),
      newCDPSession,
    } as unknown as BrowserContext;
    const b = new BrowxBridge();
    const wire = (b as unknown as { wirePage(p: Page): Promise<void> }).wirePage.bind(b);
    const first = wire(page);
    const second = wire(page);
    release();
    await Promise.all([first, second]);
    expect(newCDPSession).toHaveBeenCalledOnce();
    expect(page.on).toHaveBeenCalledWith("close", expect.any(Function));
    await b.detach();
    expect(offPage).toHaveBeenCalledWith("close", expect.any(Function));
  });

  it("drops an unmatched abort without resolving an unfiltered waiter", async () => {
    const b = new BrowxBridge();
    (b as unknown as { channels: Map<unknown, unknown> }).channels.set({}, {});
    const waiting = b.awaitSignal(undefined, 5_000, "t1");
    (b as unknown as { onSignal(s: unknown): void }).onSignal({
      name: "abort",
      data: "wrong",
      ticket: "other",
      ts: Date.now(),
    });
    expect(b.pendingWaiters()).toBe(1);
    (b as unknown as { onSignal(s: unknown): void }).onSignal({
      name: "proceed",
      data: null,
      ticket: "t1",
      ts: Date.now(),
    });
    await expect(waiting).resolves.toMatchObject({ name: "proceed", ticket: "t1" });
  });

  it("clamps Infinity and overflowing timeouts instead of expiring in 1ms", async () => {
    vi.useFakeTimers();
    try {
      const b = new BrowxBridge();
      const stubCdp = {
        send: vi.fn(async () => undefined),
        detach: vi.fn(async () => undefined),
      };
      (b as unknown as { channels: Map<unknown, unknown> }).channels.set({}, { cdp: stubCdp });
      let timedOut = false;
      const wInf = b.awaitSignal("proceed", Infinity, "inf");
      void wInf.catch(() => (timedOut = true));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(timedOut).toBe(false);
      await b.detach();

      const ask = vi.fn(async (_req: OperatorAsk) => ({ decision: "approve" as const }));
      const bo = new BrowxBridge({ operator: { ask, close: () => undefined } });
      await bo.awaitSignal("respond", Infinity, "t", {
        kind: "approval",
        scope: "s",
        tool: "click",
        summary: "ok",
      });
      await bo.awaitSignal("respond", 10_000_000_000, "t2", {
        kind: "approval",
        scope: "s",
        tool: "click",
        summary: "ok",
      });
      expect(ask.mock.calls[0]![0].timeoutMs).toBe(300_000);
      expect(ask.mock.calls[1]![0].timeoutMs).toBe(2_147_483_647);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases DetectionDesk handle if channel.ask throws synchronously", async () => {
    const b = new BrowxBridge({
      operator: {
        ask: () => {
          throw new Error("sync boom");
        },
        close: () => undefined,
      },
    });
    await expect(
      b.awaitSignal("proceed", 1_000, "sync1", {
        kind: "human",
        humanKind: "acknowledge",
        prompt: "p",
      }),
    ).rejects.toThrow("sync boom");
    await expect(
      b.completeDetected("sync1", { rule: "auto", url: "https://app.example/home" }),
    ).resolves.toBe("no-wait");
  });

  it("does not swallow concurrent cancel as detected proceed and preserves HUMAN_CANCELLED before detach", async () => {
    let rejectAsk!: (err: Error) => void;
    const ask = vi.fn<OperatorChannel["ask"]>(
      () =>
        new Promise((_resolve, reject) => {
          rejectAsk = reject;
        }),
    );
    const b = new BrowxBridge({ operator: { ask, close: () => undefined } });
    const ac = new AbortController();
    const waiting = b.awaitSignal(
      "proceed",
      60_000,
      "race1",
      { kind: "human", humanKind: "acknowledge", prompt: "sign in" },
      { signal: ac.signal },
    );
    await expect(
      b.completeDetected("race1", { rule: "auto", url: "https://app.example/home" }),
    ).resolves.toBe("completed");
    ac.abort();
    await b.detach();
    rejectAsk(new Error("aborted"));
    await expect(waiting).rejects.toThrow(/human-cancelled/);
  });

  it("parseBridgePayload rejects oversized/non-object payloads and survives throwing getPageUrl", async () => {
    const { parseBridgePayload, MAX_BRIDGE_PAYLOAD_BYTES } = await import("./bridge-helpers.js");
    const ok = parseBridgePayload(
      JSON.stringify({ kind: "signal", name: "proceed", data: null, ticket: "t1" }),
      () => {
        throw new Error("page closed");
      },
      () => false,
    );
    expect(ok).toMatchObject({ name: "proceed", ticket: "t1", url: undefined, via: "devtools" });
    expect(
      parseBridgePayload(
        "null",
        () => "https://x",
        () => false,
      ),
    ).toBeNull();
    expect(
      parseBridgePayload(
        "[]",
        () => "https://x",
        () => false,
      ),
    ).toBeNull();
    expect(
      parseBridgePayload(
        "x".repeat(MAX_BRIDGE_PAYLOAD_BYTES + 1),
        () => "https://x",
        () => false,
      ),
    ).toBeNull();
  });
});
