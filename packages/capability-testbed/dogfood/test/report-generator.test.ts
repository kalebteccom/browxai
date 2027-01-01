import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDogfoodConfig } from "../src/config.js";
import { CATALOG } from "../src/missions/catalog.js";
import { buildMissionPrompt } from "../src/missions/prompt.js";
import { generateDogfoodReport } from "../src/report/generator.js";
import type { TraceRecord } from "../src/trace/trace-record.js";

function makePassingTrace(
  missionId: string,
  tools: readonly string[],
  runIndex: number,
  options: {
    readonly server?: string;
    readonly terminationReason?: string;
    readonly markerStatus?: "done" | "blocked";
  } = {},
): TraceRecord {
  const server = options.server ?? "browxai";
  return {
    sessionId: `sess-${missionId}-${String(runIndex)}`,
    missionId,
    runIndex,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    ...(options.markerStatus !== undefined
      ? {
          missionMarker: {
            missionId,
            status: options.markerStatus,
            reflection: "done",
          },
        }
      : {
          missionMarker: {
            missionId,
            status: "done",
            reflection: "done",
          },
        }),
    turns: [
      { role: "user", content: "goal", toolCalls: [] },
      { role: "assistant", content: "summary", toolCalls: [] },
    ],
    toolEvents: tools.map((tool, index) => ({
      id: `call-${String(runIndex)}-${String(index)}`,
      label: `mcp ${server}:${tool}`,
      server,
      tool,
      args: {},
      result: { ok: true },
      durationMs: 10,
      retried: false,
      abandoned: false,
      schemaValidationFailure: false,
      wrongToolAttempt: false,
      changedArgumentRetry: false,
      coverageOutcome: "success" as const,
    })),
    reasoningItems: [],
    planSnapshots: [],
    tokenUsage: { input: 10, output: 5, total: 15 },
    termination: {
      kind: "completed",
      reason: options.terminationReason ?? "mission completed",
      toolCalls: tools.length,
      turns: 1,
    },
  };
}

test("mission prompt gives done criteria without measurement leakage", () => {
  const mission = CATALOG.find((entry) => entry.id === "forms-input-providers");
  assert.ok(mission);
  const prompt = buildMissionPrompt({
    mission,
    baseUrl: "mock://testbed",
    sessionId: "mock-session",
    maxToolCalls: 25,
    maxTurns: 8,
  });
  assert.match(prompt, /Success criteria:/);
  assert.match(prompt, /The moment the success criteria are met/);
  assert.match(prompt, /Budget: finish within 25 browxai tool calls and 8 Codex turns/);
  assert.doesNotMatch(prompt, /expectedTools|oracle|exerciseTools/);
});

