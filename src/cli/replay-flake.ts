// `browxai replay flake <archive-a> <archive-b> [<archive-c> ...]`: offline
// multi-run flake classification across 2+ `.browx` replay archives without
// launching a browser or daemon (RFC 0007 P5).

import { printableJson, printableLine } from "../util/terminal-text.js";
import { resolve } from "node:path";
import {
  classifyArchiveObservations,
  extractArchiveFlakeObservation,
  MAX_FLAKE_RUNS,
  MIN_FLAKE_RUNS,
  type ArchiveFlakeObservation,
  type ReplayArchiveFlakeReport,
} from "../replay/reexecute-flake.js";
import { MAX_ARCHIVE_BYTES, readArchiveSafe, type ReplayIoDeps } from "./replay-diff.js";

export const REPLAY_FLAKE_USAGE =
  "usage: browxai replay flake <archive-a> <archive-b> [<archive-c> ...] [flags]\n" +
  "  Classify flakiness across 2 or more .browx replay archives offline\n" +
  "  without launching a browser or daemon.\n\n" +
  "  <archive-...>      paths to 2..20 .browx replay archives (first is baseline)\n" +
  "  --json             print a structured JSON flake report on stdout\n" +
  "  --fail-on-flake    exit 1 if any flaky divergence is detected across runs\n" +
  "  --help, -h         print this usage text and exit 0\n\n" +
  "  Exit codes: 0 classification completed (and deterministic if --fail-on-flake),\n" +
  "              1 read/integrity failure or flake detected under --fail-on-flake,\n" +
  "              2 usage error (fewer than 2 or more than 20 archives, unknown flag).\n";

export interface ReplayFlakeDeps extends ReplayIoDeps {
  readonly maxArchiveBytes?: number;
}

export interface ReplayFlakeCliArgs {
  readonly paths: readonly string[];
  readonly json: boolean;
  readonly failOnFlake: boolean;
}

export type ParseReplayFlakeArgsResult =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly value: ReplayFlakeCliArgs }
  | { readonly ok: false; readonly message: string };

export interface ReplayFlakeCliReport extends ReplayArchiveFlakeReport {
  readonly ok: boolean;
  readonly failOnFlake: boolean;
  readonly paths: readonly string[];
  readonly code?: "flake";
  readonly error?: string;
}

