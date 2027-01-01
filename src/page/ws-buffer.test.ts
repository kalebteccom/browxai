import { describe, it, expect, vi } from "vitest";
import { WsBuffer, fetchResponseBody } from "./network.js";
import { EventEmitter } from "node:events";
import type { Page } from "playwright-core";
import { PlaywrightWsBuffer } from "./network-playwright.js";
import { SecretRegistry } from "../util/secrets.js";
import {
  WS_MAX_EVENT_NAME_CHARS,
  WS_MAX_TRACKED_URLS,
  WS_MAX_URL_CHARS,
} from "../util/endpoint-urls.js";

describe("fetchResponseBody", () => {
  it.each([
    {
      name: "returns the body for a retained response",
      send: async () => ({ body: '{"id":1}', base64Encoded: false }),
      max: undefined,
      exact: true,
      expected: { ok: true, body: '{"id":1}', base64Encoded: false },
    },
    {
      name: "truncates oversized bodies and flags it",
      send: async () => ({ body: "x".repeat(10), base64Encoded: false }),
      max: 4,
      expected: { body: "xxxx", truncated: true },
    },
    {
      name: "returns ok:false with a helpful message when the body was discarded",
      send: async (): Promise<never> => {
        throw new Error("No resource with given identifier found");
      },
      max: undefined,
      expected: { ok: false, error: expect.stringMatching(/short-lived/) },
    },
  ])("$name", async ({ send, max, exact, expected }) => {
    const cdp = { send: vi.fn(send) } as never;
    const r = await fetchResponseBody(cdp, "req-1", max);
    if (exact) expect(r).toEqual(expected);
    else expect(r).toMatchObject(expected);
  });
});

// Minimal CDP stub: records `on` handlers by event name and lets the test
// fire them. `send` resolves (Network.enable is idempotent).
function fakeCdp() {
  const handlers = new Map<string, (e: unknown) => void>();
  return {
    cdp: {
      send: vi.fn(async () => undefined),
      on: (evt: string, fn: (e: unknown) => void) => handlers.set(evt, fn),
      off: () => undefined,
    } as never,
    fire: (evt: string, e: unknown) => handlers.get(evt)?.(e),
  };
}

describe("WsBuffer — frame capture", () => {
  it("maps webSocketCreated url onto subsequent frames, both directions", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "r1", url: "wss://rt.example/socket" });
    fire("Network.webSocketFrameReceived", {
      requestId: "r1",
      response: { opcode: 1, payloadData: '{"type":"broadcast"}' },
    });
    fire("Network.webSocketFrameSent", {
      requestId: "r1",
      response: { opcode: 1, payloadData: "subscribe" },
    });
    const { total, frames } = ws.recent();
    expect(total).toBe(2);
    expect(frames[0]).toMatchObject({
      url: "wss://rt.example/socket",
      dir: "recv",
      kind: "ws",
      opcode: 1,
      payload: '{"type":"broadcast"}',
    });
    expect(frames[1]).toMatchObject({ dir: "sent", kind: "ws", payload: "subscribe" });
  });

  it("captures SSE messages via eventSourceMessageReceived", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    fire("Network.requestWillBeSent", {
      requestId: "sse1",
      request: { url: "https://api.example/stream" },
      type: "EventSource",
    });
    fire("Network.eventSourceMessageReceived", {
      requestId: "sse1",
      eventName: "ping",
      data: "{}",
    });
    const { frames } = ws.recent();
    expect(frames[0]).toMatchObject({
      url: "https://api.example/stream",
      dir: "recv",
      kind: "sse",
      event: "ping",
      payload: "{}",
    });
  });

  it("truncates payloads to maxPayload and flags truncated", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp, 500, 8);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "r", url: "wss://x" });
    fire("Network.webSocketFrameReceived", {
      requestId: "r",
      response: { opcode: 1, payloadData: "0123456789abcdef" },
    });
    const f = ws.recent().frames[0]!;
    expect(f.payload).toBe("01234567");
    expect(f.truncated).toBe(true);
  });

  it("recent() filters by urlPattern substring", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "a", url: "wss://chat.example/ws" });
    fire("Network.webSocketCreated", { requestId: "b", url: "wss://metrics.example/ws" });
    fire("Network.webSocketFrameReceived", {
      requestId: "a",
      response: { opcode: 1, payloadData: "chat-msg" },
    });
    fire("Network.webSocketFrameReceived", {
      requestId: "b",
      response: { opcode: 1, payloadData: "metric" },
    });
    expect(ws.recent(50, "chat.example").frames.map((f) => f.payload)).toEqual(["chat-msg"]);
  });

  it("ring evicts oldest beyond cap", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp, 3);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "r", url: "wss://x" });
    for (let i = 0; i < 5; i++) {
      fire("Network.webSocketFrameReceived", {
        requestId: "r",
        response: { opcode: 1, payloadData: `f${i}` },
      });
    }
    const { total, frames } = ws.recent();
    expect(total).toBe(3);
    expect(frames.map((f) => f.payload)).toEqual(["f2", "f3", "f4"]);
  });

  it("since(ts) returns only frames at/after the timestamp (per-action slice)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const { cdp, fire } = fakeCdp();
      const ws = new WsBuffer(cdp);
      await ws.attach();
      fire("Network.webSocketCreated", { requestId: "r", url: "wss://x" });
      fire("Network.webSocketFrameReceived", {
        requestId: "r",
        response: { opcode: 1, payloadData: "before" },
      });
      vi.setSystemTime(10_005);
      const mark = Date.now();
      vi.setSystemTime(10_010);
      fire("Network.webSocketFrameReceived", {
        requestId: "r",
        response: { opcode: 1, payloadData: "after" },
      });
      const sliced = ws.since(mark);
      expect(sliced.map((f) => f.payload)).toEqual(["after"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("frames whose create event was missed get an empty url, still captured", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    fire("Network.webSocketFrameReceived", {
      requestId: "unknown",
      response: { opcode: 2, payloadData: "binary-ish" },
    });
    expect(ws.recent().frames[0]).toMatchObject({ url: "", opcode: 2, payload: "binary-ish" });
  });
});

