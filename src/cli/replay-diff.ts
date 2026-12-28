// `browxai replay diff <baseline.browx> <candidate.browx>`: offline comparison
// of two .browx replay archives without launching a browser or daemon.
// Also exports the shared safe archive reader (`readArchiveSafe`) reused by
// `browxai replay <archive.browx>`.

import { printableJson, printableLine } from "../util/terminal-text.js";
import { lstatSync, type Stats } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { diffReplayArchives, type ReplayArchiveDiffReport } from "../replay/archive-diff.js";
import { ArtifactIntegrityError, readArtifact, type ReplayArtifact } from "../replay/artifact.js";
import type { ReplayManifest } from "../replay/schema.js";

export const REPLAY_DIFF_USAGE =
  "usage: browxai replay diff <baseline.browx> <candidate.browx> [flags]\n" +
  "  Compare two .browx replay archives offline without launching a browser\n" +
  "  or daemon.\n\n" +
  "  <baseline.browx>        path to the baseline .browx replay archive\n" +
  "  <candidate.browx>       path to the candidate .browx replay archive\n" +
  "  --json                  print a structured JSON diff report on stdout\n" +
  "  --fail-on-divergence    exit 1 if behavioral divergences are detected\n" +
  "  --help, -h              print this usage text and exit 0\n\n" +
  "  Exit codes: 0 diff completed (and deterministic if --fail-on-divergence),\n" +
  "              1 read/integrity failure or divergence under --fail-on-divergence,\n" +
  "              2 usage error.\n";

export interface ReplayIoDeps {
  readonly cwd?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
}

export interface ReplayDiffCliArgs {
  readonly baselinePath: string;
  readonly candidatePath: string;
  readonly json: boolean;
  readonly failOnDivergence: boolean;
}

export type ParseReplayDiffArgsResult =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly value: ReplayDiffCliArgs }
  | { readonly ok: false; readonly message: string };

export type ArchiveReadResult =
  | { readonly ok: true; readonly artifact: ReplayArtifact }
  | { readonly ok: false; readonly code: "read-error" | "integrity-error"; readonly error: string };

export interface ReplayDiffCliReport extends ReplayArchiveDiffReport {
  readonly ok: boolean;
  readonly failOnDivergence: boolean;
  readonly baselinePath: string;
  readonly candidatePath: string;
  readonly code?: "divergence";
  readonly error?: string;
}

export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

const VALID_TIERS = new Set<string>(["actions", "replay", "reexecutable"]);
const VALID_TRUNCATION_REASONS = new Set<string>(["size-cap", "event-cap", "backpressure"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export function isValidManifest(m: unknown): m is ReplayManifest {
  if (!isPlainObject(m)) return false;
  if (
    !isFiniteNum(m.schemaVersion) ||
    typeof m.sessionId !== "string" ||
    !m.sessionId ||
    typeof m.browxaiVersion !== "string" ||
    typeof m.tier !== "string" ||
    !VALID_TIERS.has(m.tier) ||
    typeof m.engine !== "string" ||
    !m.engine ||
    !isFiniteNum(m.clockOrigin) ||
    typeof m.eventsDigest !== "string" ||
    !m.eventsDigest
  )
    return false;
  if (
    m.viewport !== undefined &&
    (!isPlainObject(m.viewport) ||
      !isFiniteNum(m.viewport.width) ||
      !isFiniteNum(m.viewport.height))
  ) {
    return false;
  }
  if (
    m.truncated !== undefined &&
    (!isPlainObject(m.truncated) ||
      typeof m.truncated.reason !== "string" ||
      !VALID_TRUNCATION_REASONS.has(m.truncated.reason) ||
      !isFiniteNum(m.truncated.at) ||
      !isFiniteNum(m.truncated.droppedEvents))
  )
    return false;
  return true;
}

export function isIntegrityFailure(err: unknown): boolean {
  if (
    err instanceof ArtifactIntegrityError ||
    err instanceof SyntaxError ||
    err instanceof TypeError ||
    err instanceof RangeError
  ) {
    return true;
  }
  const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
  return typeof code === "string" && code.startsWith("Z_");
}

/** Safely read and verify a `.browx` archive from a regular non-symlink path. */
export async function readArchiveSafe(
  rawPath: string,
  cwd: string,
  maxBytes: number = MAX_ARCHIVE_BYTES,
): Promise<ArchiveReadResult> {
  if (rawPath.includes("\0")) {
    return { ok: false, code: "read-error", error: "invalid archive path containing null byte" };
  }
  const absPath = resolve(cwd, rawPath);
  let stats: Stats;
  try {
    stats = lstatSync(absPath);
  } catch (err) {
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    return {
      ok: false,
      code: "read-error",
      error: `could not read "${rawPath}"${code !== undefined ? ` (${code})` : ""}`,
    };
  }
  if (stats.isSymbolicLink()) {
    return { ok: false, code: "read-error", error: `refusing to read symlink "${rawPath}"` };
  }
  if (!stats.isFile()) {
    return { ok: false, code: "read-error", error: `"${rawPath}" is not a regular file` };
  }
  if (stats.size > maxBytes) {
    return {
      ok: false,
      code: "read-error",
      error: `"${rawPath}" exceeds archive size limit (${stats.size} > ${maxBytes} bytes)`,
    };
  }
  try {
    const artifact = await readArtifact(dirname(absPath), basename(absPath));
    if (!isValidManifest(artifact.manifest)) {
      return {
        ok: false,
        code: "integrity-error",
        error: `${rawPath}: manifest.json is invalid or missing required fields`,
      };
    }
    return { ok: true, artifact };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: isIntegrityFailure(err) ? "integrity-error" : "read-error",
      error: message,
    };
  }
}

/** Parse argv tokens after `replay diff`. Pure; exported for unit tests. */
export function parseReplayDiffArgs(rest: readonly string[]): ParseReplayDiffArgsResult {
  const ddIdx = rest.indexOf("--");
  const flagSlice = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
  if (flagSlice.some((arg) => arg === "--help" || arg === "-h")) return { ok: true, help: true };
  let baselinePath: string | undefined;
  let candidatePath: string | undefined;
  let json = false;
  let failOnDivergence = false;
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
      if (arg === "--fail-on-divergence") {
        failOnDivergence = true;
        continue;
      }
      if (arg.startsWith("-")) return { ok: false, message: `unknown flag "${arg}"` };
    }
    if (arg.trim() === "") return { ok: false, message: "archive path must be non-empty" };
    if (baselinePath === undefined) baselinePath = arg;
    else if (candidatePath === undefined) candidatePath = arg;
    else return { ok: false, message: `unexpected extra argument "${arg}"` };
  }
  if (!baselinePath) {
    return { ok: false, message: "missing <baseline.browx> and <candidate.browx> input paths" };
  }
  if (!candidatePath) return { ok: false, message: "missing <candidate.browx> input path" };
  return { ok: true, help: false, value: { baselinePath, candidatePath, json, failOnDivergence } };
}

