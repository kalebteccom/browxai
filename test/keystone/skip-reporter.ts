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
//
// After the skip summary it prints the slowest files of the shard and the sum
// of all its file times, one greppable line each:
//
//   keystone-time: <seconds>s test/keystone/<file>
//   keystone-shard-total: <seconds>s
//
// With CI set it checks the budgets in duration-budget.ts: a file or the shard
// total over its target prints a `keystone-over-target:` line, and one over its
// ceiling fails the run and names the offender.

import type { ModuleDiagnostic, Reporter, TestModule, Vitest } from "vitest/node";

// Loads the `skipReason` field onto vitest's TaskMeta.
import type {} from "./keystone-gate.js";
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
} from "./duration-budget.js";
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

/** How many of the slowest files the time table prints. */
export const SLOWEST_COUNT = 10;

/** One keystone file and its wall time in milliseconds. */
export interface FileTime {
  file: string;
  ms: number;
}

/** The parts of vitest's module diagnostic that add up to the file's wall time. */
export type ModuleTimes = Pick<
  ModuleDiagnostic,
  "environmentSetupDuration" | "prepareDuration" | "setupDuration" | "collectDuration" | "duration"
>;

/** A file's wall time: environment setup, prepare, setup files, collection, then
 *  tests and hooks. Vitest measures the five one after another, so they add up. */
export function moduleWallMs(d: ModuleTimes): number {
  return (
    d.environmentSetupDuration +
    d.prepareDuration +
    d.setupDuration +
    d.collectDuration +
    d.duration
  );
}

/** Sums the times by file, slowest first, ties by path. */
export function aggregateFileTimes(times: Iterable<FileTime>): FileTime[] {
  const byFile = new Map<string, number>();
  for (const t of times) byFile.set(t.file, (byFile.get(t.file) ?? 0) + t.ms);
  return [...byFile]
    .map(([file, ms]) => ({ file, ms }))
    .sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
}

export function shardTotalMs(times: ReadonlyArray<FileTime>): number {
  return times.reduce((sum, t) => sum + t.ms, 0);
}

/** The first `n` of a list that aggregateFileTimes already sorted. */
export function slowestFiles(sorted: ReadonlyArray<FileTime>, n: number): FileTime[] {
  return sorted.slice(0, Math.max(0, n));
}

export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatTimeTable(sorted: ReadonlyArray<FileTime>, n: number): string {
  const lines = slowestFiles(sorted, n).map(
    (t) => `keystone-time: ${formatSeconds(t.ms)} ${t.file}`,
  );
  lines.push(`keystone-shard-total: ${formatSeconds(shardTotalMs(sorted))}`);
  return lines.join("\n");
}

/** One tier of the budgets, in seconds. */
export interface Limits {
  fileS: number;
  shardS: number;
}

export interface Budgets {
  target: Limits;
  ceiling: Limits;
}

export interface BudgetBreaches {
  files: FileTime[];
  shardMs?: number;
}

/** The files over the file limit that the allow-list does not name, and the
 *  shard total when it is over the shard limit. A time equal to a limit passes. */
export function budgetBreaches(
  sorted: ReadonlyArray<FileTime>,
  limits: Limits,
  allow: Readonly<Record<string, string>> = {},
): BudgetBreaches {
  const files = sorted.filter((t) => t.ms > limits.fileS * 1000 && !Object.hasOwn(allow, t.file));
  const total = shardTotalMs(sorted);
  return total > limits.shardS * 1000 ? { files, shardMs: total } : { files };
}

export function hasBreach(b: BudgetBreaches): boolean {
  return b.files.length > 0 || b.shardMs !== undefined;
}

/** One `keystone-over-target:` line per file and for the shard total over the target. */
export function formatOverTarget(b: BudgetBreaches, target: Limits): string[] {
  const lines = b.files.map(
    (t) => `keystone-over-target: ${formatSeconds(t.ms)} ${t.file}, file target ${target.fileS}s`,
  );
  if (b.shardMs !== undefined) {
    lines.push(
      `keystone-over-target: ${formatSeconds(b.shardMs)} shard total, shard target ${target.shardS}s`,
    );
  }
  return lines;
}

