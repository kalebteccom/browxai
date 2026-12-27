// `browxai replay <archive.browx>`: offline .browx archive inspection and
// RFC 0007 Tier (b) re-execution readiness check without launching a browser
// or connecting to a daemon.
//
// Exit codes: 0 valid (and ready when --require-reexecutable is set, or
// --help/-h), 1 read/integrity failure or failed --require-reexecutable,
// 2 usage error.

import { printableJson, printableLine } from "../util/terminal-text.js";
import type { ReplayArtifact } from "../replay/artifact.js";
import {
  buildReexecutionPlan,
  type ReexecutionPlan,
  type ReexecutionReadiness,
} from "../replay/reexecute-plan.js";
import type { CaptureTier, ReplayManifest } from "../replay/schema.js";
import { readArchiveSafe, runReplayDiffCli, type ReplayIoDeps } from "./replay-diff.js";
import { runReplayFlakeCli } from "./replay-flake.js";

export const REPLAY_USAGE =
  "usage: browxai replay <archive.browx> [flags]\n" +
  "       browxai replay diff <baseline.browx> <candidate.browx> [flags]\n" +
  "       browxai replay flake <archive-a> <archive-b> [<archive-c> ...] [flags]\n" +
  "  Inspect a .browx replay archive offline and check RFC 0007 Tier (b)\n" +
  "  re-execution readiness, diff two archives, or classify flakiness across\n" +
  "  2 or more archives without launching a browser.\n\n" +
  "  <archive.browx>          path to the .browx replay archive\n" +
  "  diff <a> <b>             compare baseline and candidate .browx archives\n" +
  "  flake <a> <b> [...]      classify flakiness across 2+ .browx archives\n" +
  "  --json                   print a structured JSON report on stdout\n" +
  "  --require-reexecutable   exit 1 unless the archive is ready for\n" +
  "                           Tier (b) re-execution\n" +
  "  --fail-on-divergence     (with diff) exit 1 if divergences are detected\n" +
  "  --fail-on-flake          (with flake) exit 1 if flakiness is detected\n" +
  "  --help, -h               print this usage text and exit 0\n\n" +
  "  Exit codes: 0 valid (and ready/deterministic when gated),\n" +
  "              1 read/integrity failure, not re-executable, divergence, or flake,\n" +
  "              2 usage error.\n";

export interface ReplayCliArgs {
  readonly archivePath: string;
  readonly json: boolean;
  readonly requireReexecutable: boolean;
}

export type ParseReplayArgsResult =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly value: ReplayCliArgs }
  | { readonly ok: false; readonly message: string };

export type ReplayCliDeps = ReplayIoDeps;

export interface ReplayArchiveMeta {
  readonly path: string;
  readonly integrityVerified: true;
  readonly eventsDigest: string;
  readonly schemaVersion: number;
  readonly sessionId: string;
  readonly browxaiVersion: string;
  readonly tier: CaptureTier;
  readonly engine: string;
  readonly clockOrigin: number;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly truncated?: ReplayManifest["truncated"];
}

export interface ReplayEventCounts {
  readonly total: number;
  readonly malformed: number;
  readonly byType: Readonly<Record<string, number>>;
  readonly assets: number;
  readonly screenshots: number;
  readonly hasVideo: boolean;
}

export interface ReplaySummaryCounts {
  readonly steps: number;
  readonly actions: {
    readonly total: number;
    readonly ok: number;
    readonly failed: number;
    readonly withRedactedArgs: number;
  };
  readonly assertions: { readonly total: number; readonly ok: number; readonly failed: number };
  readonly network: {
    readonly totalRequests: number;
    readonly routeQueues: number;
    readonly responses: number;
    readonly failed: number;
    readonly incomplete: number;
    readonly inlineBodies: number;
    readonly assetBodies: number;
    readonly redactedBodies: number;
    readonly missingBodies: number;
    readonly missingAssets: number;
    readonly serviceWorkerResponses: number;
  };
  readonly websockets: {
    readonly openCount: number;
    readonly frameCount: number;
    readonly sentFrames: number;
    readonly recvFrames: number;
    readonly sseFrames: number;
    readonly closeCount: number;
  };
  readonly console: {
    readonly total: number;
    readonly errors: number;
    readonly warnings: number;
    readonly byLevel: Readonly<Record<string, number>>;
  };
  readonly pageErrors: number;
}

export interface ReplayInspectReport {
  readonly ok: boolean;
  readonly archive: ReplayArchiveMeta;
  readonly events: ReplayEventCounts;
  readonly readiness: ReexecutionReadiness;
  readonly summary: ReplaySummaryCounts;
  readonly requireReexecutable: boolean;
  readonly code?: "not-reexecutable";
  readonly error?: string;
}

