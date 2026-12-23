// The caps of one action window's network capture, on the CDP tap and on its
// Playwright twin.

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext, CDPSession } from "playwright-core";
import { buildNetworkBlock } from "./actionresult-blocks.js";
import { NetworkTap } from "./network-cdp.js";
import { PlaywrightNetworkTap } from "./network-playwright.js";
import { MAX_BODY_BYTES_TO_PARSE, NETWORK_MAX_URL_CHARS } from "./network-types.js";
import {
  PROBE_WAIT_MS,
  WINDOW_MAX_MUTATIONS,
  WINDOW_MAX_REQUESTS,
  WindowLog,
} from "./network-window.js";

function cdpTap(send: (method: string) => Promise<unknown> = async () => undefined) {
  const bus = new EventEmitter();
  const sent = vi.fn(send);
  const cdp = Object.assign(bus, { send: sent }) as unknown as CDPSession;
  const request = (requestId: string, method = "GET", url = `https://a.example/${requestId}`) =>
    bus.emit("Network.requestWillBeSent", { requestId, request: { method, url }, type: "Fetch" });
  const answer = (requestId: string, status = 200) =>
    bus.emit("Network.responseReceived", { requestId, response: { status } });
  const finish = (requestId: string, dataLength = 10) => {
    bus.emit("Network.dataReceived", { requestId, dataLength });
    bus.emit("Network.loadingFinished", { requestId });
  };
  const bodyReads = () => sent.mock.calls.filter(([m]) => m === "Network.getResponseBody").length;
  return { tap: new NetworkTap(cdp), bus, request, answer, finish, bodyReads };
}

describe("NetworkTap caps", () => {
  it("keeps the first requests of a flood and counts the rest", async () => {
    const t = cdpTap();
    await t.tap.open();
    for (let i = 0; i < WINDOW_MAX_REQUESTS + 7; i++) {
      t.request(`r${i}`);
      t.answer(`r${i}`);
    }
    const r = await t.tap.close();
    expect(r.requests).toHaveLength(WINDOW_MAX_REQUESTS);
    expect(r.summary).toEqual({
      total: WINDOW_MAX_REQUESTS + 7,
      byType: { Fetch: WINDOW_MAX_REQUESTS + 7 },
      failed: 0,
    });
    expect(r.dropped).toEqual({ requests: 7, mutations: 0 });
  });

  it("drops the oldest request that never answered once too many wait", async () => {
    const t = cdpTap();
    await t.tap.open();
    for (let i = 0; i <= WINDOW_MAX_REQUESTS; i++) t.request(`r${i}`);
    t.answer("r0");
    t.answer("r1");
    const r = await t.tap.close();
    expect(r.requests.map((e) => e.url)).toEqual(["https://a.example/r1"]);
    expect(r.dropped?.requests).toBe(1);
  });

  it("cuts a long URL and a long method", async () => {
    const t = cdpTap();
    await t.tap.open();
    const url = `https://a.example/${"p".repeat(1_000_000)}`;
    t.request("r1", "M".repeat(5_000), url);
    t.answer("r1");
    const [entry] = (await t.tap.close()).requests;
    expect(entry!.url.length).toBeLessThan(NETWORK_MAX_URL_CHARS + 64);
    expect(entry!.urlChars).toBe(url.length);
    expect(entry!.method.length).toBeLessThan(40);
  });

  it("reads at most a fixed number of response bodies", async () => {
    const t = cdpTap(async () => ({ body: '{"id":1}', base64Encoded: false }));
    await t.tap.open();
    for (let i = 0; i < WINDOW_MAX_MUTATIONS + 5; i++) {
      t.request(`r${i}`, "POST");
      t.answer(`r${i}`);
      t.finish(`r${i}`);
    }
    const r = await t.tap.close();
    expect(t.bodyReads()).toBe(WINDOW_MAX_MUTATIONS);
    expect(r.mutations).toHaveLength(WINDOW_MAX_MUTATIONS);
    expect(r.mutations[0]!.responseShape).toEqual(["id"]);
    expect(r.dropped).toEqual({ requests: 0, mutations: 5 });
  });

  it("never fetches a body that is too large or still arriving", async () => {
    const t = cdpTap(async () => ({ body: '{"id":1}', base64Encoded: false }));
    await t.tap.open();
    t.request("big", "POST");
    t.answer("big", 201);
    t.finish("big", MAX_BODY_BYTES_TO_PARSE + 1);
    t.request("slow", "POST");
    t.answer("slow", 202);
    const r = await t.tap.close();
    expect(t.bodyReads()).toBe(0);
    expect(r.mutations.map((m) => m.status)).toEqual([201, 202]);
    expect(r.mutations.every((m) => m.responseShape === undefined)).toBe(true);
  });

  it("adds no listeners when it opens after it was closed", async () => {
    let enable = (): void => undefined;
    const t = cdpTap(() => new Promise<void>((resolve) => (enable = resolve)));
    const opening = t.tap.open();
    await t.tap.close();
    enable();
    await opening;
    expect(t.bus.eventNames()).toEqual([]);
  });
});