export function formatCeilingFailure(b: BudgetBreaches, ceiling: Limits): string {
  const lines = ["keystone budget: over the ceiling, failing the run"];
  for (const t of b.files) {
    lines.push(`  ${t.file}: ${formatSeconds(t.ms)}, file ceiling ${ceiling.fileS}s`);
  }
  if (b.shardMs !== undefined) {
    lines.push(`  shard total: ${formatSeconds(b.shardMs)}, shard ceiling ${ceiling.shardS}s`);
  }
  if (b.files.length > 0) {
    lines.push(
      "  a file known to be slow goes in KEYSTONE_SLOW_ALLOW in test/keystone/duration-budget.ts with the reason it is slow",
    );
  }
  return lines.join("\n");
}

/** One budget from the environment: a positive number of seconds, or the default when unset or empty. */
export function budgetFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number of seconds, got "${raw}"`);
  }
  return value;
}

/** Both tiers from the environment and the defaults. Throws on a bad value or a
 *  target above its ceiling. */
export function budgetsFromEnv(env: NodeJS.ProcessEnv): Budgets {
  const budgets = {
    target: {
      fileS: budgetFromEnv(env, FILE_TARGET_ENV, KEYSTONE_FILE_TARGET_S),
      shardS: budgetFromEnv(env, SHARD_TARGET_ENV, KEYSTONE_SHARD_TARGET_S),
    },
    ceiling: {
      fileS: budgetFromEnv(env, FILE_CEILING_ENV, KEYSTONE_FILE_CEILING_S),
      shardS: budgetFromEnv(env, SHARD_CEILING_ENV, KEYSTONE_SHARD_CEILING_S),
    },
  };
  if (budgets.target.fileS > budgets.ceiling.fileS) {
    throw new Error(
      `file target ${budgets.target.fileS}s is above file ceiling ${budgets.ceiling.fileS}s`,
    );
  }
  if (budgets.target.shardS > budgets.ceiling.shardS) {
    throw new Error(
      `shard target ${budgets.target.shardS}s is above shard ceiling ${budgets.ceiling.shardS}s`,
    );
  }
  return budgets;
}

function* outcomes(modules: ReadonlyArray<TestModule>): Generator<TestOutcome> {
  for (const m of modules) {
    for (const t of m.children.allTests()) {
      yield { file: m.relativeModuleId, state: t.result().state, skipReason: t.meta().skipReason };
    }
  }
}

function* fileTimes(modules: ReadonlyArray<TestModule>): Generator<FileTime> {
  for (const m of modules) yield { file: m.relativeModuleId, ms: moduleWallMs(m.diagnostic()) };
}

export default class SkipReporter implements Reporter {
  private vitest?: Vitest;

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  /** The over-target lines, then the failure text when a ceiling is crossed or
   *  a budget is invalid. `failed` says whether the run fails. */
  private budgetLines(times: ReadonlyArray<FileTime>): { lines: string[]; failed: boolean } {
    let budgets: Budgets;
    try {
      budgets = budgetsFromEnv(process.env);
    } catch (e) {
      return {
        lines: [`keystone budget: ${(e as Error).message}, failing the run`],
        failed: true,
      };
    }
    const lines = formatOverTarget(budgetBreaches(times, budgets.target), budgets.target);
    const over = budgetBreaches(times, budgets.ceiling, KEYSTONE_SLOW_ALLOW);
    if (!hasBreach(over)) return { lines, failed: false };
    lines.push(formatCeilingFailure(over, budgets.ceiling));
    return { lines, failed: true };
  }

  onTestRunEnd(modules: ReadonlyArray<TestModule>): void {
    const summary = summarizeSkips(outcomes(modules));
    const lines = [formatSkipSummary(summary)];
    const barred = isCi(process.env) ? mustRunSkips(summary, MUST_RUN_KEYSTONES) : [];
    if (barred.length > 0) {
      lines.push(formatMustRunFailure(barred));
      process.exitCode = 1;
    }
    const times = aggregateFileTimes(fileTimes(modules));
    lines.push(formatTimeTable(times, SLOWEST_COUNT));
    if (isCi(process.env)) {
      const budget = this.budgetLines(times);
      lines.push(...budget.lines);
      if (budget.failed) process.exitCode = 1;
    }
    const text = lines.join("\n");
    if (this.vitest) this.vitest.logger.log(`\n${text}`);
    else console.log(`\n${text}`);
  }
}
