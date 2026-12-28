import { describe, expect, it } from "vitest";
import type { ReplayArtifact } from "./artifact.js";
import { redactedMarker } from "./redact.js";
import {
  buildReexecutionPlan,
  compareReexecution,
  reexecuteArchive,
  type NetworkOutcomeRecord,
  type ReexecutionCollectedSignals,
  type ReexecutionDriver,
  type ReexecutionRouteQueue,
  type ReexecutionSessionConfig,
  type ReexecutionStep,
  type ReexecutionToolCallResult,
} from "./reexecute.js";
import {
  REPLAY_SCHEMA_VERSION,
  type CaptureTier,
  type ReplayEvent,
  type ReplayManifest,
} from "./schema.js";

const ORIGIN = 1_700_000_000_000;

function makeArtifact(
  opts: {
    tier?: CaptureTier;
    events?: ReplayEvent[];
    assets?: Map<string, Uint8Array>;
    truncated?: ReplayManifest["truncated"];
    malformed?: string[];
    viewport?: { width: number; height: number };
    userAgent?: string;
  } = {},
): ReplayArtifact {
  const events = opts.events ?? [];
  return {
    manifest: {
      schemaVersion: REPLAY_SCHEMA_VERSION,
      sessionId: "sess-reexec-1",
      clockOrigin: ORIGIN,
      tier: opts.tier ?? "reexecutable",
      browxaiVersion: "0.35.0",
      engine: "chromium",
      viewport: opts.viewport ?? { width: 1280, height: 720 },
      userAgent: opts.userAgent ?? "BrowxTest/1.0",
      ...(opts.truncated ? { truncated: opts.truncated } : {}),
      counts: {},
      eventsDigest: "0".repeat(64),
    },
    events,
    malformed: opts.malformed ?? [],
    assets: opts.assets ?? new Map<string, Uint8Array>(),
    screenshots: [],
  };
}