/** Parse argv tokens after `replay`. Pure; exported for unit tests. */
export function parseReplayArgs(rest: readonly string[]): ParseReplayArgsResult {
  const ddIdx = rest.indexOf("--");
  const flagSlice = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
  if (flagSlice.some((arg) => arg === "--help" || arg === "-h")) return { ok: true, help: true };
  let archivePath: string | undefined;
  let json = false;
  let requireReexecutable = false;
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
      if (arg === "--require-reexecutable") {
        requireReexecutable = true;
        continue;
      }
      if (arg.startsWith("-")) return { ok: false, message: `unknown flag "${arg}"` };
    }
    if (arg.trim() === "") return { ok: false, message: "archive path must be non-empty" };
    if (archivePath !== undefined)
      return { ok: false, message: `unexpected extra argument "${arg}"` };
    archivePath = arg;
  }
  if (!archivePath) return { ok: false, message: "missing <archive.browx> input path" };
  return { ok: true, help: false, value: { archivePath, json, requireReexecutable } };
}

function countEventsByType(artifact: ReplayArtifact): Record<string, number> {
  const counts = new Map<string, number>();
  for (const ev of artifact.events) counts.set(ev.type, (counts.get(ev.type) ?? 0) + 1);
  const sorted = Object.create(null) as Record<string, number>;
  for (const key of [...counts.keys()].sort()) sorted[key] = counts.get(key)!;
  return sorted;
}

function buildInspectReport(
  archivePath: string,
  artifact: ReplayArtifact,
  plan: ReexecutionPlan,
  requireReexecutable: boolean,
): ReplayInspectReport {
  const { manifest } = artifact;
  const actionsOk = plan.actions.filter((a) => a.ok).length;
  const assertionsOk = plan.assertions.filter((a) => a.ok).length;
  const withRedactedArgs = plan.steps.filter((s) => s.hasRedactedArgs).length;
  const { networkSummary: net, websockets: ws, console: con } = plan;

  const archive: ReplayArchiveMeta = {
    path: archivePath,
    integrityVerified: true,
    eventsDigest: manifest.eventsDigest,
    schemaVersion: manifest.schemaVersion,
    sessionId: manifest.sessionId,
    browxaiVersion: manifest.browxaiVersion,
    tier: manifest.tier,
    engine: manifest.engine,
    clockOrigin: manifest.clockOrigin,
    ...(manifest.viewport ? { viewport: manifest.viewport } : {}),
    ...(manifest.truncated ? { truncated: manifest.truncated } : {}),
  };
  const events: ReplayEventCounts = {
    total: artifact.events.length,
    malformed: artifact.malformed.length,
    byType: countEventsByType(artifact),
    assets: artifact.assets.size,
    screenshots: artifact.screenshots.length,
    hasVideo: artifact.video !== undefined,
  };
  const summary: ReplaySummaryCounts = {
    steps: plan.steps.length,
    actions: {
      total: plan.actions.length,
      ok: actionsOk,
      failed: plan.actions.length - actionsOk,
      withRedactedArgs,
    },
    assertions: {
      total: plan.assertions.length,
      ok: assertionsOk,
      failed: plan.assertions.length - assertionsOk,
    },
    network: {
      totalRequests: net.totalRequests,
      routeQueues: plan.routeQueues.length,
      responses: net.responses,
      failed: net.failed,
      incomplete: net.incomplete,
      inlineBodies: net.inlineBodies,
      assetBodies: net.assetBodies,
      redactedBodies: net.redactedBodies,
      missingBodies: net.missingBodies,
      missingAssets: net.missingAssets,
      serviceWorkerResponses: net.serviceWorkerResponses,
    },
    websockets: {
      openCount: ws.openCount,
      frameCount: ws.frameCount,
      sentFrames: ws.sentFrames,
      recvFrames: ws.recvFrames,
      sseFrames: ws.sseFrames,
      closeCount: ws.closeCount,
    },
    console: { total: con.total, errors: con.errors, warnings: con.warnings, byLevel: con.byLevel },
    pageErrors: plan.pageErrors.count,
  };

  const blocked = requireReexecutable && !plan.readiness.ready;
  return {
    ok: !blocked,
    archive,
    events,
    readiness: plan.readiness,
    summary,
    requireReexecutable,
    ...(blocked
      ? {
          code: "not-reexecutable" as const,
          error:
            plan.readiness.blockingReasons.join("; ") ||
            "Archive is not ready for Tier (b) re-execution.",
        }
      : {}),
  };
}