function formatHumanDiffReport(
  baselinePath: string,
  candidatePath: string,
  report: ReplayArchiveDiffReport,
): string {
  const { baseline, candidate, metadataDiff, inputDiff, diff } = report;
  const lines: string[] = [
    `Baseline:  ${baselinePath} (${baseline.sessionId}, tier=${baseline.tier}, engine=${baseline.engine}, events=${baseline.eventCount})`,
    `Candidate: ${candidatePath} (${candidate.sessionId}, tier=${candidate.tier}, engine=${candidate.engine}, events=${candidate.eventCount})`,
    `Result: deterministic=${report.deterministic ? "yes" : "no"}, identical=${report.identical ? "yes" : "no"}`,
    `Checked: actions=${diff.summary.actionsChecked}, assertions=${diff.summary.assertsChecked}, network=${diff.summary.networkChecked}, divergences=${diff.summary.divergenceCount}, metadataDiffs=${metadataDiff.length}, inputDiffs=${inputDiff.length}`,
  ];
  if (metadataDiff.length > 0) {
    lines.push(
      `Metadata differences (${metadataDiff.length}):`,
      ...metadataDiff.map((m) => `  - [${m.field}] ${m.detail}`),
    );
  }
  if (inputDiff.length > 0) {
    lines.push(
      `Input differences (${inputDiff.length}):`,
      ...inputDiff.map((i) => `  - [${i.kind}] ${i.detail}`),
    );
  }
  if (diff.divergences.length > 0) {
    lines.push(
      `Behavioral divergences (${diff.divergences.length}):`,
      ...diff.divergences.map((d) => `  - [${d.category}/${d.kind}] ${d.detail}`),
    );
  }
  return lines.map(printableLine).join("\n") + "\n";
}

function emitReadFailure(
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  which: "baseline" | "candidate",
  path: string,
  code: "read-error" | "integrity-error",
  error: string,
): number {
  if (json) {
    stdout(printableJson({ ok: false, code, which, path, error }) + "\n");
    return 1;
  }
  stderr(`browxai replay diff: ${which}: ${printableLine(error)}\n`);
  return 1;
}

/** CLI handler for `browxai replay diff`. Returns process exit code. */
export async function runReplayDiffCli(rest: string[], deps: ReplayIoDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));

  const parsed = parseReplayDiffArgs(rest);
  if (!parsed.ok) {
    stderr(`browxai replay diff: ${printableLine(parsed.message)}\n${REPLAY_DIFF_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    stdout(REPLAY_DIFF_USAGE);
    return 0;
  }

  const args = parsed.value;
  const loadedBase = await readArchiveSafe(args.baselinePath, cwd);
  if (!loadedBase.ok) {
    return emitReadFailure(
      args.json,
      stdout,
      stderr,
      "baseline",
      args.baselinePath,
      loadedBase.code,
      loadedBase.error,
    );
  }
  const loadedCand = await readArchiveSafe(args.candidatePath, cwd);
  if (!loadedCand.ok) {
    return emitReadFailure(
      args.json,
      stdout,
      stderr,
      "candidate",
      args.candidatePath,
      loadedCand.code,
      loadedCand.error,
    );
  }

  const report = diffReplayArchives(loadedBase.artifact, loadedCand.artifact);
  const failed = args.failOnDivergence && !report.deterministic;
  const divergenceError = `Archives diverged (${report.diff.summary.divergenceCount} divergence(s)).`;
  const cliReport: ReplayDiffCliReport = {
    ok: !failed,
    failOnDivergence: args.failOnDivergence,
    baselinePath: args.baselinePath,
    candidatePath: args.candidatePath,
    ...report,
    ...(failed ? { code: "divergence" as const, error: divergenceError } : {}),
  };

  if (args.json) {
    stdout(printableJson(cliReport) + "\n");
    return failed ? 1 : 0;
  }

  stdout(formatHumanDiffReport(args.baselinePath, args.candidatePath, report));
  if (failed) {
    stderr(`browxai replay diff: ${printableLine(divergenceError)}\n`);
    return 1;
  }
  return 0;
}