function happyEvents(assetDigest: string): ReplayEvent[] {
  return [
    {
      t: 10,
      type: "net/request",
      v: 1,
      payload: { requestId: "r1", request: { method: "GET", url: "https://app.test/index.html" } },
    },
    {
      t: 20,
      type: "net/response",
      v: 1,
      payload: {
        requestId: "r1",
        response: {
          url: "https://app.test/index.html",
          status: 200,
          mimeType: "text/html",
          headers: { "content-type": "text/html" },
        },
        body: "<h1>Hello</h1>",
      },
    },
    {
      t: 30,
      type: "net/request",
      v: 1,
      payload: { requestId: "r2", request: { method: "GET", url: "https://app.test/app.js" } },
    },
    {
      t: 40,
      type: "net/response",
      v: 1,
      payload: {
        requestId: "r2",
        response: {
          url: "https://app.test/app.js",
          status: 200,
          mimeType: "application/javascript",
        },
        bodyAsset: assetDigest,
      },
    },
    {
      t: 50,
      type: "action/call",
      v: 1,
      payload: { tool: "navigate", args: { url: "https://app.test/index.html" } },
    },
    { t: 80, type: "action/result", v: 1, payload: { tool: "navigate", ok: true } },
    { t: 90, type: "action/call", v: 1, payload: { tool: "click", args: { ref: "e1" } } },
    { t: 110, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    {
      t: 120,
      type: "action/call",
      v: 1,
      payload: { tool: "verify_text", args: { expected: "Hello" } },
    },
    {
      t: 130,
      type: "assert/result",
      v: 1,
      payload: { tool: "verify_text", ok: true, expected: "Hello", actual: "Hello" },
    },
    { t: 140, type: "console/message", v: 1, payload: { type: "log", text: "booted" } },
  ];
}

function makeMockDriver(
  overrides: {
    onConfigure?: (cfg: ReexecutionSessionConfig) => void;
    onRoutes?: (queues: readonly ReexecutionRouteQueue[]) => void;
    onTool?: (
      step: ReexecutionStep,
      runIndex: number,
    ) => Promise<ReexecutionToolCallResult> | ReexecutionToolCallResult;
    onSignals?: (
      runIndex: number,
    ) => Promise<ReexecutionCollectedSignals> | ReexecutionCollectedSignals;
    onReset?: (runIndex: number) => void;
  } = {},
): { driver: ReexecutionDriver; calls: string[] } {
  const calls: string[] = [];
  let currentRun = 0;
  const driver: ReexecutionDriver = {
    async configureSession(cfg) {
      currentRun = cfg.runIndex;
      calls.push(`configure:${cfg.runIndex}`);
      overrides.onConfigure?.(cfg);
    },
    async installRoutes(queues) {
      calls.push(`routes:${currentRun}:${queues.length}`);
      overrides.onRoutes?.(queues);
    },
    async callTool(step) {
      calls.push(`tool:${currentRun}:${step.tool}`);
      if (overrides.onTool) return await overrides.onTool(step, currentRun);
      return { ok: true };
    },
    async collectSignals() {
      calls.push(`signals:${currentRun}`);
      if (overrides.onSignals) return await overrides.onSignals(currentRun);
      return {
        network: [
          { method: "GET", url: "https://app.test/index.html", outcome: "response", status: 200 },
          { method: "GET", url: "https://app.test/app.js", outcome: "response", status: 200 },
        ],
        consoleErrorCount: 0,
        pageErrorCount: 0,
      };
    },
    async resetRun(runIndex) {
      calls.push(`reset:${runIndex}`);
      overrides.onReset?.(runIndex);
    },
  };
  return { driver, calls };
}

describe("buildReexecutionPlan", () => {
  it("plans a reexecutable archive with inline and content-addressed asset bodies", () => {
    const digest = "a".repeat(64);
    const assets = new Map<string, Uint8Array>([
      [digest, Buffer.from("console.log('ok');", "utf8")],
    ]);
    const plan = buildReexecutionPlan(makeArtifact({ events: happyEvents(digest), assets }));

    expect(plan.readiness.ready).toBe(true);
    expect(plan.readiness.blockingReasons).toEqual([]);
    expect(plan.readiness.warnings).toEqual([]);
    expect(plan.readiness.caveats.length).toBe(4);
    expect(plan.session.viewport).toEqual({ width: 1280, height: 720 });
    expect(plan.session.userAgent).toBe("BrowxTest/1.0");
    expect(plan.session.clockOrigin).toBe(ORIGIN);
    expect(plan.routeQueues).toHaveLength(2);
    expect(plan.routeQueues[0]?.entries[0]?.bodyStatus).toBe("inline");
    expect(plan.routeQueues[0]?.entries[0]?.bodyText).toBe("<h1>Hello</h1>");
    expect(plan.routeQueues[1]?.entries[0]?.bodyStatus).toBe("asset");
    expect(plan.routeQueues[1]?.entries[0]?.bodyText).toBe("console.log('ok');");
    expect(plan.steps).toHaveLength(3);
    expect(plan.actions).toHaveLength(2);
    expect(plan.assertions).toHaveLength(1);
    expect(plan.console.total).toBe(1);
    expect(plan.console.errors).toBe(0);
    expect(plan.pageErrors.count).toBe(0);
  });

  it("blocks non-reexecutable tiers and warns on truncated or malformed archives", () => {
    const plan = buildReexecutionPlan(
      makeArtifact({
        tier: "replay",
        truncated: { at: 500, reason: "size-cap", droppedEvents: 12 },
        malformed: ["{bad json"],
      }),
    );
    expect(plan.readiness.ready).toBe(false);
    expect(plan.readiness.blockingReasons[0]).toContain('tier "reexecutable" is required');
    expect(plan.readiness.warnings.some((w) => w.includes("truncated (size-cap)"))).toBe(true);
    expect(plan.readiness.warnings.some((w) => w.includes("malformed"))).toBe(true);
  });

  it("marks redacted, missing, and missing-asset bodies honestly without inventing bytes", () => {
    const events: ReplayEvent[] = [
      {
        t: 10,
        type: "net/request",
        v: 1,
        payload: { requestId: "1", request: { method: "GET", url: "https://app.test/secret" } },
      },
      {
        t: 20,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "1",
          response: {
            url: "https://app.test/secret",
            status: 200,
            headers: { authorization: redactedMarker("header"), "x-ok": "1" },
          },
          body: redactedMarker("body-rule"),
        },
      },
      {
        t: 30,
        type: "net/request",
        v: 1,
        payload: { requestId: "2", request: { method: "GET", url: "https://app.test/omitted" } },
      },
      {
        t: 40,
        type: "net/response",
        v: 1,
        payload: { requestId: "2", response: { url: "https://app.test/omitted", status: 200 } },
      },
      {
        t: 50,
        type: "net/request",
        v: 1,
        payload: {
          requestId: "3",
          request: { method: "GET", url: "https://app.test/missing-blob" },
        },
      },
      {
        t: 60,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "3",
          response: { url: "https://app.test/missing-blob", status: 200 },
          bodyDigest: "deadbeef",
        },
      },
      {
        t: 70,
        type: "net/request",
        v: 1,
        payload: { requestId: "4", request: { method: "DELETE", url: "https://app.test/item" } },
      },
      {
        t: 80,
        type: "net/response",
        v: 1,
        payload: { requestId: "4", response: { url: "https://app.test/item", status: 204 } },
      },
    ];
    const plan = buildReexecutionPlan(makeArtifact({ events }));
    const byUrl = new Map(plan.routeQueues.map((q) => [q.url, q.entries[0]]));

    expect(byUrl.get("https://app.test/secret")?.bodyStatus).toBe("redacted");
    expect(byUrl.get("https://app.test/secret")?.bodyBytes).toBeUndefined();
    expect(byUrl.get("https://app.test/secret")?.redactedHeaders).toEqual(["authorization"]);
    expect(byUrl.get("https://app.test/secret")?.headers).toEqual({ "x-ok": "1" });
    expect(byUrl.get("https://app.test/omitted")?.bodyStatus).toBe("missing");
    expect(byUrl.get("https://app.test/omitted")?.bodyBytes).toBeUndefined();
    expect(byUrl.get("https://app.test/missing-blob")?.bodyStatus).toBe("missing-asset");
    expect(byUrl.get("https://app.test/missing-blob")?.bodyBytes).toBeUndefined();
    expect(plan.networkSummary.redactedBodies).toBe(1);
    expect(plan.networkSummary.missingBodies).toBe(1);
    expect(plan.networkSummary.missingAssets).toBe(1);
  });

  it("builds ordered per-(method, url) queues for repeated URLs and summarizes WS/SSE counts", () => {
    const events: ReplayEvent[] = [
      {
        t: 10,
        type: "net/request",
        v: 1,
        payload: { requestId: "a", request: { method: "GET", url: "https://app.test/items" } },
      },
      {
        t: 20,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "a",
          response: { url: "https://app.test/items", status: 200 },
          body: '["one"]',
        },
      },
      {
        t: 30,
        type: "net/request",
        v: 1,
        payload: { requestId: "b", request: { method: "POST", url: "https://app.test/items" } },
      },
      {
        t: 40,
        type: "net/failed",
        v: 1,
        payload: { requestId: "b", errorText: "net::ERR_CONNECTION_RESET" },
      },
      {
        t: 50,
        type: "net/request",
        v: 1,
        payload: { requestId: "c", request: { method: "GET", url: "https://app.test/items" } },
      },
      {
        t: 60,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "c",
          response: { url: "https://app.test/items", status: 200 },
          body: '["one","two"]',
        },
      },
      { t: 70, type: "ws/open", v: 1, payload: { requestId: "w1", url: "wss://app.test/live" } },
      {
        t: 75,
        type: "ws/frame",
        v: 1,
        payload: { url: "wss://app.test/live", dir: "sent", kind: "ws", payload: "ping" },
      },
      {
        t: 80,
        type: "ws/frame",
        v: 1,
        payload: { url: "wss://app.test/live", dir: "recv", kind: "ws", payload: "pong" },
      },
      {
        t: 85,
        type: "ws/frame",
        v: 1,
        payload: { url: "https://app.test/events", dir: "recv", kind: "sse", payload: "tick" },
      },
      { t: 90, type: "ws/close", v: 1, payload: { requestId: "w1" } },
    ];
    const plan = buildReexecutionPlan(makeArtifact({ events }));
    const getQueue = plan.routeQueues.find((q) => q.key === "GET https://app.test/items");
    const postQueue = plan.routeQueues.find((q) => q.key === "POST https://app.test/items");

    expect(getQueue?.entries.map((e) => e.bodyText)).toEqual(['["one"]', '["one","two"]']);
    expect(postQueue?.entries[0]?.outcome).toBe("failed");
    expect(postQueue?.entries[0]?.errorText).toBe("net::ERR_CONNECTION_RESET");
    expect(plan.websockets).toEqual({
      openCount: 1,
      frameCount: 3,
      sentFrames: 1,
      recvFrames: 1,
      sseFrames: 1,
      closeCount: 1,
      urls: ["wss://app.test/live", "https://app.test/events"],
    });
  });

  it("handles prototype-named console levels and headers without corruption or pollution", () => {
    const headers = Object.defineProperty({ "x-ok": "1" }, "__proto__", {
      value: "bad",
      enumerable: true,
    });
    const events: ReplayEvent[] = [
      {
        t: 10,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "r1",
          response: { url: "https://app.test/", status: 200, headers },
          body: "ok",
        },
      },
      { t: 20, type: "console/message", v: 1, payload: { type: "constructor", text: "a" } },
      { t: 25, type: "console/message", v: 1, payload: { type: "constructor", text: "b" } },
      { t: 30, type: "console/message", v: 1, payload: { type: "__proto__", text: "c" } },
    ];
    const plan = buildReexecutionPlan(makeArtifact({ events }));
    expect(plan.console.byLevel.constructor).toBe(2);
    expect(plan.console.byLevel["__proto__"]).toBe(1);
    expect(Object.getPrototypeOf(plan.console.byLevel)).toBe(Object.prototype);
    expect(plan.routeQueues[0]?.entries[0]?.headers).toEqual({ "x-ok": "1" });
    expect(
      Object.prototype.hasOwnProperty.call(plan.routeQueues[0]?.entries[0]?.headers, "__proto__"),
    ).toBe(false);
  });
});