describe("a response body that never ends", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("does not hold close() open off Chromium", async () => {
    const bus = new EventEmitter();
    const tap = new PlaywrightNetworkTap(bus as unknown as BrowserContext);
    await tap.open();
    const req = {
      method: () => "POST",
      url: () => "https://a.example/save",
      resourceType: () => "fetch",
    };
    bus.emit("request", req);
    bus.emit("response", {
      request: () => req,
      status: () => 200,
      headers: () => ({ "content-length": "12" }),
      body: () => new Promise(() => undefined),
    });
    const closing = tap.close();
    await vi.advanceTimersByTimeAsync(PROBE_WAIT_MS);
    const r = await closing;
    expect(r.mutations).toEqual([
      {
        method: "POST",
        urlPattern: "https://a.example/save",
        status: 200,
        ok: true,
        durationMs: 0,
      },
    ]);
  });
});

describe("requests outside the origin allowlist", () => {
  const off = (url: string): boolean => !url.startsWith("https://ok.example/");

  it("counts one sent after a flood has filled the list", async () => {
    const log = new WindowLog<number>(null, off);
    const visit = (id: number, url: string, type = "Fetch"): void => {
      log.request(id, { method: "GET", url, type });
      log.responded(id, 200);
    };
    for (let i = 0; i < WINDOW_MAX_REQUESTS; i++) visit(i, "https://ok.example/");
    visit(9_001, "https://evil.example/leak");
    // Never answered within reach: it is pushed out by requests that wait.
    log.request(9_002, { method: "GET", url: "https://evil.example/held", type: "Fetch" });
    for (let i = 0; i < WINDOW_MAX_REQUESTS; i++) {
      log.request(10_000 + i, { method: "GET", url: "https://ok.example/", type: "Fetch" });
    }
    const net = await log.close();
    expect(net.offAllowlist).toBe(2);
    expect(buildNetworkBlock(net, [], 10, []).egressOffAllowlist).toBe(2);
  });

  it("does not count what the list leaves out as noise", async () => {
    const log = new WindowLog<number>(null, off);
    log.request(1, { method: "GET", url: "https://cdn.example/a.png", type: "Image" });
    log.responded(1, 200);
    expect((await log.close()).offAllowlist).toBe(0);
  });
});

describe("buildNetworkBlock", () => {
  it("says what the window dropped", async () => {
    const log = new WindowLog<number>(null);
    for (let i = 0; i < WINDOW_MAX_REQUESTS + 1; i++) {
      log.request(i, { method: "GET", url: "https://a.example/", type: "Fetch" });
      log.responded(i, 200);
    }
    const warnings: string[] = [];
    const block = buildNetworkBlock(await log.close(), [], 10, warnings);
    expect(block.summary.total).toBe(WINDOW_MAX_REQUESTS + 1);
    expect(warnings.join("\n")).toMatch(/1 more are not listed/);
  });
});
