import { describe, it, expect } from "vitest";
import { SafariBidiClient, BidiError, type WebSocketLike } from "./bidi-client.js";

// Exercises the BiDi client's request/response correlation, event dispatch, and
// structured error mapping with a driven fake socket — no real WebSocket, no
// safaridriver. The real socket is covered by the Safari-gated keystone.

class FakeWebSocket implements WebSocketLike {
  readonly sent: string[] = [];
  private readonly listeners: Record<
    string,
    ((ev: { data?: string; error?: unknown; message?: string }) => void)[]
  > = {};
  closed = false;
  closeThrows = false;
  sendError: Error | undefined;

  send(data: string): void {
    if (this.sendError) throw this.sendError;
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    if (this.closeThrows) throw new Error("close boom");
  }
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: { data?: string }) => void,
  ): void {
    (this.listeners[type] ??= []).push(listener);
  }

  // test drivers
  emitOpen(): void {
    for (const l of [...(this.listeners["open"] ?? [])]) l({});
  }
  emitError(ev: { message?: string; error?: unknown } = {}): void {
    for (const l of [...(this.listeners["error"] ?? [])]) l(ev);
  }
  emitClose(): void {
    for (const l of [...(this.listeners["close"] ?? [])]) l({});
  }
  emitMessage(obj: unknown): void {
    for (const l of [...(this.listeners["message"] ?? [])]) l({ data: JSON.stringify(obj) });
  }
  lastFrame(): { id?: number; method: string; params: Record<string, unknown> } {
    return JSON.parse(this.sent[this.sent.length - 1]!);
  }
}

function connected(): { client: SafariBidiClient; ws: FakeWebSocket } {
  const ws = new FakeWebSocket();
  const client = new SafariBidiClient({ url: "ws://x", wsFactory: () => ws });
  void client.connect();
  ws.emitOpen();
  return { client, ws };
}

describe("SafariBidiClient — connection + correlation", () => {
  it("correlates a command reply by id", async () => {
    const { client, ws } = connected();
    const p = client.send("script.evaluate", { expression: "1+2" });
    const frame = ws.lastFrame();
    expect(frame.method).toBe("script.evaluate");
    ws.emitMessage({ type: "success", id: frame.id, result: { value: 3 } });
    await expect(p).resolves.toEqual({ value: 3 });
  });

  it("rejects with BidiError on an error reply (e.g. unknown command)", async () => {
    const { client, ws } = connected();
    const p = client.send("network.addIntercept", {});
    const frame = ws.lastFrame();
    ws.emitMessage({
      type: "error",
      id: frame.id,
      error: "unknown command",
      message: "'network' not found",
    });
    await expect(p).rejects.toBeInstanceOf(BidiError);
  });
});

describe("SafariBidiClient — events", () => {
  it("subscribes and dispatches event params to on() handlers", async () => {
    const { client, ws } = connected();
    const seen: Record<string, unknown>[] = [];
    client.on("log.entryAdded", (params) => seen.push(params));

    const sub = client.subscribe(["log.entryAdded"]);
    const subFrame = ws.lastFrame();
    expect(subFrame.method).toBe("session.subscribe");
    ws.emitMessage({ type: "success", id: subFrame.id, result: {} });
    await sub;

    ws.emitMessage({ type: "event", method: "log.entryAdded", params: { text: "hello" } });
    expect(seen).toEqual([{ text: "hello" }]);
  });

  it("removes only the specified handler on off() and ignores repeated calls", () => {
    const { client, ws } = connected();
    const a: unknown[] = [];
    const b: unknown[] = [];
    const onA = (p: Record<string, unknown>) => a.push(p);
    const onB = (p: Record<string, unknown>) => b.push(p);
    client.on("log.entryAdded", onA);
    client.on("log.entryAdded", onB);
    client.off("log.entryAdded", onA);
    client.off("log.entryAdded", onA);
    client.off("nonexistent.event", onA);

    ws.emitMessage({ type: "event", method: "log.entryAdded", params: { text: "only-b" } });
    expect(a).toEqual([]);
    expect(b).toEqual([{ text: "only-b" }]);
  });

  it("snapshots handlers and isolates throws per handler", () => {
    const { client, ws } = connected();
    const seen: string[] = [];
    const onFirst = () => {
      client.off("log.entryAdded", onFirst);
      throw new Error("handler boom");
    };
    client.on("log.entryAdded", onFirst);
    client.on("log.entryAdded", () => seen.push("second"));

    expect(() =>
      ws.emitMessage({ type: "event", method: "log.entryAdded", params: {} }),
    ).not.toThrow();
    expect(seen).toEqual(["second"]);
  });
});

