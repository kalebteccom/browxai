import { describe, expect, it } from "vitest";
import type { ReplayArtifact } from "./artifact.js";
import { diffReplayArchives } from "./archive-diff.js";
import { redactedMarker } from "./redact.js";
import {
  REPLAY_SCHEMA_VERSION,
  type CaptureTier,
  type ReplayEvent,
  type ReplayManifest,
} from "./schema.js";

const ORIGIN = 1_700_000_000_000;

function makeArtifact(
  opts: {
    sessionId?: string;
    schemaVersion?: number;
    tier?: CaptureTier;
    engine?: string;
    viewport?: { width: number; height: number } | null;
    userAgent?: string;
    truncated?: ReplayManifest["truncated"];
    events?: ReplayEvent[];
    malformed?: string[];
    assets?: Map<string, Uint8Array>;
  } = {},
): ReplayArtifact {
  const manifest: ReplayManifest = {
    schemaVersion: opts.schemaVersion ?? REPLAY_SCHEMA_VERSION,
    sessionId: opts.sessionId ?? "sess-diff-1",
    clockOrigin: ORIGIN,
    tier: opts.tier ?? "reexecutable",
    browxaiVersion: "0.35.0",
    engine: opts.engine ?? "chromium",
    ...(opts.viewport === null ? {} : { viewport: opts.viewport ?? { width: 1280, height: 720 } }),
    userAgent: opts.userAgent ?? "Sensitive-UA/9.9 SecretBrowser",
    ...(opts.truncated ? { truncated: opts.truncated } : {}),
    counts: {},
    eventsDigest: "a".repeat(64),
  };
  return {
    manifest,
    events: opts.events ?? [],
    malformed: opts.malformed ?? [],
    assets: opts.assets ?? new Map<string, Uint8Array>(),
    screenshots: [],
  };
}

function sampleFlow(
  opts: {
    clickOk?: boolean;
    clickError?: string;
    assertOk?: boolean;
    apiStatus?: number;
    consoleErrors?: number;
    pageErrors?: number;
  } = {},
): ReplayEvent[] {
  const events: ReplayEvent[] = [
    {
      t: 10,
      type: "net/request",
      v: 1,
      payload: { requestId: "r1", request: { method: "GET", url: "https://app.test/api/data" } },
    },
    {
      t: 20,
      type: "net/response",
      v: 1,
      payload: {
        requestId: "r1",
        response: { url: "https://app.test/api/data", status: opts.apiStatus ?? 200 },
        body: '{"ok":true}',
      },
    },
    { t: 30, type: "action/call", v: 1, payload: { tool: "click", args: { ref: "e1" } } },
    {
      t: 40,
      type: "action/result",
      v: 1,
      payload: {
        tool: "click",
        ok: opts.clickOk ?? true,
        ...(opts.clickError !== undefined ? { error: opts.clickError } : {}),
      },
    },
    {
      t: 50,
      type: "action/call",
      v: 1,
      payload: { tool: "verify_text", args: { expected: "Done" } },
    },
    {
      t: 60,
      type: "assert/result",
      v: 1,
      payload: {
        tool: "verify_text",
        ok: opts.assertOk ?? true,
        expected: "Done",
        actual: opts.assertOk === false ? "Error" : "Done",
      },
    },
  ];
  for (let i = 0; i < (opts.consoleErrors ?? 0); i++) {
    events.push({
      t: 70 + i,
      type: "console/message",
      v: 1,
      payload: { type: "error", text: `err-${i}` },
    });
  }
  for (let i = 0; i < (opts.pageErrors ?? 0); i++) {
    events.push({
      t: 80 + i,
      type: "page/error",
      v: 1,
      payload: { text: `uncaught-${i}` },
    });
  }
  return events;
}

