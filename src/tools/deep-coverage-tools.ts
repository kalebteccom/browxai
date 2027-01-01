import { requireCdp } from "../engine/index.js";
import { runLayoutThrashTrace } from "../page/layout-thrash.js";
import { diffHeapSnapshots } from "../page/memory-diff.js";
import {
  captureHeapSnapshot,
  defaultHeapSnapshotPath,
  writeHeapSnapshotFile,
  readHeapSnapshotFile,
  queryRetainers,
} from "../page/heap.js";
import { SESSION_ARG } from "./schemas.js";
import { jsonResult, jsonToolResult } from "./json-result.js";
import { fileReadGate, fileWriteGate } from "./file-write-gate.js";
import type { ToolHost } from "./host.js";

/** Refuse CDP tracing tools on attached sessions: Chromium tracing captures
 *  events across every tab in the shared browser process. */
const tracingAttachedRefusal = (tool: string, e: { id: string; mode: string }) =>
  e.mode === "attached"
    ? jsonResult({
        ok: false,
        code: "byob-tracing-unsupported",
        session: e.id,
        error: `\`${tool}\` is not supported on attached sessions. CDP tracing captures events across every tab in the shared browser process. Open a managed session (open_session({mode:"persistent"}) or {mode:"incognito"}) to run \`${tool}\`.`,
      })
    : null;

/**
 * Deep tools — coverage, layout-thrash, and V8 heap. `coverage_start` /
 * `coverage_stop`, `layout_thrash_trace`, `memory_diff`, `heap_snapshot`, and
 * `heap_retainers`. All CDP-deep (refused off Chromium). Registered through the
 * shared `ToolHost` seam.
 */
