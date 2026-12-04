// Keystone skips go through test/keystone/keystone-gate.ts, and each one names
// its reason.
//
// A keystone that skips shows in the CI log as one `↓` line among the passes, so
// a skip nobody meant (a browser missing from the image, a build step dropped)
// looks like a green run. The gate gives every skip a reason the skip reporter
// prints, and BROWX_REQUIRE_BROWSER=1 turns a missing Playwright browser into a
// failure. This file fails on a skip written any other way, and checks the gate
// and the reporter themselves.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunnerTask, RunnerTestSuite } from "vitest";
import { listCachedDirNames, readCachedFile } from "./_source-cache.js";
import {
  engineGate,
  gatedDescribe,
  hostGate,
  REQUIRE_BROWSER_ENV,
} from "../keystone/keystone-gate.js";
import {
  FILE_CEILING_ENV,
  FILE_TARGET_ENV,
  KEYSTONE_FILE_CEILING_S,
  KEYSTONE_FILE_TARGET_S,
  KEYSTONE_SHARD_CEILING_S,
  KEYSTONE_SHARD_TARGET_S,
  KEYSTONE_SLOW_ALLOW,
  SHARD_CEILING_ENV,
  SHARD_TARGET_ENV,
} from "../keystone/duration-budget.js";
import { MUST_RUN_KEYSTONES } from "../keystone/must-run.js";
import {
  aggregateFileTimes,
  budgetBreaches,
  budgetsFromEnv,
  formatCeilingFailure,
  formatMustRunFailure,
  formatOverTarget,
  formatSkipSummary,
  formatTimeTable,
  hasBreach,
  isCi,
  moduleWallMs,
  mustRunSkips,
  NO_REASON,
  shardTotalMs,
  slowestFiles,
  summarizeSkips,
} from "../keystone/skip-reporter.js";

const KEYSTONE_DIR = join(__dirname, "..", "keystone");
const GATE_FILE = "keystone-gate.ts";

/** Skip calls a keystone must not make directly: vitest's skip/todo/conditional
 *  modifiers, a runtime `ctx.skip()`, and a hand-written `skip: true` option. */