describe("compareReexecution", () => {
  it("reports deterministic=true when actions, assertions, network, and signals match", () => {
    const baseline = {
      actions: [{ index: 0, tool: "click", ok: true }],
      assertions: [{ index: 0, tool: "verify_text", ok: true }],
      network: [
        { method: "GET", url: "https://app.test/", outcome: "response" as const, status: 200 },
      ],
      signals: { consoleErrorCount: 0, pageErrorCount: 0 },
    };
    const diff = compareReexecution(baseline, baseline);
    expect(diff.deterministic).toBe(true);
    expect(diff.divergences).toEqual([]);
    expect(diff.summary).toEqual({
      actionsChecked: 1,
      assertsChecked: 1,
      networkChecked: 1,
      divergenceCount: 0,
    });
  });

  it("detects action, assertion, network, console error, and page error divergences", () => {
    const recorded = {
      actions: [
        { index: 0, tool: "click", ok: true },
        { index: 1, tool: "fill", ok: false, error: "timeout" },
      ],
      assertions: [{ index: 0, tool: "verify_text", ok: true }],
      network: [
        { method: "GET", url: "https://app.test/a", outcome: "response" as const, status: 200 },
        {
          method: "POST",
          url: "https://app.test/b",
          outcome: "failed" as const,
          errorText: "ERR_ABORTED",
        },
      ],
      signals: { consoleErrorCount: 0, pageErrorCount: 0 },
    };
    const reexecuted = {
      actions: [
        { index: 0, tool: "click", ok: false, error: "not visible" },
        { index: 1, tool: "fill", ok: false, error: "detached" },
      ],
      assertions: [{ index: 0, tool: "verify_text", ok: false }],
      network: [
        { method: "GET", url: "https://app.test/a", outcome: "response" as const, status: 500 },
        { method: "POST", url: "https://app.test/b", outcome: "response" as const, status: 200 },
      ],
      signals: { consoleErrorCount: 2, pageErrorCount: 1 },
    };
    const diff = compareReexecution(recorded, reexecuted);
    const kinds = diff.divergences.map((d) => d.kind);

    expect(diff.deterministic).toBe(false);
    expect(kinds).toContain("action-outcome");
    expect(kinds).toContain("action-error");
    expect(kinds).toContain("assert-outcome");
    expect(kinds).toContain("network-status");
    expect(kinds).toContain("network-outcome");
    expect(kinds).toContain("console-error-count");
    expect(kinds).toContain("page-error-count");
    expect(diff.summary.divergenceCount).toBe(diff.divergences.length);
  });
});

