import { describe, expect, it } from "vitest";
import type { ReplayArtifact } from "./artifact.js";
import type { ReexecutionRunResult } from "./reexecute-diff.js";
import {
  classifyArchiveFlake,
  classifyArchiveObservations,
  classifyReexecutionFlake,
  extractArchiveFlakeObservation,
  MAX_FLAKE_RUNS,
} from "./reexecute-flake.js";
import {
  REPLAY_SCHEMA_VERSION,
  type CaptureTier,
  type ReplayEvent,
  type ReplayManifest,
} from "./schema.js";

const ORIGIN = 1_700_000_000_000;

function makeRun(overrides: Partial<ReexecutionRunResult> = {}): ReexecutionRunResult {
  return {
    actions: [{ index: 0, tool: "click", ok: true }],
    assertions: [{ index: 0, tool: "verify_text", ok: true }],
    network: [{ method: "GET", url: "https://app.test/api", outcome: "response", status: 200 }],
    signals: { consoleErrorCount: 0, pageErrorCount: 0 },
    ...overrides,
  };
}

function makeArtifact(
  opts: {
    sessionId?: string;
    tier?: CaptureTier;
    userAgent?: string;
    events?: ReplayEvent[];
    truncated?: ReplayManifest["truncated"];
  } = {},
): ReplayArtifact {
  return {
    manifest: {
      schemaVersion: REPLAY_SCHEMA_VERSION,
      sessionId: opts.sessionId ?? "sess-flake-1",
      clockOrigin: ORIGIN,
      tier: opts.tier ?? "reexecutable",
      browxaiVersion: "0.35.0",
      engine: "chromium",
      viewport: { width: 1280, height: 720 },
      userAgent: opts.userAgent ?? "Sensitive-UA/1.0 Do-Not-Leak",
      ...(opts.truncated ? { truncated: opts.truncated } : {}),
      counts: {},
      eventsDigest: "a".repeat(64),
    },
    events: opts.events ?? [],
    malformed: [],
    assets: new Map<string, Uint8Array>(),
    screenshots: [],
  };
}

describe("classifyReexecutionFlake", () => {
  it("classifies identical multi-run observations as deterministic", () => {
    const report = classifyReexecutionFlake([makeRun(), makeRun(), makeRun()]);
    expect(report.classification).toBe("deterministic");
    expect(report.deterministic).toBe(true);
    expect(report.flaky).toBe(false);
    expect(report.runsAnalyzed).toBe(3);
    expect(report.summary).toEqual({
      runsAnalyzed: 3,
      matchingRuns: 3,
      divergingRuns: 0,
      totalDivergences: 0,
      flakyFindingCount: 0,
      byCategory: { action: 0, assert: 0, network: 0, console: 0, "page-error": 0 },
    });
    expect(report.flakyFindings).toEqual([]);
    expect(report.runComparisons.map((c) => c.deterministic)).toEqual([true, true]);
  });

  it("aggregates divergences across runs into deterministically sorted flaky findings", () => {
    const run0 = makeRun();
    const run1 = makeRun({
      assertions: [{ index: 0, tool: "verify_text", ok: false }],
      network: [{ method: "GET", url: "https://app.test/api", outcome: "response", status: 503 }],
      signals: { consoleErrorCount: 1, pageErrorCount: 0 },
    });
    const run2 = makeRun({
      assertions: [{ index: 0, tool: "verify_text", ok: false }],
      signals: { consoleErrorCount: 0, pageErrorCount: 2 },
    });
    const run3 = makeRun();

    const report = classifyReexecutionFlake([run0, run1, run2, run3]);
    expect(report.classification).toBe("flaky");
    expect(report.deterministic).toBe(false);
    expect(report.flaky).toBe(true);
    expect(report.summary).toEqual({
      runsAnalyzed: 4,
      matchingRuns: 2,
      divergingRuns: 2,
      totalDivergences: 5,
      flakyFindingCount: 4,
      byCategory: { action: 0, assert: 2, network: 1, console: 1, "page-error": 1 },
    });
    expect(report.flakyFindings.map((f) => `${f.category}/${f.kind}`)).toEqual([
      "assert/assert-outcome",
      "console/console-error-count",
      "network/network-status",
      "page-error/page-error-count",
    ]);
    expect(report.flakyFindings[0]).toMatchObject({
      category: "assert",
      kind: "assert-outcome",
      index: 0,
      affectedRuns: [1, 2],
      occurrences: 2,
    });
    expect(report.runComparisons.map((c) => [c.runIndex, c.deterministic])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });

  it("rejects fewer than 2 or more than MAX_FLAKE_RUNS runs with RangeError", () => {
    expect(() => classifyReexecutionFlake([])).toThrow(RangeError);
    expect(() => classifyReexecutionFlake([makeRun()])).toThrow(RangeError);
    const tooMany = Array.from({ length: MAX_FLAKE_RUNS + 1 }, () => makeRun());
    expect(() => classifyReexecutionFlake(tooMany)).toThrow(RangeError);
  });

  it("handles prototype-property tool names without polluting Object.prototype", () => {
    const run0 = makeRun({
      actions: [{ index: 0, tool: "__proto__", ok: true }],
    });
    const run1 = makeRun({
      actions: [{ index: 0, tool: "constructor", ok: false, error: "toString" }],
    });
    const report = classifyReexecutionFlake([run0, run1]);
    expect(report.flaky).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")).toBe(false);
    expect(report.flakyFindings.some((f) => f.kind === "action-tool")).toBe(true);
    expect(report.flakyFindings.some((f) => f.kind === "action-outcome")).toBe(true);
  });
});

describe("classifyArchiveFlake and extractArchiveFlakeObservation", () => {
  it("classifies archives offline without leaking userAgent", () => {
    const stableEvents: ReplayEvent[] = [
      { t: 10, type: "action/call", v: 1, payload: { tool: "click", args: { ref: "e1" } } },
      { t: 20, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    ];
    const flakyEvents: ReplayEvent[] = [
      { t: 10, type: "action/call", v: 1, payload: { tool: "click", args: { ref: "e1" } } },
      {
        t: 20,
        type: "action/result",
        v: 1,
        payload: { tool: "click", ok: false, error: "timeout" },
      },
    ];

    const a0 = makeArtifact({ sessionId: "run-0", events: stableEvents });
    const a1 = makeArtifact({
      sessionId: "run-1",
      userAgent: "Another-Secret-UA/2.0",
      events: flakyEvents,
    });
    const report = classifyArchiveFlake([
      { path: "run0.browx", artifact: a0 },
      { path: "run1.browx", artifact: a1 },
    ]);

    expect(report.classification).toBe("flaky");
    expect(report.runs).toHaveLength(2);
    expect(report.runs[0]?.path).toBe("run0.browx");
    expect(report.runs[1]?.path).toBe("run1.browx");
    expect(report.flakyFindings[0]?.kind).toBe("action-outcome");
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("Sensitive-UA");
    expect(serialized).not.toContain("Another-Secret-UA");
    expect(serialized).not.toContain("userAgent");

    const obs = [
      extractArchiveFlakeObservation(a0, 0, "run0.browx"),
      extractArchiveFlakeObservation(a0, 1, "run0-copy.browx"),
    ];
    const stableReport = classifyArchiveObservations(obs);
    expect(stableReport.deterministic).toBe(true);
    expect(stableReport.flaky).toBe(false);
  });
});