describe("SafariBidiClient — lifecycle", () => {
  it("rejects duplicate and concurrent connect() calls", async () => {
    const ws = new FakeWebSocket();
    const client = new SafariBidiClient({ url: "ws://x", wsFactory: () => ws });
    const first = client.connect();
    await expect(client.connect()).rejects.toThrow(/connect already in progress/);
    ws.emitOpen();
    await first;
    await expect(client.connect()).rejects.toThrow(/already connected/);
  });

  it("rejects connect() on pre-open close and allows retry", async () => {
    const ws1 = new FakeWebSocket();
    const ws2 = new FakeWebSocket();
    const sockets = [ws1, ws2];
    const client = new SafariBidiClient({ url: "ws://x", wsFactory: () => sockets.shift()! });
    const p1 = client.connect();
    ws1.emitClose();
    await expect(p1).rejects.toThrow(/closed before opening/);

    const p2 = client.connect();
    ws2.emitOpen();
    await expect(p2).resolves.toBeUndefined();
  });

  it("rejects connect() on timeout and closes the socket", async () => {
    const ws = new FakeWebSocket();
    const client = new SafariBidiClient({
      url: "ws://x",
      wsFactory: () => ws,
      commandTimeoutMs: 15,
    });
    await expect(client.connect()).rejects.toThrow(/connect timed out after 15ms/);
    expect(ws.closed).toBe(true);
  });

  it("describes ev.error and falls back to 'unknown socket error'", async () => {
    const ws1 = new FakeWebSocket();
    const c1 = new SafariBidiClient({ url: "ws://x", wsFactory: () => ws1 });
    const p1 = c1.connect();
    ws1.emitError({ error: new Error("ECONNREFUSED") });
    await expect(p1).rejects.toThrow("safari-bidi: socket error: ECONNREFUSED");
    expect(ws1.closed).toBe(true);

    const ws2 = new FakeWebSocket();
    const c2 = new SafariBidiClient({ url: "ws://x", wsFactory: () => ws2 });
    const p2 = c2.connect();
    ws2.emitError({});
    await expect(p2).rejects.toThrow("safari-bidi: socket error: unknown socket error");

    const ws3 = new FakeWebSocket();
    const c3 = new SafariBidiClient({ url: "ws://x", wsFactory: () => ws3 });
    const p3 = c3.connect();
    ws3.emitError({ error: "" });
    await expect(p3).rejects.toThrow("safari-bidi: socket error: unknown socket error");

    const ws4 = new FakeWebSocket();
    const c4 = new SafariBidiClient({ url: "ws://x", wsFactory: () => ws4 });
    const p4 = c4.connect();
    ws4.emitError({ error: { code: "ECONNREFUSED" } });
    await expect(p4).rejects.toThrow("safari-bidi: socket error: unknown socket error");
  });

  it("ignores stale socket close events after reconnecting", async () => {
    const ws1 = new FakeWebSocket();
    const ws2 = new FakeWebSocket();
    const sockets = [ws1, ws2];
    const client = new SafariBidiClient({ url: "ws://x", wsFactory: () => sockets.shift()! });

    const p1 = client.connect();
    ws1.emitOpen();
    await p1;
    client.close();

    const p2 = client.connect();
    ws2.emitOpen();
    await p2;

    const inflight = client.send("session.status");
    const frame = ws2.lastFrame();
    ws1.emitClose();
    ws2.emitMessage({ type: "success", id: frame.id, result: { ready: true } });
    await expect(inflight).resolves.toEqual({ ready: true });
  });

  it("clears ws and rejects pending commands on post-open socket close", async () => {
    const { client, ws } = connected();
    const p = client.send("script.getRealms");
    ws.emitClose();
    await expect(p).rejects.toThrow(/socket closed/);
    await expect(client.send("session.status")).rejects.toThrow(/not connected/);
  });

  it("cleans up pending entry and timer if ws.send or JSON.stringify throws", async () => {
    const { client, ws } = connected();
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    await expect(client.send("script.evaluate", circular)).rejects.toThrow(TypeError);

    ws.sendError = new Error("socket send failed");
    await expect(client.send("script.getRealms")).rejects.toThrow("socket send failed");
    ws.sendError = undefined;
    const ok = client.send("session.status");
    const frame = ws.lastFrame();
    ws.emitMessage({ type: "success", id: frame.id, result: { ready: true } });
    await expect(ok).resolves.toEqual({ ready: true });
  });

  it("rejects in-flight commands, clears handlers, and guards ws.close() on close()", async () => {
    const { client, ws } = connected();
    ws.closeThrows = true;
    const seen: unknown[] = [];
    client.on("log.entryAdded", (p) => seen.push(p));
    const p = client.send("script.getRealms");
    expect(() => client.close()).not.toThrow();
    expect(ws.closed).toBe(true);
    await expect(p).rejects.toThrow(/client closed/);
    ws.emitMessage({ type: "event", method: "log.entryAdded", params: { text: "after-close" } });
    expect(seen).toEqual([]);
  });

  it("rejects send() before connect", async () => {
    const client = new SafariBidiClient({ url: "ws://x", wsFactory: () => new FakeWebSocket() });
    await expect(client.send("session.status")).rejects.toThrow(/not connected/);
  });
});
