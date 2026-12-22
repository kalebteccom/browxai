// What a page can make the replay network tap hold: response bodies in flight,
// endpoint URLs and event names.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { CDPSession } from "playwright-core";
import { WS_MAX_EVENT_NAME_CHARS, WS_MAX_URL_CHARS } from "../util/endpoint-urls.js";
import type { ReplayLog } from "./log.js";
import { Redactor } from "./redact.js";
import type { CaptureTier } from "./schema.js";
import {
  attachReplayNetwork,
  REPLAY_MAX_BODY_FETCHES,
  REPLAY_MAX_WAITING_BODIES,
} from "./session-network.js";
import { createClock } from "./sources.js";

interface Logged {
  type: string;
  payload: Record<string, unknown> & { response?: Record<string, unknown> };
}

async function attach(tier: CaptureTier) {
  const bus = new EventEmitter();
  /** One resolver per body read that has started. */
  const reads: Array<(failure?: Error) => void> = [];
  const cdp = Object.assign(bus, {
    send: (method: string) =>
      method === "Network.getResponseBody"
        ? new Promise((resolve, reject) =>
            reads.push((failure) => (failure ? reject(failure) : resolve({ body: "hello" }))),
          )
        : Promise.resolve(undefined),
  }) as unknown as CDPSession;
  const events: Logged[] = [];
  const rlog = { append: (e: unknown) => events.push(e as Logged) } as unknown as ReplayLog;
  const ctx = { clock: createClock(), redact: new Redactor(), tier };
  const tap = (await attachReplayNetwork(cdp, ctx, rlog, tier))!;
  return { bus, reads, events, tap };
}

const respond = (bus: EventEmitter, n: number): void => {
  for (let i = 0; i < n; i++) {
    bus.emit("Network.responseReceived", {
      requestId: `r${i}`,
      response: { url: `https://a.example/${i}`, status: 200 },
    });
  }
};

const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("replay response bodies", () => {
  it("reads a few at a time and records the rest without a body", async () => {
    const { bus, reads, events, tap } = await attach("reexecutable");
    const total = REPLAY_MAX_BODY_FETCHES + REPLAY_MAX_WAITING_BODIES + 10;
    respond(bus, total);
    await settle();
    expect(reads).toHaveLength(REPLAY_MAX_BODY_FETCHES);
    // The ten past the limit are recorded at once.
    expect(events).toHaveLength(10);

    reads[0]!();
    await settle();
    expect(reads).toHaveLength(REPLAY_MAX_BODY_FETCHES + 1);

    // Detaching gives up the ones that wait, so only started reads are left.
    tap.detach();
    for (const answer of reads) answer();
    await Promise.allSettled([...tap.pendingBodyFetches]);
    expect(reads).toHaveLength(REPLAY_MAX_BODY_FETCHES + 1);
    expect(events).toHaveLength(total);
    expect(tap.omittedBodies()).toBe(total - reads.length);
  });
});

describe("bodies left out of a replay", () => {
  it("counts one that took too long, and not one the browser no longer had", async () => {
    vi.useFakeTimers();
    try {
      const { bus, reads, tap } = await attach("reexecutable");
      respond(bus, 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toHaveLength(2);
      reads[0]!(new Error("No resource with given identifier found"));
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.allSettled([...tap.pendingBodyFetches]);
      expect(tap.omittedBodies()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("replay WebSocket and SSE strings", () => {
  it("cuts the endpoint URL and the event name", async () => {
    const { bus, events } = await attach("replay");
    bus.emit("Network.webSocketCreated", {
      requestId: "w",
      url: `wss://a.example/${"p".repeat(1_000_000)}`,
    });
    bus.emit("Network.eventSourceMessageReceived", {
      requestId: "w",
      eventName: "e".repeat(1_000_000),
      data: "{}",
    });
    const [open, frame] = events;
    expect(String(open!.payload.url).length).toBeLessThan(WS_MAX_URL_CHARS + 64);
    expect(String(frame!.payload.url).length).toBeLessThan(WS_MAX_URL_CHARS + 64);
    expect(String(frame!.payload.event)).toHaveLength(WS_MAX_EVENT_NAME_CHARS + 1);
  });

  it("forgets an event stream's URL when its request ends", async () => {
    const { bus, events } = await attach("replay");
    const message = { requestId: "s", data: "{}" };
    bus.emit("Network.requestWillBeSent", {
      requestId: "s",
      type: "EventSource",
      request: { url: "https://a.example/stream", method: "GET" },
    });
    bus.emit("Network.eventSourceMessageReceived", message);
    bus.emit("Network.loadingFinished", { requestId: "s" });
    bus.emit("Network.eventSourceMessageReceived", message);
    const urls = events.filter((e) => e.type === "ws/frame").map((e) => e.payload.url);
    expect(urls).toEqual(["https://a.example/stream", ""]);
  });
});
