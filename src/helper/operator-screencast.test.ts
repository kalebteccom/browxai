import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { CDP_CALL_TIMEOUT_MS, cdpViewSource } from "./operator-screencast.js";
import type { ViewFrame } from "./operator-view-hub.js";

class FakeCdp extends EventEmitter {
  calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  handlers = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();

  send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    const handler = this.handlers.get(method);
    return handler ? handler(params) : Promise.resolve({});
  }

  asSession(): CDPSession {
    return this as unknown as CDPSession;
  }
}

describe("cdpViewSource", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("times out a hanging Page.startScreencast, detaches listeners, and rejects", async () => {
    const cdp = new FakeCdp();
    cdp.handlers.set("Page.startScreencast", () => new Promise(() => undefined));
    const source = cdpViewSource(() => cdp.asSession());
    const onFrame = vi.fn();
    const onClosed = vi.fn();

    const startPromise = source.start({ quality: 60, maxWidth: 960 }, onFrame, onClosed);
    const assertion = expect(startPromise).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(CDP_CALL_TIMEOUT_MS);
    await assertion;

    expect(cdp.listenerCount("Page.screencastFrame")).toBe(0);
    expect(cdp.listenerCount("close")).toBe(0);
    cdp.emit("Page.screencastFrame", { data: "AAAA", sessionId: 1 });
    cdp.emit("close");
    expect(onFrame).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("times out a hanging Page.stopScreencast and still resolves cleanly", async () => {
    const cdp = new FakeCdp();
    cdp.handlers.set("Page.stopScreencast", () => new Promise(() => undefined));
    const source = cdpViewSource(() => cdp.asSession());
    const handle = await source.start(
      { quality: 60, maxWidth: 960 },
      () => undefined,
      () => undefined,
    );

    let done = false;
    const stopPromise = handle.stop().then(() => {
      done = true;
    });
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(CDP_CALL_TIMEOUT_MS);
    await stopPromise;
    expect(done).toBe(true);
    expect(cdp.listenerCount("Page.screencastFrame")).toBe(0);
    expect(cdp.listenerCount("close")).toBe(0);
  });

  it("ignores malformed Page.screencastFrame payloads", async () => {
    const cdp = new FakeCdp();
    const frames: ViewFrame[] = [];
    const source = cdpViewSource(() => cdp.asSession());
    const handle = await source.start(
      { quality: 60, maxWidth: 960 },
      (f) => frames.push(f),
      () => undefined,
    );

    cdp.emit("Page.screencastFrame", null);
    cdp.emit("Page.screencastFrame", { data: "", sessionId: 1 });
    cdp.emit("Page.screencastFrame", { data: 123, sessionId: 1 });
    cdp.emit("Page.screencastFrame", { data: "AAAA", sessionId: 1.5 });
    cdp.emit("Page.screencastFrame", { data: "AAAA", sessionId: "1" });
    cdp.emit("Page.screencastFrame", { data: "AAAA", sessionId: 7 });

    expect(frames).toHaveLength(1);
    expect(frames[0]!.data).toBe("AAAA");
    await handle.stop();
  });

  it("makes frame.ack idempotent and blocks acks after stop", async () => {
    const cdp = new FakeCdp();
    const frames: ViewFrame[] = [];
    const source = cdpViewSource(() => cdp.asSession());
    const handle = await source.start(
      { quality: 60, maxWidth: 960 },
      (f) => frames.push(f),
      () => undefined,
    );

    cdp.emit("Page.screencastFrame", { data: "AAAA", sessionId: 11 });
    cdp.emit("Page.screencastFrame", { data: "BBBB", sessionId: 12 });
    frames[0]!.ack();
    frames[0]!.ack();

    const ackCalls = () => cdp.calls.filter((c) => c.method === "Page.screencastFrameAck");
    expect(ackCalls()).toEqual([{ method: "Page.screencastFrameAck", params: { sessionId: 11 } }]);

    await handle.stop();
    frames[1]!.ack();
    expect(ackCalls()).toHaveLength(1);

    // Calling stop again is a no-op.
    await handle.stop();
    expect(cdp.calls.filter((c) => c.method === "Page.stopScreencast")).toHaveLength(1);
  });

  it("detaches listeners and fires onClosed once when the CDP session closes", async () => {
    const cdp = new FakeCdp();
    const frames: ViewFrame[] = [];
    const onClosed = vi.fn();
    const source = cdpViewSource(() => cdp.asSession());
    const handle = await source.start(
      { quality: 60, maxWidth: 960 },
      (f) => frames.push(f),
      onClosed,
    );

    cdp.emit("Page.screencastFrame", { data: "AAAA", sessionId: 3 });
    cdp.emit("close");
    cdp.emit("close");
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(cdp.listenerCount("Page.screencastFrame")).toBe(0);
    expect(cdp.listenerCount("close")).toBe(0);

    // No ack or stopScreencast sent after close.
    frames[0]!.ack();
    await handle.stop();
    expect(cdp.calls.filter((c) => c.method === "Page.screencastFrameAck")).toHaveLength(0);
    expect(cdp.calls.filter((c) => c.method === "Page.stopScreencast")).toHaveLength(0);
  });
});
