// What a page can make the replay network tap hold: response bodies in flight,
// endpoint URLs and event names.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CDPSession } from "playwright-core";
import { WS_MAX_EVENT_NAME_CHARS, WS_MAX_URL_CHARS } from "../util/endpoint-urls.js";
import { SecretRegistry } from "../util/secrets.js";
import { AssetStore, sha256 } from "./artifact.js";
import { ReplayLog } from "./log.js";
import { MAX_BODY_BYTES_TO_PARSE, Redactor } from "./redact.js";
import { buildReexecutionPlan } from "./reexecute-plan.js";
import { remaskAssetStore, remaskEventLog, remaskEventLogStream } from "./remask.js";
import { REPLAY_SCHEMA_VERSION, type CaptureTier, type ReplayEvent } from "./schema.js";
import {
  attachReplayNetwork,
  REPLAY_MAX_BODY_FETCHES,
  REPLAY_MAX_WAITING_BODIES,
  WS_MAX_PAYLOAD,
} from "./session-network.js";
import { createClock } from "./sources.js";

interface Logged {
  type: string;
  payload: Record<string, unknown> & { response?: Record<string, unknown> };
}

async function attach(tier: CaptureTier, redact: Redactor = new Redactor()) {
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
  const ctx = { clock: createClock(), redact, tier };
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

describe("replay frame payloads under body path rules", () => {
  const rules = () => new Redactor({ bodyPaths: ["token"] });
  const emit = (bus: EventEmitter, data: string): void => {
    bus.emit("Network.webSocketFrameReceived", {
      requestId: "w",
      response: { opcode: 1, payloadData: data },
    });
    bus.emit("Network.eventSourceMessageReceived", { requestId: "s", data });
  };

  it("applies them to a payload longer than the frame cap, then cuts it", async () => {
    const { bus, events } = await attach("replay", rules());
    emit(bus, JSON.stringify({ token: "hidden-value", pad: "p".repeat(5_000) }));
    expect(events).toHaveLength(2);
    for (const { payload } of events) {
      expect(String(payload.payload)).not.toContain("hidden-value");
      expect(String(payload.payload)).toContain("body-rule");
      expect(String(payload.payload)).toHaveLength(WS_MAX_PAYLOAD);
      expect(payload.truncated).toBe(true);
    }
  });

  it("stores the marker for a payload too large to parse", async () => {
    const { bus, events } = await attach("replay", rules());
    emit(bus, JSON.stringify({ token: "hidden-value", pad: "p".repeat(MAX_BODY_BYTES_TO_PARSE) }));
    for (const { payload } of events) {
      expect(payload.payload).toEqual({ redacted: true, reason: "body-rule" });
    }
  });

  it("cuts a payload that is not JSON as before", async () => {
    const { bus, events } = await attach("replay", rules());
    emit(bus, "n".repeat(5_000));
    for (const { payload } of events) {
      expect(payload.payload).toBe("n".repeat(WS_MAX_PAYLOAD));
      expect(payload.truncated).toBe(true);
    }
  });

  it("masks a registered value that crosses the cut", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "KEY", value: "registered-value-123" });
    const { bus, events } = await attach("replay", new Redactor({ bodyPaths: ["token"], secrets }));
    const head = '{"pad":"';
    const pad = "p".repeat(WS_MAX_PAYLOAD - head.length - 5);
    emit(bus, `${head}${pad}registered-value-123"}`);
    for (const { payload } of events) {
      expect(String(payload.payload)).not.toContain("regis");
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

describe("reexecutable bodyAsset capture and reexecution round-trip", () => {
  it("stores masked response bytes in AssetStore, emits bodyAsset, and resolves via buildReexecutionPlan", async () => {
    const bus = new EventEmitter();
    const bodiesById: Record<string, string> = {
      r1: "console.log('bundle');",
      r2: "console.log('bundle');",
      r3: JSON.stringify({ ok: true, token: "s3cr3t-live" }),
    };
    const cdp = Object.assign(bus, {
      send: (method: string, params?: { requestId?: string }) =>
        method === "Network.getResponseBody"
          ? Promise.resolve({ body: bodiesById[params?.requestId ?? ""] ?? "" })
          : Promise.resolve(undefined),
    }) as unknown as CDPSession;
    const events: ReplayEvent[] = [];
    const rlog = { append: (e: unknown) => events.push(e as ReplayEvent) } as unknown as ReplayLog;
    const secrets = new SecretRegistry();
    secrets.register({ name: "API_TOKEN", value: "s3cr3t-live" });
    const assets = new AssetStore();
    const ctx = {
      clock: createClock(1000),
      redact: new Redactor({ secrets }),
      tier: "reexecutable" as const,
    };
    const tap = (await attachReplayNetwork(cdp, ctx, rlog, "reexecutable", assets))!;

    for (const [id, url] of [
      ["r1", "https://app.test/bundle.js"],
      ["r2", "https://app.test/bundle-copy.js"],
      ["r3", "https://app.test/api/me"],
    ] as const) {
      bus.emit("Network.requestWillBeSent", { requestId: id, request: { method: "GET", url } });
      bus.emit("Network.responseReceived", { requestId: id, response: { url, status: 200 } });
    }
    await Promise.allSettled([...tap.pendingBodyFetches]);
    tap.detach();

    const bundleDigest = sha256(Buffer.from("console.log('bundle');", "utf8"));
    const apiBody = JSON.stringify({ ok: true, token: "<API_TOKEN>" });
    const apiDigest = sha256(Buffer.from(apiBody, "utf8"));
    expect(assets.distinct).toBe(2);
    expect(assets.added).toBe(3);
    expect(assets.get(bundleDigest)?.toString("utf8")).toBe("console.log('bundle');");
    expect(assets.get(apiDigest)?.toString("utf8")).toBe(apiBody);

    const responses = events.filter((e) => e.type === "net/response");
    expect(responses).toHaveLength(3);
    expect((responses[0]?.payload as Record<string, unknown>).bodyAsset).toBe(bundleDigest);
    expect((responses[1]?.payload as Record<string, unknown>).bodyAsset).toBe(bundleDigest);
    expect((responses[2]?.payload as Record<string, unknown>).bodyAsset).toBe(apiDigest);

    const plan = buildReexecutionPlan({
      manifest: {
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "s-asset",
        clockOrigin: 1000,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
        eventsDigest: "0".repeat(64),
      },
      events,
      malformed: [],
      assets: new Map([...assets.entries()].map(([k, v]) => [k, new Uint8Array(v)])),
      screenshots: [],
    });

    expect(plan.readiness.ready).toBe(true);
    expect(plan.networkSummary.assetBodies).toBe(3);
    expect(plan.networkSummary.missingAssets).toBe(0);
    const apiEntry = plan.routeQueues.find((q) => q.url === "https://app.test/api/me")?.entries[0];
    expect(apiEntry?.bodyStatus).toBe("asset");
    expect(apiEntry?.assetDigest).toBe(apiDigest);
    expect(apiEntry?.bodyText).toBe(apiBody);
  });

  it("omits bodyAsset when bodyPaths redacts the whole body and remasks late-registered asset secrets", async () => {
    const bus = new EventEmitter();
    const cdp = Object.assign(bus, {
      send: (method: string) =>
        method === "Network.getResponseBody"
          ? Promise.resolve({ body: "token=late-secret-value" })
          : Promise.resolve(undefined),
    }) as unknown as CDPSession;

    // 1. Whole-body redaction does not store an asset or emit bodyAsset.
    const redactedEvents: ReplayEvent[] = [];
    const redactedAssets = new AssetStore();
    const redactedTap = (await attachReplayNetwork(
      cdp,
      {
        clock: createClock(1000),
        redact: new Redactor({ bodyPaths: ["$"] }),
        tier: "reexecutable",
      },
      { append: (e: unknown) => redactedEvents.push(e as ReplayEvent) } as unknown as ReplayLog,
      "reexecutable",
      redactedAssets,
    ))!;
    bus.emit("Network.responseReceived", {
      requestId: "red-1",
      response: { url: "https://app.test/private", status: 200 },
    });
    await Promise.allSettled([...redactedTap.pendingBodyFetches]);
    redactedTap.detach();
    expect(redactedAssets.distinct).toBe(0);
    expect((redactedEvents[0]?.payload as Record<string, unknown>).bodyAsset).toBeUndefined();

    // 2. Late-registered secret remasks both AssetStore bytes and bodyAsset digest.
    const events: ReplayEvent[] = [];
    const secrets = new SecretRegistry();
    const redact = new Redactor({ secrets });
    const assets = new AssetStore();
    const tap = (await attachReplayNetwork(
      cdp,
      { clock: createClock(1000), redact, tier: "reexecutable" },
      { append: (e: unknown) => events.push(e as ReplayEvent) } as unknown as ReplayLog,
      "reexecutable",
      assets,
    ))!;
    bus.emit("Network.requestWillBeSent", {
      requestId: "late-1",
      request: { method: "GET", url: "https://app.test/late" },
    });
    bus.emit("Network.responseReceived", {
      requestId: "late-1",
      response: { url: "https://app.test/late", status: 200 },
    });
    await Promise.allSettled([...tap.pendingBodyFetches]);
    tap.detach();

    secrets.register({ name: "LATE_TOK", value: "late-secret-value" });
    const { assets: remaskedAssets, digestRemap } = remaskAssetStore(assets, redact);
    const jsonl = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
    const chunks: Buffer[] = [];
    for await (const chunk of remaskEventLogStream([jsonl], redact, digestRemap))
      chunks.push(chunk);
    const remaskedEvents = Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ReplayEvent);

    const expectedBody = "token=<LATE_TOK>";
    const expectedDigest = sha256(Buffer.from(expectedBody, "utf8"));
    expect(remaskedAssets.get(expectedDigest)?.toString("utf8")).toBe(expectedBody);
    expect(JSON.stringify(remaskedEvents)).not.toContain("late-secret-value");

    const plan = buildReexecutionPlan({
      manifest: {
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "s-late",
        clockOrigin: 1000,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
        eventsDigest: "0".repeat(64),
      },
      events: remaskedEvents,
      malformed: [],
      assets: new Map([...remaskedAssets.entries()].map(([k, v]) => [k, new Uint8Array(v)])),
      screenshots: [],
    });
    expect(plan.networkSummary.assetBodies).toBe(1);
    expect(plan.networkSummary.missingAssets).toBe(0);
    expect(plan.routeQueues[0]?.entries[0]?.bodyText).toBe(expectedBody);

    // Synchronous remaskEventLog also remaps bodyAsset digests.
    const syncRemasked = remaskEventLog(Buffer.from(jsonl, "utf8"), redact, digestRemap)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ReplayEvent);
    const syncResp = syncRemasked.find((e) => e.type === "net/response");
    expect((syncResp?.payload as Record<string, unknown>).bodyAsset).toBe(expectedDigest);
  });

  it("commits no orphan assets when rlog.append returns false or sizeCap trips, and skips body fetches after cap trip", async () => {
    // 1. When rlog.append returns false (e.g. backpressure drop), AssetStore stays empty.
    const dropBus = new EventEmitter();
    const dropCdp = Object.assign(dropBus, {
      send: (method: string) =>
        method === "Network.getResponseBody"
          ? Promise.resolve({ body: "dropped-body-bytes" })
          : Promise.resolve(undefined),
    }) as unknown as CDPSession;
    const dropAssets = new AssetStore();
    const dropTap = (await attachReplayNetwork(
      dropCdp,
      { clock: createClock(1000), redact: new Redactor(), tier: "reexecutable" },
      { append: () => false } as unknown as ReplayLog,
      "reexecutable",
      dropAssets,
    ))!;
    dropBus.emit("Network.responseReceived", {
      requestId: "drop-1",
      response: { url: "https://app.test/drop", status: 200 },
    });
    await Promise.allSettled([...dropTap.pendingBodyFetches]);
    dropTap.detach();
    expect(dropAssets.distinct).toBe(0);

    // 2. When sizeCap trips on a real ReplayLog, AssetStore stays empty,
    //    subsequent responses skip Network.getResponseBody, and droppedEvents increments.
    const root = mkdtempSync(join(tmpdir(), "browx-net-cap-"));
    try {
      const rlog = await ReplayLog.open({
        workspaceRoot: root,
        path: "cap.jsonl",
        clockOrigin: 1000,
        maxBytes: 256,
      });
      let bodyFetchCount = 0;
      const capBus = new EventEmitter();
      const capCdp = Object.assign(capBus, {
        send: (method: string) => {
          if (method === "Network.getResponseBody") {
            bodyFetchCount++;
            return Promise.resolve({ body: "x".repeat(512) });
          }
          return Promise.resolve(undefined);
        },
      }) as unknown as CDPSession;
      const capAssets = new AssetStore();
      const capTap = (await attachReplayNetwork(
        capCdp,
        { clock: createClock(1000), redact: new Redactor(), tier: "reexecutable" },
        rlog,
        "reexecutable",
        capAssets,
      ))!;
      // First response fetches body and trips maxBytes on rlog.append -> no asset committed.
      capBus.emit("Network.responseReceived", {
        requestId: "cap-1",
        response: { url: "https://app.test/big-1", status: 200 },
      });
      await Promise.allSettled([...capTap.pendingBodyFetches]);
      expect(rlog.truncated?.reason).toBe("size-cap");
      expect(capAssets.distinct).toBe(0);
      expect(bodyFetchCount).toBe(1);

      // Subsequent responses after cap trip must not fetch bodies or grow AssetStore,
      // while still incrementing droppedEvents via rlog.append.
      capBus.emit("Network.responseReceived", {
        requestId: "cap-2",
        response: { url: "https://app.test/big-2", status: 200 },
      });
      capBus.emit("Network.responseReceived", {
        requestId: "cap-3",
        response: { url: "https://app.test/big-3", status: 200 },
      });
      await Promise.allSettled([...capTap.pendingBodyFetches]);
      capTap.detach();
      const stats = await rlog.close();
      expect(bodyFetchCount).toBe(1);
      expect(capAssets.distinct).toBe(0);
      expect(stats.truncated?.reason).toBe("size-cap");
      expect(stats.truncated?.droppedEvents).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