describe("reexecuteArchive", () => {
  it("executes a clean reexecutable archive deterministically and marks it trustworthy", async () => {
    const digest = "b".repeat(64);
    const artifact = makeArtifact({
      events: happyEvents(digest),
      assets: new Map([[digest, Buffer.from("window.ready = true;", "utf8")]]),
    });
    const { driver, calls } = makeMockDriver();
    const report = await reexecuteArchive(artifact, driver);

    expect(report.status).toBe("completed");
    expect(report.deterministic).toBe(true);
    expect(report.trustworthy).toBe(true);
    expect(report.trustworthinessReasons).toEqual([]);
    expect(report.flaky).toBe(false);
    expect(report.runsCompleted).toBe(1);
    expect(calls).toEqual([
      "configure:0",
      "routes:0:2",
      "tool:0:navigate",
      "tool:0:click",
      "tool:0:verify_text",
      "signals:0",
    ]);
  });

  it("fails closed on non-reexecutable archives without invoking the driver", async () => {
    const { driver, calls } = makeMockDriver();
    const report = await reexecuteArchive(makeArtifact({ tier: "replay" }), driver);

    expect(report.status).toBe("refused");
    expect(report.deterministic).toBe(false);
    expect(report.trustworthy).toBe(false);
    expect(report.runsCompleted).toBe(0);
    expect(report.plan.readiness.ready).toBe(false);
    expect(calls).toEqual([]);
  });

  it("runs when allowPartial=true on a non-reexecutable archive but marks trustworthy=false", async () => {
    const { driver, calls } = makeMockDriver({
      onSignals: () => ({ network: [], consoleErrorCount: 0, pageErrorCount: 0 }),
    });
    const report = await reexecuteArchive(makeArtifact({ tier: "actions" }), driver, {
      allowPartial: true,
    });

    expect(report.status).toBe("completed");
    expect(report.deterministic).toBe(true);
    expect(report.trustworthy).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("marks truncated archives untrustworthy even when the partial prefix matches", async () => {
    const digest = "c".repeat(64);
    const artifact = makeArtifact({
      events: happyEvents(digest),
      assets: new Map([[digest, Buffer.from("ok", "utf8")]]),
      truncated: { at: 200, reason: "event-cap", droppedEvents: 4 },
    });
    const { driver } = makeMockDriver();
    const report = await reexecuteArchive(artifact, driver);

    expect(report.status).toBe("completed");
    expect(report.deterministic).toBe(true);
    expect(report.trustworthy).toBe(false);
    expect(report.trustworthinessReasons.some((r) => r.includes("truncated"))).toBe(true);
  });

  it("detects cross-run flakes across multiple runs and validates runs bounds", async () => {
    const digest = "d".repeat(64);
    const artifact = makeArtifact({
      events: happyEvents(digest),
      assets: new Map([[digest, Buffer.from("ok", "utf8")]]),
    });
    const { driver: badDriver } = makeMockDriver();
    await expect(reexecuteArchive(artifact, badDriver, { runs: 0 })).rejects.toThrow(RangeError);
    await expect(reexecuteArchive(artifact, badDriver, { runs: 11 })).rejects.toThrow(RangeError);

    const { driver } = makeMockDriver({
      onTool: (step, runIndex) =>
        runIndex === 1 && step.tool === "verify_text" ? { ok: false } : { ok: true },
      onSignals: (runIndex): ReexecutionCollectedSignals => ({
        network: [
          { method: "GET", url: "https://app.test/index.html", outcome: "response", status: 200 },
          {
            method: "GET",
            url: "https://app.test/app.js",
            outcome: "response",
            status: runIndex === 1 ? 503 : 200,
          },
        ] satisfies NetworkOutcomeRecord[],
        consoleErrorCount: 0,
        pageErrorCount: 0,
      }),
    });
    const report = await reexecuteArchive(artifact, driver, { runs: 3 });

    expect(report.status).toBe("completed");
    expect(report.runsCompleted).toBe(3);
    expect(report.deterministic).toBe(false);
    expect(report.crossRunConsistent).toBe(false);
    expect(report.flaky).toBe(true);
    expect(report.trustworthy).toBe(false);
    expect(report.crossRunDivergences).toHaveLength(1);
    expect(report.crossRunDivergences[0]?.runIndex).toBe(1);
  });

  it("honors AbortSignal before start and mid-run without extra driver calls", async () => {
    const digest = "e".repeat(64);
    const artifact = makeArtifact({
      events: happyEvents(digest),
      assets: new Map([[digest, Buffer.from("ok", "utf8")]]),
    });
    const preAborted = new AbortController();
    preAborted.abort();
    const first = makeMockDriver();
    const r1 = await reexecuteArchive(artifact, first.driver, { signal: preAborted.signal });
    expect(r1.status).toBe("aborted");
    expect(r1.runsCompleted).toBe(0);
    expect(first.calls).toEqual([]);

    const midAbort = new AbortController();
    const second = makeMockDriver({
      onTool: (step) => {
        if (step.tool === "navigate") midAbort.abort();
        return { ok: true };
      },
    });
    const r2 = await reexecuteArchive(artifact, second.driver, { signal: midAbort.signal });
    expect(r2.status).toBe("aborted");
    expect(r2.deterministic).toBe(false);
    expect(r2.trustworthy).toBe(false);
    expect(second.calls).toEqual(["configure:0", "routes:0:2", "tool:0:navigate"]);
  });
});

describe("re-execution network order", () => {
  const request = (t: number, id: string, url: string, hop?: number): ReplayEvent => ({
    t,
    type: "net/request",
    v: 1,
    payload: {
      requestId: id,
      request: { method: "GET", url },
      ...(hop === undefined
        ? {}
        : { redirectResponse: { status: hop, headers: { location: "/next" } } }),
    },
  });
  const response = (t: number, id: string): ReplayEvent => ({
    t,
    type: "net/response",
    v: 1,
    payload: { requestId: id, response: { status: 200 }, body: id },
  });
  const planOf = (events: ReplayEvent[]) => buildReexecutionPlan(makeArtifact({ events }));

  it("records a redirect hop as a response of the request it answered", () => {
    const plan = planOf([
      request(1, "r", "https://app.test/old"),
      request(2, "r", "https://app.test/new", 302),
      response(3, "r"),
    ]);
    expect(plan.network).toEqual([
      { method: "GET", url: "https://app.test/old", outcome: "response", status: 302 },
      { method: "GET", url: "https://app.test/new", outcome: "response", status: 200 },
    ]);
    expect(plan.networkSummary).toMatchObject({ totalRequests: 2, responses: 2, missingBodies: 0 });
    expect(plan.routeQueues[0]!.entries[0]!.headers).toEqual({ location: "/next" });

    const direct = planOf([request(1, "r", "https://app.test/new"), response(3, "r")]);
    expect(compareReexecution(plan.baseline, direct.baseline).deterministic).toBe(false);
  });

  it("lists exchanges and queue entries in request order", () => {
    const plan = planOf([
      request(1, "a", "https://app.test/a"),
      request(2, "b", "https://app.test/b"),
      request(3, "c", "https://app.test/a"),
      response(4, "c"),
      response(5, "b"),
      response(6, "a"),
    ]);
    expect(plan.network.map((n) => n.url)).toEqual([
      "https://app.test/a",
      "https://app.test/b",
      "https://app.test/a",
    ]);
    expect(plan.routeQueues[0]!.entries.map((e) => e.bodyText)).toEqual(["a", "c"]);
  });
});

describe("re-execution of nested calls", () => {
  const call = (t: number, tool: string, nested?: boolean): ReplayEvent => ({
    t,
    type: "action/call",
    v: 1,
    payload: { tool, args: {}, ...(nested ? { nested } : {}) },
  });
  const result = (t: number, tool: string, nested?: boolean): ReplayEvent => ({
    t,
    type: "action/result",
    v: 1,
    payload: { tool, ok: true, ...(nested ? { nested } : {}) },
  });

  it("plans the outer call only, and a run of it matches the recording", async () => {
    const artifact = makeArtifact({
      events: [
        call(1, "batch"),
        call(2, "click", true),
        result(3, "click", true),
        result(4, "batch"),
      ],
    });
    expect(buildReexecutionPlan(artifact).steps.map((s) => s.tool)).toEqual(["batch"]);
    const driver: ReexecutionDriver = {
      configureSession: async () => undefined,
      installRoutes: async () => undefined,
      callTool: async () => ({ ok: true }),
      collectSignals: async () => ({ network: [], consoleErrorCount: 0, pageErrorCount: 0 }),
    };
    const report = await reexecuteArchive(artifact, driver);
    expect(report.deterministic).toBe(true);
    expect(report.plan.readiness.warnings).toEqual([]);
  });
});