describe("diffReplayArchives", () => {
  it("reports identical and deterministic for matching archives without leaking userAgent", () => {
    const baseline = makeArtifact({ sessionId: "base", events: sampleFlow() });
    const candidate = makeArtifact({
      sessionId: "cand",
      userAgent: "Another-Sensitive-UA/2.0",
      events: sampleFlow(),
    });
    const report = diffReplayArchives(baseline, candidate);

    expect(report.deterministic).toBe(true);
    expect(report.identical).toBe(true);
    expect(report.metadataDiff).toEqual([]);
    expect(report.diff.divergences).toEqual([]);
    expect(report.diff.summary).toEqual({
      actionsChecked: 1,
      assertsChecked: 1,
      networkChecked: 1,
      divergenceCount: 0,
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("Sensitive-UA");
    expect(serialized).not.toContain("userAgent");
  });

  it("detects action, assertion, network, console error, and page error divergences", () => {
    const baseline = makeArtifact({ events: sampleFlow() });
    const candidate = makeArtifact({
      events: sampleFlow({
        clickOk: false,
        clickError: "element detached",
        assertOk: false,
        apiStatus: 500,
        consoleErrors: 2,
        pageErrors: 1,
      }),
    });
    const report = diffReplayArchives(baseline, candidate);
    const kinds = report.diff.divergences.map((d) => d.kind);

    expect(report.deterministic).toBe(false);
    expect(report.identical).toBe(false);
    expect(kinds).toContain("action-outcome");
    expect(kinds).toContain("assert-outcome");
    expect(kinds).toContain("network-status");
    expect(kinds).toContain("console-error-count");
    expect(kinds).toContain("page-error-count");
    expect(report.diff.summary.divergenceCount).toBe(report.diff.divergences.length);
  });

  it("reports metadata differences across tier, engine, viewport, truncated, schemaVersion, eventCount, and malformedCount", () => {
    const baseEvents = sampleFlow();
    const candEvents: ReplayEvent[] = [
      ...sampleFlow(),
      { t: 90, type: "console/message", v: 1, payload: { type: "info", text: "extra info" } },
    ];
    const baseline = makeArtifact({
      schemaVersion: 1,
      tier: "reexecutable",
      engine: "chromium",
      viewport: { width: 1280, height: 720 },
      events: baseEvents,
      malformed: [],
    });
    const candidate = makeArtifact({
      schemaVersion: 2,
      tier: "replay",
      engine: "firefox",
      viewport: { width: 1440, height: 900 },
      truncated: { at: 95, reason: "event-cap", droppedEvents: 4 },
      events: candEvents,
      malformed: ["{broken"],
    });

    const report = diffReplayArchives(baseline, candidate);
    const fields = report.metadataDiff.map((m) => m.field);

    expect(report.deterministic).toBe(true);
    expect(report.identical).toBe(false);
    expect(fields).toEqual([
      "schemaVersion",
      "tier",
      "engine",
      "viewport",
      "truncated",
      "eventCount",
      "malformedCount",
    ]);
    expect(report.baseline.readinessReady).toBe(true);
    expect(report.candidate.readinessReady).toBe(false);
  });

  it("handles redacted, missing, and missing-asset bodies honestly without inventing bytes", () => {
    const digest = "b".repeat(64);
    const eventsWithBodies = (present: boolean): ReplayEvent[] => [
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
          response: { url: "https://app.test/secret", status: 200 },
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
        payload: { requestId: "3", request: { method: "GET", url: "https://app.test/asset" } },
      },
      {
        t: 60,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "3",
          response: { url: "https://app.test/asset", status: 200 },
          ...(present ? { bodyAsset: digest } : { bodyAsset: "c".repeat(64) }),
        },
      },
    ];

    const baseline = makeArtifact({
      events: eventsWithBodies(true),
      assets: new Map([[digest, Buffer.from('{"v":1}', "utf8")]]),
    });
    const candidate = makeArtifact({
      events: eventsWithBodies(false),
      assets: new Map(),
    });

    const report = diffReplayArchives(baseline, candidate);
    expect(report.deterministic).toBe(true);
    expect(report.identical).toBe(true);
    expect(report.baseline.networkSummary).toMatchObject({
      redactedBodies: 1,
      missingBodies: 1,
      assetBodies: 1,
      missingAssets: 0,
    });
    expect(report.candidate.networkSummary).toMatchObject({
      redactedBodies: 1,
      missingBodies: 1,
      assetBodies: 0,
      missingAssets: 1,
    });
  });
});

describe("diffReplayArchives inputs", () => {
  const flow = (args: unknown, expected = "Done", actual = "Done"): ReplayEvent[] => [
    { t: 1, type: "action/call", v: 1, payload: { tool: "click", args } },
    { t: 2, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    { t: 3, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
    {
      t: 4,
      type: "assert/result",
      v: 1,
      payload: { tool: "verify_text", ok: true, expected, actual },
    },
  ];
  const compare = (a: ReplayEvent[], b: ReplayEvent[]) =>
    diffReplayArchives(makeArtifact({ events: a }), makeArtifact({ events: b }));

  it("is not identical when a step ran with different arguments", () => {
    const report = compare(flow({ selector: "#save" }), flow({ selector: "#delete" }));
    expect(report.deterministic).toBe(true);
    expect(report.identical).toBe(false);
    expect(report.inputDiff).toMatchObject([{ kind: "step-args", index: 0, tool: "click" }]);
    expect(report.inputDiff[0]!.detail).toContain("selector");
  });

  it("is not identical when assertions read different values", () => {
    const report = compare(flow({}), flow({}, "Saved", "Saved"));
    expect(report.identical).toBe(false);
    expect(report.inputDiff.map((i) => i.kind)).toEqual(["assert-expected", "assert-actual"]);
  });

  it("ignores the session and element refs", () => {
    const report = compare(
      flow({ ref: "e1", session: "one", calls: [{ tool: "fill", args: { session: "one" } }] }),
      flow({ ref: "e9", session: "two", calls: [{ tool: "fill", args: { session: "two" } }] }),
    );
    expect(report.inputDiff).toEqual([]);
    expect(report.identical).toBe(true);
  });

  it("keeps a value that only looks like a ref", () => {
    expect(compare(flow({ value: "e1" }), flow({ value: "e2" })).identical).toBe(false);
  });
});