function formatHumanReport(report: ReplayInspectReport): string {
  const { archive, events, readiness, summary } = report;
  const lines: string[] = [
    `Archive: ${archive.path} (integrity verified)`,
    `  Session: ${archive.sessionId} (schema v${archive.schemaVersion}, browxai ${archive.browxaiVersion})`,
    `  Tier: ${archive.tier} | Engine: ${archive.engine} | Clock origin: ${archive.clockOrigin}`,
  ];
  if (archive.viewport)
    lines.push(`  Viewport: ${archive.viewport.width}x${archive.viewport.height}`);
  lines.push(`  Events digest: ${archive.eventsDigest}`);
  if (archive.truncated) {
    const tr = archive.truncated;
    lines.push(`  Truncated: ${tr.reason} at t=${tr.at}ms (${tr.droppedEvents} dropped)`);
  }
  lines.push(
    `Events: total=${events.total}, malformed=${events.malformed}, assets=${events.assets}, ` +
      `screenshots=${events.screenshots}, video=${events.hasVideo ? "yes" : "no"}`,
  );
  const typeEntries = Object.entries(events.byType);
  if (typeEntries.length > 0)
    lines.push(`  By type: ${typeEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  lines.push(`Re-execution readiness: ${readiness.ready ? "ready" : "not ready"}`);
  if (readiness.blockingReasons.length > 0) {
    lines.push(
      `  Blocking reasons (${readiness.blockingReasons.length}):`,
      ...readiness.blockingReasons.map((r) => `    - ${r}`),
    );
  }
  const { actions: a, assertions: asrt, network: n, websockets: w, console: c } = summary;
  lines.push(
    `  Actions: total=${a.total}, ok=${a.ok}, failed=${a.failed}, redactedArgs=${a.withRedactedArgs} (steps=${summary.steps})`,
    `  Assertions: total=${asrt.total}, ok=${asrt.ok}, failed=${asrt.failed}`,
    `  Network: requests=${n.totalRequests}, queues=${n.routeQueues}, responses=${n.responses}, failed=${n.failed}, incomplete=${n.incomplete}`,
    `  Bodies: inline=${n.inlineBodies}, asset=${n.assetBodies}, redacted=${n.redactedBodies}, missing=${n.missingBodies}, missingAssets=${n.missingAssets}, sw=${n.serviceWorkerResponses}`,
    `  WebSockets: open=${w.openCount}, frames=${w.frameCount} (sent=${w.sentFrames}, recv=${w.recvFrames}, sse=${w.sseFrames}), close=${w.closeCount}`,
    `  Console: total=${c.total}, errors=${c.errors}, warnings=${c.warnings} | Page errors: ${summary.pageErrors}`,
  );
  if (readiness.warnings.length > 0) {
    lines.push(
      `  Warnings (${readiness.warnings.length}):`,
      ...readiness.warnings.map((warn) => `    - ${warn}`),
    );
  }
  if (readiness.caveats.length > 0) {
    lines.push(
      `  Caveats (${readiness.caveats.length}):`,
      ...readiness.caveats.map((cav) => `    - ${cav}`),
    );
  }
  return lines.map(printableLine).join("\n") + "\n";
}

function emitReadFailure(
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  code: "read-error" | "integrity-error",
  error: string,
): number {
  if (json) {
    stdout(printableJson({ ok: false, code, error }) + "\n");
    return 1;
  }
  stderr(`browxai replay: ${printableLine(error)}\n`);
  return 1;
}

/** CLI handler for `browxai replay`. Returns process exit code. */
export async function runReplayCli(rest: string[], deps: ReplayCliDeps = {}): Promise<number> {
  let firstPositionalIdx = -1;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) {
      firstPositionalIdx = i;
      break;
    }
  }
  if (firstPositionalIdx >= 0 && rest[firstPositionalIdx] === "diff") {
    const diffRest = [...rest.slice(0, firstPositionalIdx), ...rest.slice(firstPositionalIdx + 1)];
    return await runReplayDiffCli(diffRest, deps);
  }
  if (firstPositionalIdx >= 0 && rest[firstPositionalIdx] === "flake") {
    const flakeRest = [...rest.slice(0, firstPositionalIdx), ...rest.slice(firstPositionalIdx + 1)];
    return await runReplayFlakeCli(flakeRest, deps);
  }

  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));

  const parsed = parseReplayArgs(rest);
  if (!parsed.ok) {
    stderr(`browxai replay: ${printableLine(parsed.message)}\n${REPLAY_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    stdout(REPLAY_USAGE);
    return 0;
  }

  const args = parsed.value;
  const loaded = await readArchiveSafe(args.archivePath, cwd);
  if (!loaded.ok) return emitReadFailure(args.json, stdout, stderr, loaded.code, loaded.error);

  const plan = buildReexecutionPlan(loaded.artifact);
  const report = buildInspectReport(
    args.archivePath,
    loaded.artifact,
    plan,
    args.requireReexecutable,
  );

  if (args.json) {
    stdout(printableJson(report) + "\n");
    return report.ok ? 0 : 1;
  }

  stdout(formatHumanReport(report));
  if (!report.ok) {
    stderr(`browxai replay: ${printableLine(report.error ?? "")}\n`);
    return 1;
  }
  return 0;
}