/** Parse argv tokens after `replay flake`. Pure; exported for unit tests. */
export function parseReplayFlakeArgs(rest: readonly string[]): ParseReplayFlakeArgsResult {
  const ddIdx = rest.indexOf("--");
  const flagSlice = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
  if (flagSlice.some((arg) => arg === "--help" || arg === "-h")) return { ok: true, help: true };
  const paths: string[] = [];
  let json = false;
  let failOnFlake = false;
  let afterDoubleDash = false;

  for (const arg of rest) {
    if (!afterDoubleDash) {
      if (arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (arg === "--json") {
        json = true;
        continue;
      }
      if (arg === "--fail-on-flake") {
        failOnFlake = true;
        continue;
      }
      if (arg.startsWith("-")) return { ok: false, message: `unknown flag "${arg}"` };
    }
    if (arg.trim() === "") {
      return { ok: false, message: "archive path must be non-empty" };
    }
    paths.push(arg);
  }

  if (paths.length < MIN_FLAKE_RUNS) {
    return {
      ok: false,
      message: `at least ${MIN_FLAKE_RUNS} .browx archives are required (got ${paths.length})`,
    };
  }
  if (paths.length > MAX_FLAKE_RUNS) {
    return {
      ok: false,
      message: `at most ${MAX_FLAKE_RUNS} .browx archives are supported per check (got ${paths.length})`,
    };
  }
  return { ok: true, help: false, value: { paths, json, failOnFlake } };
}

function formatHumanFlakeReport(report: ReplayArchiveFlakeReport): string {
  const { runs, summary, flakyFindings, runComparisons } = report;
  const baselineLabel = runs[0]?.path ?? runs[0]?.sessionId ?? "run #0";
  const lines: string[] = [
    `Runs analyzed: ${report.runsAnalyzed} (baseline: ${baselineLabel})`,
    ...runs.map(
      (run) =>
        `  #${run.runIndex}: ${run.path ?? run.sessionId} (${run.sessionId}, tier=${run.tier}, engine=${run.engine}, events=${run.eventCount})`,
    ),
    `Classification: ${report.classification} (matching=${summary.matchingRuns}/${summary.runsAnalyzed}, diverging=${summary.divergingRuns}, totalDivergences=${summary.totalDivergences})`,
  ];

  if (flakyFindings.length > 0) {
    lines.push(
      `Flaky findings (${flakyFindings.length}):`,
      ...flakyFindings.map((f) => {
        const slot = f.index !== undefined ? `#${f.index}` : "";
        const runList = f.affectedRuns.map((idx) => `#${idx}`).join(", ");
        return `  - [${f.category}/${f.kind}${slot}] runs=[${runList}] (x${f.occurrences}): ${f.sampleDetail}`;
      }),
    );
  }

  const diverging = runComparisons.filter((rc) => !rc.deterministic);
  if (diverging.length > 0) {
    lines.push("Per-run divergences:");
    for (const rc of diverging) {
      const pathLabel = runs[rc.runIndex]?.path ?? `run #${rc.runIndex}`;
      lines.push(`  Run #${rc.runIndex} (${pathLabel}): ${rc.divergences.length} divergence(s)`);
      for (const d of rc.divergences) {
        lines.push(`    - [${d.category}/${d.kind}] ${d.detail}`);
      }
    }
  }

  return lines.map(printableLine).join("\n") + "\n";
}

function emitReadFailure(
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  runIndex: number,
  path: string,
  code: "read-error" | "integrity-error",
  error: string,
): number {
  if (json) {
    stdout(printableJson({ ok: false, code, runIndex, path, error }) + "\n");
    return 1;
  }
  stderr(
    `browxai replay flake: run #${runIndex} (${printableLine(path)}): ${printableLine(error)}\n`,
  );
  return 1;
}

/** CLI handler for `browxai replay flake`. Returns process exit code. */
export async function runReplayFlakeCli(
  rest: string[],
  deps: ReplayFlakeDeps = {},
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));
  const maxArchiveBytes = deps.maxArchiveBytes ?? MAX_ARCHIVE_BYTES;

  const parsed = parseReplayFlakeArgs(rest);
  if (!parsed.ok) {
    stderr(`browxai replay flake: ${printableLine(parsed.message)}\n${REPLAY_FLAKE_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    stdout(REPLAY_FLAKE_USAGE);
    return 0;
  }

  const args = parsed.value;
  const seenResolved = new Map<string, string>();
  for (const rawPath of args.paths) {
    const resolvedPath = resolve(cwd, rawPath);
    const prior = seenResolved.get(resolvedPath);
    if (prior !== undefined) {
      stderr(
        `browxai replay flake: duplicate archive path "${printableLine(rawPath)}" (same resolved path as "${printableLine(prior)}"); pass distinct run archives\n${REPLAY_FLAKE_USAGE}`,
      );
      return 2;
    }
    seenResolved.set(resolvedPath, rawPath);
  }

  // Read archives one by one and retain only compact observations so raw
  // assets, screenshots, and video buffers can be reclaimed immediately.
  const observations: ArchiveFlakeObservation[] = [];
  for (let i = 0; i < args.paths.length; i++) {
    const rawPath = args.paths[i]!;
    const loaded = await readArchiveSafe(rawPath, cwd, maxArchiveBytes);
    if (!loaded.ok) {
      return emitReadFailure(args.json, stdout, stderr, i, rawPath, loaded.code, loaded.error);
    }
    observations.push(extractArchiveFlakeObservation(loaded.artifact, i, rawPath));
  }

  const report = classifyArchiveObservations(observations);
  const failed = args.failOnFlake && report.flaky;
  const flakeError =
    `Flaky replay detected across ${report.runsAnalyzed} run(s) ` +
    `(${report.summary.divergingRuns} diverging run(s), ${report.summary.totalDivergences} divergence(s)).`;

  const cliReport: ReplayFlakeCliReport = {
    ok: !failed,
    failOnFlake: args.failOnFlake,
    paths: args.paths,
    ...report,
    ...(failed ? { code: "flake" as const, error: flakeError } : {}),
  };

  if (args.json) {
    stdout(printableJson(cliReport) + "\n");
    return failed ? 1 : 0;
  }

  stdout(formatHumanFlakeReport(report));
  if (failed) {
    stderr(`browxai replay flake: ${printableLine(flakeError)}\n`);
    return 1;
  }
  return 0;
}