const DIRECT_SKIP =
  /\b(?:describe|it|test|suite)\s*\.\s*(?:skip|skipIf|runIf|todo)\b|\b(?:ctx|context)\s*\.\s*skip\s*\(|\bskip\s*:\s*true\b/;

describe("keystone skips", () => {
  it("no keystone file skips except through keystone-gate.ts", () => {
    const offenders: string[] = [];
    for (const name of listCachedDirNames(KEYSTONE_DIR).filter((n) => n.endsWith(".ts"))) {
      if (name === GATE_FILE) continue;
      readCachedFile(join(KEYSTONE_DIR, name))
        .split("\n")
        .forEach((line, i) => {
          if (DIRECT_SKIP.test(line))
            offenders.push(`test/keystone/${name}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(
      offenders,
      "skip through gatedDescribe(engineGate(...)) or gatedDescribe(hostGate(available, reason))",
    ).toEqual([]);
  });
});

/** CI configs that may run the keystone lane. */
const CI_DIRS = [".github/workflows", ".woodpecker"].map((d) => join(__dirname, "..", "..", d));

describe("CI keystone runs", () => {
  // A CI step that runs the keystone lane without BROWX_REQUIRE_BROWSER=1 turns a
  // browser missing from the image into skips, and the step stays green.
  it("every CI step that runs pnpm test:keystone sets BROWX_REQUIRE_BROWSER=1", () => {
    const runs: string[] = [];
    const offenders: string[] = [];
    for (const dir of CI_DIRS) {
      for (const name of listCachedDirNames(dir).filter((n) => /\.ya?ml$/.test(n))) {
        const lines = readCachedFile(join(dir, name)).split("\n");
        lines.forEach((line, i) => {
          if (line.trim().startsWith("#") || !line.includes("pnpm test:keystone")) return;
          const where = `${name}:${i + 1}`;
          runs.push(where);
          const inline = line.includes(`${REQUIRE_BROWSER_ENV}=1`);
          // A GitHub Actions step: `env:` sits in the lines right after `run:`.
          const stepEnv = lines
            .slice(i + 1, i + 4)
            .some((l) => l.includes(`${REQUIRE_BROWSER_ENV}: "1"`));
          if (!inline && !stepEnv) offenders.push(`${where}: ${line.trim()}`);
        });
      }
    }
    expect(runs.length, "no CI step runs the keystone lane").toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

describe("engineGate", () => {
  const present = { executablePath: () => "/bin/chrome", exists: () => true };
  const absent = { executablePath: () => "/bin/chrome", exists: () => false };

  it("runs when the binary exists, with or without the env", () => {
    expect(engineGate("chromium", { ...present, env: {} })).toEqual({
      run: true,
      path: "/bin/chrome",
    });
    expect(engineGate("chromium", { ...present, env: { [REQUIRE_BROWSER_ENV]: "1" } }).run).toBe(
      true,
    );
  });

  it("skips with the missing path as its reason when the env is unset", () => {
    const gate = engineGate("firefox", { ...absent, env: {} });
    expect(gate.run).toBe(false);
    expect(!gate.run && gate.reason).toContain("no firefox binary at /bin/chrome");
  });

  it("throws when the binary is missing and BROWX_REQUIRE_BROWSER=1", () => {
    expect(() => engineGate("webkit", { ...absent, env: { [REQUIRE_BROWSER_ENV]: "1" } })).toThrow(
      /BROWX_REQUIRE_BROWSER=1 and no webkit binary at \/bin\/chrome/,
    );
    expect(() =>
      engineGate("chromium", {
        executablePath: () => "",
        exists: () => true,
        env: { [REQUIRE_BROWSER_ENV]: "1" },
      }),
    ).toThrow(/Playwright names no chromium binary/);
  });

  it("treats any value other than 1 as unset", () => {
    expect(engineGate("chromium", { ...absent, env: { [REQUIRE_BROWSER_ENV]: "true" } }).run).toBe(
      false,
    );
  });
});

describe("hostGate", () => {
  it("runs when available and carries the reason otherwise", () => {
    expect(hostGate(true, "needs a device")).toEqual({ run: true });
    expect(hostGate(false, "needs a device")).toEqual({ run: false, reason: "needs a device" });
  });
});

const SKIPPED_SUITE = "gated suite that skips";
gatedDescribe(hostGate(false, "the reason under test"))(SKIPPED_SUITE, () => {
  it("never runs", () => {
    expect.unreachable();
  });
});

function findSuite(tasks: RunnerTask[], name: string): RunnerTestSuite | undefined {
  for (const t of tasks) {
    if (t.type !== "suite") continue;
    if (t.name === name) return t;
    const inner = findSuite(t.tasks, name);
    if (inner) return inner;
  }
  return undefined;
}

describe("gatedDescribe", () => {
  it("skips the suite and puts the gate's reason on each of its tests", ({ task }) => {
    const suite = findSuite(task.file.tasks, SKIPPED_SUITE);
    expect(suite?.mode).toBe("skip");
    const test = suite?.tasks[0];
    expect(test?.mode).toBe("skip");
    expect(test?.meta.skipReason).toBe("the reason under test");
  });
});

describe("skip summary", () => {
  it("counts run and skipped tests and groups skips by file with their reasons", () => {
    const summary = summarizeSkips([
      { file: "test/keystone/a.keystone.test.ts", state: "passed" },
      { file: "test/keystone/a.keystone.test.ts", state: "failed" },
      { file: "test/keystone/c.keystone.test.ts", state: "skipped", skipReason: "no device" },
      { file: "test/keystone/c.keystone.test.ts", state: "skipped", skipReason: "no device" },
      { file: "test/keystone/b.keystone.test.ts", state: "skipped" },
    ]);
    expect(summary).toEqual({
      run: 2,
      skipped: 3,
      rows: [
        { file: "test/keystone/b.keystone.test.ts", count: 1, reasons: [NO_REASON] },
        { file: "test/keystone/c.keystone.test.ts", count: 2, reasons: ["no device"] },
      ],
    });
    expect(formatSkipSummary(summary)).toBe(
      [
        "keystone: 2 run, 3 skipped",
        `  skipped 1  test/keystone/b.keystone.test.ts: ${NO_REASON}`,
        "  skipped 2  test/keystone/c.keystone.test.ts: no device",
      ].join("\n"),
    );
  });

  it("prints only the count line when nothing skipped", () => {
    expect(formatSkipSummary(summarizeSkips([{ file: "x", state: "passed" }]))).toBe(
      "keystone: 1 run, 0 skipped",
    );
  });
});

describe("must-run keystones", () => {
  it("lists only files that exist and skip for the Chromium gate alone", () => {
    for (const path of MUST_RUN_KEYSTONES) {
      const src = readCachedFile(join(__dirname, "..", "..", path));
      expect(src, `${path} gates on the host, so it skips by design`).not.toMatch(/\bhostGate\(/);
    }
    expect(new Set(MUST_RUN_KEYSTONES).size).toBe(MUST_RUN_KEYSTONES.length);
  });

  it("names byob-hold, navigate-scheme and replay-player", () => {
    for (const name of ["byob-hold", "navigate-scheme", "replay-player"]) {
      expect(MUST_RUN_KEYSTONES).toContain(`test/keystone/${name}.keystone.test.ts`);
    }
  });

  it("picks the skipped files on the list and ignores the other skips", () => {
    const summary = summarizeSkips([
      {
        file: "test/keystone/byob-hold.keystone.test.ts",
        state: "skipped",
        skipReason: "no chromium",
      },
      {
        file: "test/keystone/byob-hold.keystone.test.ts",
        state: "skipped",
        skipReason: "no chromium",
      },
      { file: "test/keystone/replay-player.keystone.test.ts", state: "passed" },
      { file: "test/keystone/android.keystone.test.ts", state: "skipped", skipReason: "no device" },
    ]);
    const rows = mustRunSkips(summary, MUST_RUN_KEYSTONES);
    expect(rows).toEqual([
      { file: "test/keystone/byob-hold.keystone.test.ts", count: 2, reasons: ["no chromium"] },
    ]);
    expect(formatMustRunFailure(rows)).toBe(
      [
        "keystone must-run: 1 file(s) skipped, failing the run",
        "  test/keystone/byob-hold.keystone.test.ts: 2 skipped, no chromium",
      ].join("\n"),
    );
  });

  it("finds nothing when every listed file ran", () => {
    const summary = summarizeSkips([
      { file: "test/keystone/byob-hold.keystone.test.ts", state: "passed" },
      { file: "test/keystone/android.keystone.test.ts", state: "skipped", skipReason: "no device" },
    ]);
    expect(mustRunSkips(summary, MUST_RUN_KEYSTONES)).toEqual([]);
  });

  it("reads the CI variable: unset, empty, 0 and false mean a local run", () => {
    expect(isCi({})).toBe(false);
    expect(isCi({ CI: "" })).toBe(false);
    expect(isCi({ CI: "0" })).toBe(false);
    expect(isCi({ CI: "false" })).toBe(false);
    expect(isCi({ CI: "true" })).toBe(true);
    expect(isCi({ CI: "woodpecker" })).toBe(true);
  });
});

const A = "test/keystone/a.keystone.test.ts";
const B = "test/keystone/b.keystone.test.ts";
const C = "test/keystone/c.keystone.test.ts";

describe("keystone file times", () => {
  it("adds the five module durations into one wall time", () => {
    expect(
      moduleWallMs({
        environmentSetupDuration: 1,
        prepareDuration: 2,
        setupDuration: 3,
        collectDuration: 4,
        duration: 5,
      }),
    ).toBe(15);
  });

  it("sums times by file, slowest first, ties by path", () => {
    const sorted = aggregateFileTimes([
      { file: C, ms: 3500 },
      { file: B, ms: 3000 },
      { file: A, ms: 1000 },
      { file: A, ms: 2500 },
    ]);
    expect(sorted).toEqual([
      { file: A, ms: 3500 },
      { file: C, ms: 3500 },
      { file: B, ms: 3000 },
    ]);
    expect(shardTotalMs(sorted)).toBe(10_000);
    expect(slowestFiles(sorted, 2).map((t) => t.file)).toEqual([A, C]);
    expect(slowestFiles(sorted, 10)).toHaveLength(3);
    expect(slowestFiles(sorted, 0)).toEqual([]);
  });

  it("prints one keystone-time line per slow file and the shard total", () => {
    const sorted = aggregateFileTimes([
      { file: A, ms: 3500 },
      { file: C, ms: 3449 },
      { file: B, ms: 3000 },
    ]);
    expect(formatTimeTable(sorted, 2)).toBe(
      [`keystone-time: 3.5s ${A}`, `keystone-time: 3.4s ${C}`, "keystone-shard-total: 9.9s"].join(
        "\n",
      ),
    );
    expect(formatTimeTable([], 10)).toBe("keystone-shard-total: 0.0s");
  });
});

describe("keystone time budgets", () => {
  const D = "test/keystone/d.keystone.test.ts";
  const times = [
    { file: A, ms: 200_000 },
    { file: B, ms: 190_000 },
    { file: C, ms: 95_000 },
    { file: D, ms: 90_000 },
  ];
  const target = { fileS: 90, shardS: 360 };
  const ceiling = { fileS: 180, shardS: 600 };
  const allow = { [A]: "drives three engines in turn" };

  it("warns for every file and the shard over the target; a time at the limit passes", () => {
    const over = budgetBreaches(times, target);
    expect(over).toEqual({ files: times.slice(0, 3), shardMs: 575_000 });
    expect(formatOverTarget(over, target)).toEqual([
      `keystone-over-target: 200.0s ${A}, file target 90s`,
      `keystone-over-target: 190.0s ${B}, file target 90s`,
      `keystone-over-target: 95.0s ${C}, file target 90s`,
      "keystone-over-target: 575.0s shard total, shard target 360s",
    ]);
    expect(formatOverTarget({ files: [] }, target)).toEqual([]);
  });

  it("fails a file over the file ceiling unless allow-listed", () => {
    const breaches = budgetBreaches(times, ceiling, allow);
    expect(breaches).toEqual({ files: [{ file: B, ms: 190_000 }] });
    expect(hasBreach(breaches)).toBe(true);
  });

  it("fails the shard total over the shard ceiling, allow-listed files included", () => {
    const over = budgetBreaches(times, { fileS: 300, shardS: 500 }, allow);
    expect(over).toEqual({ files: [], shardMs: 575_000 });
    expect(hasBreach(over)).toBe(true);
    const atCeiling = budgetBreaches(times, { fileS: 300, shardS: 575 }, allow);
    expect(atCeiling).toEqual({ files: [] });
    expect(hasBreach(atCeiling)).toBe(false);
  });

  it("names each offender over the ceiling and says how to allow-list a slow file", () => {
    expect(
      formatCeilingFailure({ files: [{ file: B, ms: 190_000 }], shardMs: 700_000 }, ceiling),
    ).toBe(
      [
        "keystone budget: over the ceiling, failing the run",
        `  ${B}: 190.0s, file ceiling 180s`,
        "  shard total: 700.0s, shard ceiling 600s",
        "  a file known to be slow goes in KEYSTONE_SLOW_ALLOW in test/keystone/duration-budget.ts with the reason it is slow",
      ].join("\n"),
    );
    expect(formatCeilingFailure({ files: [], shardMs: 700_000 }, ceiling)).not.toContain(
      "KEYSTONE_SLOW_ALLOW",
    );
  });

  it("reads both tiers from the environment, falling back to the defaults", () => {
    expect(budgetsFromEnv({})).toEqual({
      target: { fileS: KEYSTONE_FILE_TARGET_S, shardS: KEYSTONE_SHARD_TARGET_S },
      ceiling: { fileS: KEYSTONE_FILE_CEILING_S, shardS: KEYSTONE_SHARD_CEILING_S },
    });
    expect(budgetsFromEnv({ [FILE_TARGET_ENV]: "45", [SHARD_CEILING_ENV]: " " })).toEqual({
      target: { fileS: 45, shardS: KEYSTONE_SHARD_TARGET_S },
      ceiling: { fileS: KEYSTONE_FILE_CEILING_S, shardS: KEYSTONE_SHARD_CEILING_S },
    });
    for (const name of [FILE_TARGET_ENV, FILE_CEILING_ENV, SHARD_TARGET_ENV, SHARD_CEILING_ENV]) {
      for (const bad of ["0", "-1", "abc", "Infinity"]) {
        expect(() => budgetsFromEnv({ [name]: bad })).toThrow(
          `${name} must be a positive number of seconds, got "${bad}"`,
        );
      }
    }
  });

  it("rejects a target above its ceiling and accepts a target equal to it", () => {
    expect(() => budgetsFromEnv({ [FILE_TARGET_ENV]: "200" })).toThrow(
      "file target 200s is above file ceiling 180s",
    );
    expect(() => budgetsFromEnv({ [SHARD_CEILING_ENV]: "300" })).toThrow(
      "shard target 360s is above shard ceiling 300s",
    );
    expect(budgetsFromEnv({ [FILE_TARGET_ENV]: "180" }).target.fileS).toBe(180);
  });

  it("allow-lists only keystone files that exist, each with a reason", () => {
    for (const [path, reason] of Object.entries(KEYSTONE_SLOW_ALLOW)) {
      expect(() => readCachedFile(join(__dirname, "..", "..", path)), path).not.toThrow();
      expect(path).toMatch(/^test\/keystone\/.+\.keystone\.test\.ts$/);
      expect(reason.trim(), path).not.toBe("");
    }
  });
});