test("generateDogfoodReport aggregates single-run + stable_pass as stable", async () => {
  const root = await mkdtemp(join(tmpdir(), "browxai-dogfood-report-"));
  try {
    const dialogs = CATALOG.find((entry) => entry.id === "dialogs-policy");
    const frames = CATALOG.find((entry) => entry.id === "frames-tree");
    assert.ok(dialogs && frames);
    const config = resolveDogfoodConfig(["--mock", "--run-root", root], {});
    const { report } = await generateDogfoodReport({
      config,
      testbedBaseUrl: "mock://testbed",
      catalog: CATALOG,
      git: { sha: "abc", dirty: false },
      traces: [
        {
          mission: dialogs,
          trace: makePassingTrace(dialogs.id, dialogs.expectedTools, 0),
          tracePath: join(root, "dialogs-0.jsonl"),
          oracleResults: dialogs.expectedTools.map((tool) => ({ tool, outcome: "pass" as const })),
        },
        {
          mission: frames,
          trace: makePassingTrace(frames.id, frames.expectedTools, 0),
          tracePath: join(root, "frames-0.jsonl"),
          oracleResults: frames.expectedTools.map((tool) => ({ tool, outcome: "pass" as const })),
        },
        {
          mission: frames,
          trace: makePassingTrace(frames.id, frames.expectedTools, 1),
          tracePath: join(root, "frames-1.jsonl"),
          oracleResults: frames.expectedTools.map((tool) => ({ tool, outcome: "pass" as const })),
        },
      ],
    });
    assert.equal(report.missionOutcomes["dialogs-policy"]?.stability, "single-run");
    assert.equal(report.missionOutcomes["frames-tree"]?.stability, "stable_pass");
    assert.equal(report.aggregateSummary.aggregateStability, "stable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generateDogfoodReport reports true failure reasons and escapes markdown cells", async () => {
  const root = await mkdtemp(join(tmpdir(), "browxai-dogfood-report-fail-"));
  try {
    const dialogs = CATALOG.find((entry) => entry.id === "dialogs-policy");
    const frames = CATALOG.find((entry) => entry.id === "frames-tree");
    const shadow = CATALOG.find((entry) => entry.id === "shadow-dom");
    assert.ok(dialogs && frames && shadow);
    const config = resolveDogfoodConfig(["--mock", "--run-root", root], {});
    const { report, paths } = await generateDogfoodReport({
      config,
      testbedBaseUrl: "mock://testbed",
      catalog: CATALOG,
      git: { sha: "abc", dirty: false },
      traces: [
        {
          mission: dialogs,
          trace: makePassingTrace(dialogs.id, dialogs.expectedTools, 0),
          tracePath: join(root, "dialogs-0.jsonl"),
          oracleResults: dialogs.expectedTools.map((tool) => ({ tool, outcome: "fail" as const })),
        },
        {
          mission: frames,
          trace: makePassingTrace(frames.id, [], 0),
          tracePath: join(root, "frames-0.jsonl"),
          oracleResults: frames.expectedTools.map((tool) => ({ tool, outcome: "pass" as const })),
        },
        {
          mission: shadow,
          trace: {
            ...makePassingTrace(shadow.id, shadow.expectedTools, 0),
            termination: {
              kind: "errored",
              reason: "bad|pipe\nsecond line",
              toolCalls: 1,
              turns: 1,
            },
          },
          tracePath: join(root, "shadow-0.jsonl"),
          oracleResults: shadow.expectedTools.map((tool) => ({ tool, outcome: "pass" as const })),
        },
      ],
    });
    assert.equal(report.missionOutcomes["dialogs-policy"]?.failReason, "oracle failure");
    assert.equal(report.missionOutcomes["frames-tree"]?.failReason, "agent coverage incomplete");
    assert.equal(report.aggregateSummary.aggregateStability, "failed");
    const markdown = await readFile(paths.markdown, "utf8");
    assert.ok(markdown.includes("bad\\|pipe second line"));
    assert.ok(!markdown.includes("bad|pipe\nsecond line"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generateDogfoodReport aggregates unstable_pass as unstable unless another mission fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "browxai-dogfood-report-unstable-"));
  try {
    const dialogs = CATALOG.find((entry) => entry.id === "dialogs-policy");
    const frames = CATALOG.find((entry) => entry.id === "frames-tree");
    const shadow = CATALOG.find((entry) => entry.id === "shadow-dom");
    assert.ok(dialogs && frames && shadow);
    const config = resolveDogfoodConfig(["--mock", "--run-root", root], {});
    const unstableTraces = [
      {
        mission: frames,
        trace: makePassingTrace(frames.id, frames.expectedTools, 0),
        tracePath: join(root, "frames-0.jsonl"),
        oracleResults: frames.expectedTools.map((tool) => ({ tool, outcome: "pass" as const })),
      },
      {
        mission: frames,
        trace: makePassingTrace(frames.id, frames.expectedTools, 1),
        tracePath: join(root, "frames-1.jsonl"),
        oracleResults: frames.expectedTools.map((tool) => ({ tool, outcome: "fail" as const })),
      },
    ];

    const { report: unstableOnly } = await generateDogfoodReport({
      config,
      testbedBaseUrl: "mock://testbed",
      catalog: CATALOG,
      git: { sha: "abc", dirty: false },
      traces: unstableTraces,
    });
    assert.equal(unstableOnly.missionOutcomes["frames-tree"]?.stability, "unstable_pass");
    assert.equal(unstableOnly.missionOutcomes["frames-tree"]?.passed, false);
    assert.equal(unstableOnly.aggregateSummary.aggregateStability, "unstable");

    const { report: withStableFail } = await generateDogfoodReport({
      config,
      testbedBaseUrl: "mock://testbed",
      catalog: CATALOG,
      git: { sha: "abc", dirty: false },
      traces: [
        ...unstableTraces,
        {
          mission: dialogs,
          trace: makePassingTrace(dialogs.id, dialogs.expectedTools, 0),
          tracePath: join(root, "dialogs-0.jsonl"),
          oracleResults: dialogs.expectedTools.map((tool) => ({ tool, outcome: "fail" as const })),
        },
        {
          mission: dialogs,
          trace: makePassingTrace(dialogs.id, dialogs.expectedTools, 1),
          tracePath: join(root, "dialogs-1.jsonl"),
          oracleResults: dialogs.expectedTools.map((tool) => ({ tool, outcome: "fail" as const })),
        },
      ],
    });
    assert.equal(withStableFail.missionOutcomes["dialogs-policy"]?.stability, "stable_fail");
    assert.equal(withStableFail.aggregateSummary.aggregateStability, "failed");

    const { report: withFailingSingleRun } = await generateDogfoodReport({
      config,
      testbedBaseUrl: "mock://testbed",
      catalog: CATALOG,
      git: { sha: "abc", dirty: false },
      traces: [
        ...unstableTraces,
        {
          mission: shadow,
          trace: makePassingTrace(shadow.id, shadow.expectedTools, 0),
          tracePath: join(root, "shadow-0.jsonl"),
          oracleResults: shadow.expectedTools.map((tool) => ({ tool, outcome: "fail" as const })),
        },
      ],
    });
    assert.equal(withFailingSingleRun.missionOutcomes["shadow-dom"]?.stability, "single-run");
    assert.equal(withFailingSingleRun.missionOutcomes["shadow-dom"]?.passed, false);
    assert.equal(withFailingSingleRun.aggregateSummary.aggregateStability, "failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
