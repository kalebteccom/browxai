// Prints one summary after a keystone run: how many keystones ran, how many
// skipped, and per skipped file the reason its gate gave (keystone-gate.ts).
// The default reporter shows a skipped file as one `↓` line among the passes;
// this puts the count and the reasons where a reader of the CI log looks last.
//
//   keystone: <run> run, <skipped> skipped
//     skipped <n>  test/keystone/<file>: <reason>
//
// One shard prints the summary of its own slice.
//
// With the CI environment variable set it also fails the run when a file listed
// in must-run.ts skipped a test, and names the file and its reason. Without CI
// it only reports. A missing Playwright browser already fails through its gate
// (BROWX_REQUIRE_BROWSER=1); this covers any other way a listed file skips.

import type { Reporter, TestModule, Vitest } from "vitest/node";

// Loads the `skipReason` field onto vitest's TaskMeta.
import type {} from "./keystone-gate.js";
import { MUST_RUN_KEYSTONES } from "./must-run.js";

export interface SkipRow {
  file: string;
  count: number;
  reasons: string[];
}

export interface SkipSummary {
  run: number;
  skipped: number;
  rows: SkipRow[];
}

/** A test as the summary sees it: its file, its end state and its skip reason. */
export interface TestOutcome {
  file: string;
  state: string;
  skipReason?: string;
}

export const NO_REASON = "no reason given";

export function summarizeSkips(outcomes: Iterable<TestOutcome>): SkipSummary {
  let run = 0;
  let skipped = 0;
  const byFile = new Map<string, { count: number; reasons: Set<string> }>();
  for (const o of outcomes) {
    if (o.state !== "skipped") {
      run++;
      continue;
    }
    skipped++;
    const row = byFile.get(o.file) ?? { count: 0, reasons: new Set<string>() };
    row.count++;
    row.reasons.add(o.skipReason ?? NO_REASON);
    byFile.set(o.file, row);
  }
  const rows = [...byFile]
    .map(([file, r]) => ({ file, count: r.count, reasons: [...r.reasons].sort() }))
    .sort((a, b) => a.file.localeCompare(b.file));
  return { run, skipped, rows };
}

export function formatSkipSummary(s: SkipSummary): string {
  const lines = [`keystone: ${s.run} run, ${s.skipped} skipped`];
  const width = String(Math.max(0, ...s.rows.map((r) => r.count))).length;
  for (const r of s.rows) {
    lines.push(`  skipped ${String(r.count).padStart(width)}  ${r.file}: ${r.reasons.join("; ")}`);
  }
  return lines.join("\n");
}

/** Whether the environment says this is a CI run: `CI` set to anything but "", "0" or "false". */
export function isCi(env: NodeJS.ProcessEnv): boolean {
  const v = env.CI;
  return v !== undefined && v !== "" && v !== "0" && v !== "false";
}

/** The skipped files of this run that are on the must-run list. */
export function mustRunSkips(s: SkipSummary, mustRun: Iterable<string>): SkipRow[] {
  const listed = new Set(mustRun);
  return s.rows.filter((r) => listed.has(r.file));
}

export function formatMustRunFailure(rows: SkipRow[]): string {
  const lines = [`keystone must-run: ${rows.length} file(s) skipped, failing the run`];
  for (const r of rows) lines.push(`  ${r.file}: ${r.count} skipped, ${r.reasons.join("; ")}`);
  return lines.join("\n");
}

function* outcomes(modules: ReadonlyArray<TestModule>): Generator<TestOutcome> {
  for (const m of modules) {
    for (const t of m.children.allTests()) {
      yield { file: m.relativeModuleId, state: t.result().state, skipReason: t.meta().skipReason };
    }
  }
}

export default class SkipReporter implements Reporter {
  private vitest?: Vitest;

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    const summary = summarizeSkips(outcomes(modules));
    const lines = [formatSkipSummary(summary)];
    const barred = isCi(process.env) ? mustRunSkips(summary, MUST_RUN_KEYSTONES) : [];
    if (barred.length > 0) {
      lines.push(formatMustRunFailure(barred));
      process.exitCode = 1;
    }
    const text = lines.join("\n");
    if (this.vitest) this.vitest.logger.log(`\n${text}`);
    else console.log(`\n${text}`);
  }
}