export function registerDeepCoverageTools(host: ToolHost): void {
  const { z, register, gateCheck, engineGate, entryFor, workspace } = host;

  register(
    "coverage_start",
    {
      capability: "action",
      // Not held in an attached session: Starts coverage collection, which observes the page.
      byobConfirm: false,
      batchable: true,
      deep: true,
      description:
        "Start precise JS and CSS coverage on this session (CDP `Profiler.startPreciseCoverage` and `CSS.startRuleUsageTracking`), to find JS and CSS that ships but never runs. Read the result with `coverage_stop`. One tracker per session: calling `coverage_start` while one runs stops it (results discarded) and restarts. `perf_audit` uses this internally; call these two directly only for the raw report or a longer window than `perf_audit` takes.",
      inputSchema: {
        ...SESSION_ARG,
      },
    },
    async ({ session }) => {
      const g = gateCheck("coverage_start");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("coverage_start", e);
      if (eg) return eg;
      return jsonToolResult(async () => {
        const r = await e.coverage.start(requireCdp(e.session));
        const body: Record<string, unknown> = {
          ok: true,
          running: true,
          startedAt: r.startedAt,
          restarted: r.restarted,
          hint: "Drive your action(s), then call coverage_stop to get the {jsCoverage, cssCoverage} report.",
        };
        if (r.restarted) {
          body.warning =
            "A prior coverage_start was still active. It was stopped and its results were discarded, and a fresh tracker started.";
        }
        return body;
      });
    },
  );

  register(
    "coverage_stop",
    {
      capability: "read",
      batchable: true,
      deep: true,
      description:
        "Stop coverage tracking and return the parsed report: `{ok, jsCoverage:[{url, totalBytes, usedBytes, usagePercent, deadRanges?}], cssCoverage:[{url, totalBytes, usedBytes, usedRules, totalRules, usagePercent, deadRules?}], durationMs}`. `usagePercent` under 30 means a lot of dead code (the `unused-code` analyser flags it); `deadRanges` and `deadRules` hold the top 50 per file. With no tracker running it returns `notRunning:true`. Nothing is written to disk.",
      inputSchema: {
        ...SESSION_ARG,
      },
    },
    async ({ session }) => {
      const g = gateCheck("coverage_stop");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("coverage_stop", e);
      if (eg) return eg;
      return jsonToolResult(async () => {
        const r = await e.coverage.stop(requireCdp(e.session));
        if (r.notRunning) {
          const body = {
            ok: true,
            notRunning: true,
            hint: "No coverage was running on this session, so there was nothing to stop. Call coverage_start first to collect some.",
          };
          return body;
        }
        const body: Record<string, unknown> = {
          ok: true,
          jsCoverage: r.jsCoverage,
          cssCoverage: r.cssCoverage,
          durationMs: r.durationMs,
          ...(r.jsTruncated ? { jsTruncated: r.jsTruncated } : {}),
          ...(r.cssTruncated ? { cssTruncated: r.cssTruncated } : {}),
        };
        return body;
      });
    },
  );

  register(
    "layout_thrash_trace",
    {
      capability: "read",
      byobPrecheck: (_args, e) =>
        tracingAttachedRefusal("layout_thrash_trace", e) ??
        fileWriteGate(gateCheck, "layout_thrash_trace", "the trace file"),
      batchable: true,
      deep: true,
      description:
        'Record a CDP trace for `durationMs` (default 5000, max 30000) that captures forced synchronous layouts, layout shifts and style recalculations, then group them by originating call stack, so you see "this rAF loop fired 200 forced layouts" without paging through a huge trace. Returns `{ok, forcedLayoutsCount, layoutShiftsCount, eventsByOrigin:[{originatingStack, count, totalDurationMs}], tracePath, durationMs}`, top 50 origins by count. `originatingStack` is `"<anonymous>"` when the event has no stack (Chromium adds stacks when DevTools is attached). `tracePath` is `<workspace>/perf/<sessionId>-layout-thrash-<ts>.json`, loadable in DevTools\' Performance panel. Requires the `file-io` capability (off by default).',
      inputSchema: {
        durationMs: z
          .number()
          .int()
          .positive()
          .max(30_000)
          .optional()
          .describe("Trace recording window in ms. Default 5000, max 30000."),
        ...SESSION_ARG,
      },
    },
    async ({ durationMs, session }) => {
      const g = gateCheck("layout_thrash_trace");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("layout_thrash_trace", e);
      if (eg) return eg;
      const attached = tracingAttachedRefusal("layout_thrash_trace", e);
      if (attached) return attached;
      // After the engine gate: on an engine with no tracing, `file-io` would not help.
      const fg = fileWriteGate(gateCheck, "layout_thrash_trace", "the trace file");
      if (fg) return fg;
      return jsonToolResult(async () => {
        const r = await runLayoutThrashTrace(requireCdp(e.session), workspace.root, e.id, {
          durationMs,
          secrets: e.secrets,
        });
        const body: Record<string, unknown> = {
          ok: true,
          forcedLayoutsCount: r.forcedLayoutsCount,
          layoutShiftsCount: r.layoutShiftsCount,
          eventsByOrigin: r.eventsByOrigin,
          tracePath: r.tracePath,
          durationMs: r.durationMs,
        };
        if (e.mode === "attached") {
          body.warning =
            "BYOB / attached Chrome: trace buffer on the human's Chrome has been released. The JSON file remains under $BROWX_WORKSPACE.";
        }
        return body;
      });
    },
  );

  register(
    "memory_diff",
    {
      capability: "read",
      byobPrecheck: () => fileReadGate(gateCheck, "memory_diff", "heap snapshot files"),
      batchable: true,
      deep: true,
      description:
        "Diff two V8 heap snapshots (`.heapsnapshot` paths from `heap_snapshot`) and report retainer growth per node-type group. Pure file work: it does not touch the browser. `beforePath` and `afterPath` must resolve inside `$BROWX_WORKSPACE`. Returns `{ok, retainerGrowth:[{node, type, sizeBefore, sizeAfter, deltaBytes, deltaPercent}], summary:{totalGrowth, top3Growers}}`, sorted by `deltaBytes` descending, max 100 rows, groups under 1024 bytes of change dropped. `node` is the V8 `${type}:${name}` label, as in `heap_retainers`. Typical leak check: `heap_snapshot`, run the suspect interaction, `heap_snapshot`, then `memory_diff`. The `leak-suspects` analyser of `perf_audit` consumes this shape. Requires the `file-io` capability (off by default).",
      inputSchema: {
        beforePath: z
          .string()
          .describe("Workspace-rooted path to a `.heapsnapshot` file (the 'before' snapshot)."),
        afterPath: z
          .string()
          .describe("Workspace-rooted path to a `.heapsnapshot` file (the 'after' snapshot)."),
        ...SESSION_ARG,
      },
    },
    async ({ beforePath, afterPath, session: _session }) => {
      const g = gateCheck("memory_diff");
      if (g) return g;
      const fg = fileReadGate(gateCheck, "memory_diff", "heap snapshot files");
      if (fg) return fg;
      // Pure file read + parse — no session touch required. SESSION_ARG
      // honoured for surface consistency with the sibling `perf_insights`.
      return jsonToolResult(() => {
        const r = diffHeapSnapshots(workspace.root, beforePath, afterPath, "memory_diff");
        const body: Record<string, unknown> = {
          ok: true,
          retainerGrowth: r.retainerGrowth,
          summary: r.summary,
        };
        return body;
      });
    },
  );

  // -------- V8 heap snapshots --------

  register(
    "heap_snapshot",
    {
      capability: "action",
      // Held in an attached session, as every `action` tool is: the snapshot
      // holds the whole JS heap of the attached tab, credentials included.
      // A server without `file-io` refuses before the hold asks a human.
      byobPrecheck: () => fileWriteGate(gateCheck, "heap_snapshot", "a heap snapshot file"),
      batchable: true,
      deep: true,
      description:
        "Take a V8 heap snapshot of this session's target (CDP `HeapProfiler.takeHeapSnapshot`), to diagnose memory leaks: pair it with `heap_retainers({snapshotPath, query})` to ask who still points at objects of a given name or type, which `snapshot` and `find` cannot show because leaked nodes are no longer in the DOM. One snapshot per call. Default path `<workspace>/heap-snapshots/<sessionId>-<ts>.heapsnapshot`; `path` must resolve inside `$BROWX_WORKSPACE`. The file opens in DevTools' Memory panel. Snapshots are heavy (tens to hundreds of MiB on a real page): do not take them in a loop. A snapshot over 480 MiB (`BROWX_HEAP_SNAPSHOT_MAX_MB`, at most 480) is discarded and the call fails; `heap_retainers` and `memory_diff` refuse a file over the same limit. Requires the `file-io` capability (off by default). In an attached session the call waits for the `byob_action` approval.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Workspace-rooted output path for the .heapsnapshot file. Default: <workspace>/heap-snapshots/<sessionId>-<ts>.heapsnapshot. Rejected if it escapes $BROWX_WORKSPACE.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ path, session }) => {
      const g = gateCheck("heap_snapshot");
      if (g) return g;
      const e = await entryFor(session);
      const eg = engineGate("heap_snapshot", e);
      if (eg) return eg;
      // After the engine gate: on an engine with no heap profiler, `file-io` would not help.
      const fg = fileWriteGate(gateCheck, "heap_snapshot", "a heap snapshot file");
      if (fg) return fg;
      return jsonToolResult(async () => {
        const targetPath = path ?? defaultHeapSnapshotPath(workspace.root, e.id);
        const written = await captureHeapSnapshot(requireCdp(e.session), (snapshotJson) =>
          writeHeapSnapshotFile(workspace.root, targetPath, snapshotJson, "heap_snapshot"),
        );
        const body: Record<string, unknown> = {
          ok: true,
          path: written.resolved,
          bytes: written.bytes,
          hint: "Call heap_retainers({snapshotPath, query:{name|type}}) to find what's holding suspect objects alive. Drag-and-drop this file onto chrome://inspect's Memory panel for the full interactive view.",
        };
        if (e.mode === "attached") {
          body.warning =
            "BYOB / attached Chrome: the snapshot was captured against the human's Chrome. The .heapsnapshot file remains under $BROWX_WORKSPACE.";
        }
        return body;
      });
    },
  );

  register(
    "heap_retainers",
    {
      capability: "action",
      // Not held in an attached session: Queries a heap snapshot. The page is unchanged.
      byobConfirm: false,
      byobPrecheck: () => fileReadGate(gateCheck, "heap_retainers", "a heap snapshot file"),
      batchable: true,
      deep: true,
      description:
        'Run a retainer query against a `.heapsnapshot` file and return the top 50 retainers (by retainer self-size, descending) of the nodes whose name or V8 type matches. Answers "who is holding these objects alive?". File read only; no browser is touched. `query.name` is an exact match against the node\'s string-table name by default (`nameMatch:"substring"` for containment); `query.type` filters by V8 node type (`"closure"`, `"object"`, `"hidden"`, and so on). At least one of `name` and `type` is required. `snapshotPath` must resolve inside `$BROWX_WORKSPACE`. Any `.heapsnapshot` works, including one saved from DevTools or CI. Requires the `file-io` capability (off by default).',
      inputSchema: {
        snapshotPath: z
          .string()
          .describe(
            "Workspace-rooted path to a .heapsnapshot file (the path returned by heap_snapshot).",
          ),
        query: z
          .object({
            name: z
              .string()
              .optional()
              .describe(
                'Match against the V8 string-table name of a node (e.g. "Cache", "MyLeakyClass").',
              ),
            type: z
              .string()
              .optional()
              .describe('Match against V8 node-type (e.g. "closure", "object", "hidden").'),
            nameMatch: z
              .enum(["exact", "substring"])
              .optional()
              .describe(
                'Default "exact". Use "substring" for containment matching against `name`.',
              ),
          })
          .describe("At least one of `name` or `type` is required."),
        ...SESSION_ARG,
      },
    },
    async ({ snapshotPath, query, session: _session }) => {
      const g = gateCheck("heap_retainers");
      if (g) return g;
      const fg = fileReadGate(gateCheck, "heap_retainers", "a heap snapshot file");
      if (fg) return fg;
      // Pure file read + parse — no session touch needed. We still honour
      // SESSION_ARG for consistency with the sibling `perf_insights`.
      return jsonToolResult(() => {
        const { parsed, resolved } = readHeapSnapshotFile(
          workspace.root,
          snapshotPath,
          "heap_retainers",
        );
        const result = queryRetainers(parsed, query);
        const body: Record<string, unknown> = {
          ok: true,
          snapshotPath: resolved,
          ...result,
        };
        return body;
      });
    },
  );
}
