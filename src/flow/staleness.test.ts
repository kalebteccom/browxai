import { describe, expect, it } from "vitest";
import { Recorder } from "../page/recording.js";
import {
  DEFAULT_FLOW_STALE_DAYS,
  assessFlowStaleness,
  buildMcpFlowDescriptor,
  compileFlowToMcp,
  compileFlowToTs,
  flowFromRecordedTrace,
  formatIsoDate,
  isValidRecordedAgainst,
  parseFlowDocument,
  parseRecordedAgainst,
  planFlowRun,
  validateFlow,
  type FlowDocument,
} from "./index.js";

const REF_NOW = new Date("2026-12-25T12:00:00Z");

describe("parseRecordedAgainst and isValidRecordedAgainst", () => {
  it("accepts valid ISO-8601 calendar dates including leap years", () => {
    for (const valid of ["2026-12-25", "2024-02-29", "2000-02-29", "1999-01-01"]) {
      expect(isValidRecordedAgainst(valid)).toBe(true);
      const parsed = parseRecordedAgainst(valid);
      expect(parsed).toBeInstanceOf(Date);
      expect(formatIsoDate(parsed!)).toBe(valid);
    }
  });

  it("accepts valid full UTC ISO-8601 timestamps with or without fractional seconds", () => {
    const cases: Array<[string, string]> = [
      ["2026-12-25T00:00:00Z", "2026-12-25T00:00:00.000Z"],
      ["2026-12-25T17:46:14Z", "2026-12-25T17:46:14.000Z"],
      ["2026-12-25T17:46:14.5Z", "2026-12-25T17:46:14.500Z"],
      ["2026-12-25T17:46:14.123Z", "2026-12-25T17:46:14.123Z"],
      ["2026-12-25T23:59:59.987654321Z", "2026-12-25T23:59:59.987Z"],
    ];
    for (const [input, expectedIso] of cases) {
      expect(isValidRecordedAgainst(input)).toBe(true);
      expect(parseRecordedAgainst(input)?.toISOString()).toBe(expectedIso);
    }
  });

  it("rejects impossible calendar dates, non-leap Feb 29, bad clocks, and non-strings", () => {
    const invalid: unknown[] = [
      "2026-02-30",
      "2025-02-29",
      "1900-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-01-00",
      "2026-01-32",
      "2026-12-25T24:00:00Z",
      "2026-12-25T10:60:00Z",
      "2026-12-25T10:20:60Z",
      "2026-12-25T10:20:30+02:00",
      "2026-12-25 10:20:30Z",
      "2026-12-25t10:20:30z",
      "2026-12-25T10:20:30.Z",
      "2026-1-5",
      " 2026-12-25 ",
      "",
      "not-a-date",
      20261225,
      null,
      undefined,
      true,
      {},
      [],
    ];
    for (const bad of invalid) {
      expect(isValidRecordedAgainst(bad)).toBe(false);
      expect(parseRecordedAgainst(bad)).toBeNull();
    }
    expect(() => formatIsoDate(new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe("assessFlowStaleness", () => {
  it("reports unrecorded without a warning when recordedAgainst is omitted", () => {
    expect(DEFAULT_FLOW_STALE_DAYS).toBe(90);
    const res = assessFlowStaleness(undefined, { now: REF_NOW });
    expect(res.status).toBe("unrecorded");
    expect(res.maxAgeDays).toBe(90);
    expect(res.recordedAgainst).toBeUndefined();
    expect(res.ageDays).toBeUndefined();
    expect(res.warning).toBeUndefined();
    expect(res.note).toContain("recordedAgainst");
  });

  it("treats ageDays === 90 as fresh and ageDays === 91 as stale", () => {
    const boundaryFresh = assessFlowStaleness("2026-09-26", { now: REF_NOW });
    expect(boundaryFresh).toEqual({
      status: "fresh",
      recordedAgainst: "2026-09-26",
      ageDays: 90,
      maxAgeDays: 90,
    });
    expect(boundaryFresh.warning).toBeUndefined();

    const boundaryStale = assessFlowStaleness("2026-09-25", { now: REF_NOW });
    expect(boundaryStale.status).toBe("stale");
    expect(boundaryStale.recordedAgainst).toBe("2026-09-25");
    expect(boundaryStale.ageDays).toBe(91);
    expect(boundaryStale.maxAgeDays).toBe(90);
    expect(boundaryStale.warning).toContain("2026-09-25");
    expect(boundaryStale.warning).toContain("91 days");
    expect(boundaryStale.warning).toContain("90 days");
  });

  it("supports custom maxAgeDays thresholds including 0", () => {
    const freshCustom = assessFlowStaleness("2026-11-25", { now: REF_NOW, maxAgeDays: 30 });
    expect(freshCustom.status).toBe("fresh");
    expect(freshCustom.ageDays).toBe(30);

    const staleZero = assessFlowStaleness("2026-12-24", { now: REF_NOW, maxAgeDays: 0 });
    expect(staleZero.status).toBe("stale");
    expect(staleZero.ageDays).toBe(1);
    expect(staleZero.warning).toContain("1 day old");
  });

  it("allows up to 1 day of future clock skew and warns beyond 1 day ahead", () => {
    const withinSkew = assessFlowStaleness("2026-12-26", {
      now: new Date("2026-12-25T00:00:00Z"),
    });
    expect(withinSkew.status).toBe("fresh");
    expect(withinSkew.ageDays).toBe(0);
    expect(withinSkew.warning).toBeUndefined();

    const futureDate = assessFlowStaleness("2026-12-27", {
      now: new Date("2026-12-25T00:00:00Z"),
    });
    expect(futureDate.status).toBe("future");
    expect(futureDate.ageDays).toBe(-2);
    expect(futureDate.warning).toContain("2026-12-27");
    expect(futureDate.warning).toContain("future");
  });

  it("throws RangeError on invalid options or malformed recordedAgainst", () => {
    expect(() => assessFlowStaleness("2026-02-30", { now: REF_NOW })).toThrow(RangeError);
    expect(() => assessFlowStaleness("2026-12-25", { now: REF_NOW, maxAgeDays: -1 })).toThrow(
      RangeError,
    );
    expect(() => assessFlowStaleness("2026-12-25", { now: new Date(Number.NaN) })).toThrow(
      RangeError,
    );
  });
});

describe("validateFlow and parseFlowDocument with recordedAgainst", () => {
  it("preserves valid recordedAgainst in validated flow documents and YAML", () => {
    const valid = validateFlow({
      name: "dated-flow",
      recordedAgainst: "2026-12-25",
      steps: [{ id: "open-1", action: "navigate", value: "https://example.com" }],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.flow.recordedAgainst).toBe("2026-12-25");
    }

    const yamlRes = parseFlowDocument(
      [
        "name: yaml-dated",
        "recordedAgainst: 2026-12-25T10:20:30Z",
        "steps:",
        "  - id: open-1",
        "    action: navigate",
        '    value: "https://example.com"',
      ].join("\n"),
    );
    expect(yamlRes.ok).toBe(true);
    if (yamlRes.ok) {
      expect(yamlRes.flow.recordedAgainst).toBe("2026-12-25T10:20:30Z");
    }
  });

  it("rejects malformed recordedAgainst fail-closed with invalid-recorded-against", () => {
    for (const bad of ["2026-02-30", "2025-02-29", "2026-13-01", "yesterday", 20261225]) {
      const res = validateFlow({
        name: "bad-date-flow",
        recordedAgainst: bad,
        steps: [{ id: "open-1", action: "navigate", value: "https://example.com" }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues[0]?.code).toBe("invalid-recorded-against");
        expect(res.issues[0]?.path).toBe("recordedAgainst");
      }
    }
  });
});

describe("recorder-bridge, runner plan, and compiler provenance integration", () => {
  const STALE_FLOW: FlowDocument = {
    name: "invoice-export",
    description: "Download monthly invoice",
    recordedAgainst: "2026-01-15",
    locators: {
      export_btn: { selector: '[data-testid="export"]', durability: "verified-durable" },
    },
    steps: [
      { id: "open_1", action: "navigate", value: "https://billing.example.com" },
      { id: "click_1", action: "click", target: "$export_btn" },
    ],
  };

  it("stamps recordedAgainst in flowFromRecordedTrace only when opts.now or opts.recordedAgainst is provided", () => {
    const r = new Recorder();
    r.start("trace-flow");
    r.record({ type: "navigate", url: "https://example.com" }, "https://example.com");
    const snap = r.inspect()!;

    expect(flowFromRecordedTrace(snap.name, snap.steps).flow.recordedAgainst).toBeUndefined();
    expect(
      flowFromRecordedTrace(snap.name, snap.steps, { now: REF_NOW }).flow.recordedAgainst,
    ).toBe("2026-12-25");
    expect(
      flowFromRecordedTrace(snap.name, snap.steps, {
        now: REF_NOW,
        recordedAgainst: "2026-12-20T08:30:00Z",
      }).flow.recordedAgainst,
    ).toBe("2026-12-20T08:30:00Z");
  });

  it("surfaces staleness diagnostics and warnings in planFlowRun without blocking execution", () => {
    const stalePlan = planFlowRun(STALE_FLOW, { now: REF_NOW });
    expect(stalePlan.ok).toBe(true);
    expect(stalePlan.recordedAgainst).toBe("2026-01-15");
    expect(stalePlan.staleness.status).toBe("stale");
    expect(stalePlan.staleness.ageDays).toBe(344);
    expect(
      stalePlan.warnings.some((w) => w.includes("[flow-stale]") && w.includes("2026-01-15")),
    ).toBe(true);

    const freshPlan = planFlowRun(
      { ...STALE_FLOW, recordedAgainst: "2026-12-01" },
      { now: REF_NOW },
    );
    expect(freshPlan.staleness.status).toBe("fresh");
    expect(freshPlan.warnings.some((w) => w.includes("[flow-stale]"))).toBe(false);

    const unrecordedFlow: FlowDocument = {
      name: "no-date",
      steps: [{ id: "open_1", action: "navigate", value: "https://example.com" }],
    };
    const unrecordedPlan = planFlowRun(unrecordedFlow, { now: REF_NOW });
    expect(unrecordedPlan.staleness.status).toBe("unrecorded");
    expect(unrecordedPlan.warnings).toEqual([]);
  });

  it("preserves recordedAgainst on FLOW_DESCRIPTOR and emits staleness warnings in TS and MCP compilers", () => {
    const desc = buildMcpFlowDescriptor(STALE_FLOW, { now: REF_NOW });
    expect(desc.recordedAgainst).toBe("2026-01-15");

    const mcpRes = compileFlowToMcp(STALE_FLOW, { now: REF_NOW });
    expect(mcpRes.descriptor.recordedAgainst).toBe("2026-01-15");
    expect(mcpRes.staleness.status).toBe("stale");
    expect(mcpRes.warnings.some((w) => w.includes("[flow-stale]"))).toBe(true);
    expect(mcpRes.code).toContain("// Recorded against: 2026-01-15");
    expect(mcpRes.code).toContain('"recordedAgainst":"2026-01-15"');

    const tsRes = compileFlowToTs(STALE_FLOW, { now: REF_NOW });
    expect(tsRes.staleness.status).toBe("stale");
    expect(tsRes.warnings.some((w) => w.includes("[flow-stale]"))).toBe(true);
    expect(tsRes.code).toContain("// Recorded against: 2026-01-15");

    const undatedDesc = buildMcpFlowDescriptor({
      name: "undated",
      steps: [{ id: "open_1", action: "navigate", value: "https://example.com" }],
    });
    expect("recordedAgainst" in undatedDesc).toBe(false);
  });
});