describe("ws_read urlPattern", () => {
  const url = "wss://rt.example/socket?token=hunter2hunter2";

  it("matches the url as returned, not the redacted query (CDP)", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "r1", url });
    fire("Network.webSocketFrameReceived", {
      requestId: "r1",
      response: { opcode: 1, payloadData: "x" },
    });
    expect(ws.recent(50, "rt.example/socket").total).toBe(1);
    expect(ws.recent(50, "token=hunter2").total).toBe(0);
  });

  it("matches the url as returned, not the redacted query (Playwright)", async () => {
    const page = new EventEmitter();
    const ws = new PlaywrightWsBuffer(page as unknown as Page);
    await ws.attach();
    const socket = Object.assign(new EventEmitter(), { url: () => url });
    page.emit("websocket", socket);
    socket.emit("framereceived", { payload: "x" });
    expect(ws.recent(50, "rt.example/socket").total).toBe(1);
    expect(ws.recent(50, "token=hunter2").total).toBe(0);
  });
});

describe("WsBuffer — endpoint url map is bounded", () => {
  const frame = (requestId: string) => ({
    requestId,
    response: { opcode: 1, payloadData: "x" },
  });

  it("forgets a socket's url once it closes, and an event stream's once it ends", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "w1", url: "wss://a.example/s" });
    fire("Network.webSocketClosed", { requestId: "w1" });
    fire("Network.webSocketFrameReceived", frame("w1"));
    fire("Network.requestWillBeSent", {
      requestId: "e1",
      request: { url: "https://a.example/sse" },
      type: "EventSource",
    });
    fire("Network.loadingFinished", { requestId: "e1" });
    fire("Network.eventSourceMessageReceived", { requestId: "e1", data: "y" });
    expect(ws.recent().frames.map((f) => f.url)).toEqual(["", ""]);
  });

  it("drops the oldest endpoint past WS_MAX_TRACKED_URLS", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    // Letters only: the egress sanitiser rewrites numeric path segments and queries.
    const ep = (i: number) => `wss://a.example/s${"abcdefghij"[i % 10]}${Math.floor(i / 10)}x`;
    for (let i = 0; i <= WS_MAX_TRACKED_URLS; i++) {
      fire("Network.webSocketCreated", { requestId: `w${i}`, url: ep(i) });
    }
    fire("Network.webSocketFrameReceived", frame("w0"));
    fire("Network.webSocketFrameReceived", frame(`w${WS_MAX_TRACKED_URLS}`));
    expect(ws.recent().frames.map((f) => f.url)).toEqual(["", ep(WS_MAX_TRACKED_URLS)]);
  });

  it("keeps at most WS_MAX_URL_CHARS of an endpoint url", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    await ws.attach();
    const url = "wss://a.example/" + "p".repeat(WS_MAX_URL_CHARS * 4);
    fire("Network.webSocketCreated", { requestId: "w1", url });
    fire("Network.webSocketFrameReceived", frame("w1"));
    // The egress sanitiser rewrites the url a little; the cut is what matters.
    const kept = ws.recent().frames[0]!.url;
    expect(kept.length).toBeLessThan(WS_MAX_URL_CHARS + 64);
    expect(kept).toContain("ppp");
  });
});

describe("page-picked strings beside the payload", () => {
  it("cuts a server-sent event's name, masked first", async () => {
    const { cdp, fire } = fakeCdp();
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok_0123456789abcdef" });
    const ws = new WsBuffer(cdp);
    ws.setSecrets(secrets);
    await ws.attach();
    fire("Network.eventSourceMessageReceived", {
      requestId: "s",
      eventName:
        "e".repeat(WS_MAX_EVENT_NAME_CHARS - 5) + "tok_0123456789abcdef" + "e".repeat(9_000),
      data: "{}",
    });
    fire("Network.eventSourceMessageReceived", {
      requestId: "s",
      eventName: "for tok_0123456789abcdef",
      data: "{}",
    });
    const [long, short] = ws.recent().frames;
    expect(long!.event).toHaveLength(WS_MAX_EVENT_NAME_CHARS + 1);
    expect(long!.event).not.toContain("tok_");
    expect(short!.event).toBe("for <TOKEN>");
  });

  it("cuts the socket URL off Chromium", async () => {
    const page = new EventEmitter();
    const ws = new PlaywrightWsBuffer(page as unknown as Page);
    await ws.attach();
    const socket = Object.assign(new EventEmitter(), {
      url: () => `wss://x.example/${"p".repeat(1_000_000)}`,
    });
    page.emit("websocket", socket);
    socket.emit("framereceived", { payload: "hi" });
    const [frame] = ws.recent().frames;
    // The mark is percent-encoded when the URL is sanitised on the way out.
    expect(frame!.url.length).toBeLessThan(WS_MAX_URL_CHARS + 64);
    expect(frame!.url.startsWith("wss://x.example/")).toBe(true);
  });
});
