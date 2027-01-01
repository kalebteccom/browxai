import { dirname } from "node:path";
import { estimateTokens } from "../util/tokens.js";
import { sanitizeUrl, sanitizeUrlsInText } from "../util/url-sanitizer.js";
import { assertWriteStaysInside, resolveWorkspaceWriteFilePath } from "../util/workspace.js";
import { ensurePrivateParent, writePrivateFile } from "../util/private-write.js";
import { DEFAULT_SESSION_ID } from "../session/registry.js";
import {
  buildReportSummary,
  resolveDiagnosticsPath,
  type DiagnosticsRecord,
} from "../util/diagnostics.js";
import {
  lowerTraceToSpec,
  parseCheck as parsePlaywrightSpec,
} from "../page/export-playwright-script.js";
import { engineDeclares } from "../engine/index.js";
import { SESSION_ARG } from "./schemas.js";
import { fileWriteGate } from "./file-write-gate.js";
import type { ToolHost } from "./host.js";
import { jsonResult, jsonResultWithEstimate } from "./json-result.js";

/** Parse an optional ISO timestamp filter, returning an error when invalid. */
function parseSince(
  since: string | undefined,
): { ok: true; ms: number | undefined } | { ok: false; error: string } {
  if (since === undefined) return { ok: true, ms: undefined };
  const ms = Date.parse(since);
  if (!Number.isFinite(ms)) {
    return {
      ok: false,
      error: `invalid \`since\` timestamp "${since}". Pass a valid ISO timestamp (e.g. "2026-06-08T12:34:56.000Z").`,
    };
  }
  return { ok: true, ms };
}

/** Filter a diagnostics record against the `diagnostics_search` query. The
 *  `tool` filter implies a `call` record; the `category` filter implies a `note`
 *  record (records of the other kind are excluded when either is set). */
function matchesDiagnosticFilter(
  r: DiagnosticsRecord,
  q: { sinceMs?: number; sessionId?: string; tool?: string; category?: string },
): boolean {
  if (q.sinceMs !== undefined && !(Date.parse(r.ts) >= q.sinceMs)) return false;
  if (q.sessionId && r.sessionId !== q.sessionId) return false;
  if (q.tool) {
    if (r.kind !== "call" || r.tool !== q.tool) return false;
  }
  if (q.category) {
    if (r.kind !== "note" || r.category !== q.category) return false;
  }
  return true;
}

/** Apply secret masking from every open session in `host.registry`, skipping
 *  `skipId` when already masked. Respects `secrets` capability when `caps` is
 *  present (stub hosts without `caps` still mask). */
function maskAcrossSessions(host: ToolHost, text: string, skipId?: string): string {
  if (host.caps && !host.caps.enabled.has("secrets")) return text;
  let out = text;
  for (const other of host.registry.list()) {
    if (other.id !== skipId && other.secrets) out = other.secrets.applyMaskInText(out);
  }
  return out;
}

/** Build the URL-sanitising + secret-masking transform for `diagnostics_note`. */
function makeNoteMasker(host: ToolHost, sessionId: string): (s: string) => string {
  const maskSecrets = host.caps ? host.caps.enabled.has("secrets") : true;
  const sessionSecrets = maskSecrets ? host.registry.peek(sessionId)?.secrets : undefined;
  return (s: string): string => {
    let out = sanitizeUrlsInText(s);
    if (sessionSecrets) out = sessionSecrets.applyMaskInText(out);
    return maskSecrets ? maskAcrossSessions(host, out, sessionId) : out;
  };
}

/** Write a lowered Playwright spec inside `$BROWX_WORKSPACE`, creating any
 *  missing parent directories with owner-only permissions. */
function writeExportedSpec(
  workspaceRoot: string,
  path: string,
  source: string,
): { path: string; bytes: number } {
  const resolved = resolveWorkspaceWriteFilePath(workspaceRoot, path, "export_playwright_script");
  ensurePrivateParent(dirname(resolved));
  writePrivateFile(resolved, source);
  return { path: resolved, bytes: Buffer.byteLength(source, "utf8") };
}

/**
 * Capture + report — session report & the diagnostics store. The session report
 * + metrics rollups, the diagnostics note/search/report agent-feedback store,
 * and Playwright-script export. Registered through the shared `ToolHost` seam.
 */
export function registerCaptureReportDiagnosticsTools(host: ToolHost): void {
  const {
    z,
    register,
    gateCheck,
    entryFor,
    workspace,
    registry,
    diagnostics,
    targetFor,
    egressFor,
  } = host;

  register(
    "export_session_report",
    {
      capability: "read",
      description:
        "Bundle the session's current QA evidence into one JSON object: url (query string, fragment and userinfo removed, as in `network_read`), console errors, recent network summary, named regions and live sessions, so results from several agents can be compared without normalising notes. `note` adds a free-text label. Returns the bundle and writes no file. Use `session_metrics` for tool-call counts and `export_playwright_script` for a runnable spec.",
      inputSchema: {
        note: z.string().optional().describe("Free-text label / summary for this session's run."),
        ...SESSION_ARG,
      },
    },
    async ({ note, session }) => {
      const g = gateCheck("export_session_report");
      if (g) return g;
      const e = await entryFor(session);
      // The network summary is a CLAIM about what the session observed, and this
      // bundle is the QA-evidence surface a human signs off on. An engine that
      // declares no `network` sub-interface has no protocol-level tap, so its ring
      // is permanently empty and `summary.total: 0` would read as "no traffic
      // occurred" when the truth is "nothing was watching". Declaration-keyed
      // (RFC 0004 D5): the field is replaced by a named absence, never a plausible
      // zero. Same defect class the `verify_*` family had. (RFC 0009.)
      const observesNetwork = engineDeclares(e.session.engine, "network");
      const net = observesNetwork ? e.network.recent(50) : null;
      // Link the most-recent completed .browx replay when the session ran one.
      // Absent when no recording ever engaged the writer (the artifact is the
      // sensitive companion of this evidence bundle — the description repeats
      // that so a downstream consumer sees the caveat too).
      const lastReplay = e.replay?.lastArtifact?.();
      const report = {
        ok: true,
        session: e.id,
        mode: e.mode,
        // Same URL redaction `network_read` and `console_read` apply.
        url: sanitizeUrl(await targetFor(e).url()),
        openedAt: new Date(e.openedAt).toISOString(),
        generatedAt: new Date().toISOString(),
        ...(note ? { note } : {}),
        consoleErrors: e.console
          .recent(200)
          .filter((m) => m.type === "error")
          .map((m) => m.text)
          .slice(-25),
        ...(net
          ? { network: net.summary }
          : {
              networkUnavailable:
                `the "${e.session.engine}" engine declares no "network" sub-interface, so it ` +
                "cannot observe protocol-level traffic and this report carries no network " +
                "summary. A missing field means the check was not performed. It does " +
                "not mean no requests were made.",
            }),
        regions: e.regions.list().map((r) => r.name),
        liveSessions: registry.list().map((s) => ({ id: s.id, mode: s.mode })),
        ...(lastReplay ? { replayArtifact: lastReplay } : {}),
      };
      return jsonResult(report);
    },
  );

  register(
    "session_metrics",
    {
      capability: "read",
      batchable: true,
      description:
        "Per-session cumulative tool-call metrics: calls, latency, `tokensEstimate` sum, capability denials and error counts per tool. It reads data the server already keeps (no new instrumentation, no disk writes). Use it to see which tools an agent leaned on, what they cost in tokens, and whether it kept hitting a capability that is off; `export_session_report` bundles the page's QA evidence instead. Returns `{ ok, session, callsByTool, durationMsByTool, errorsByTool, tokensEstimateSum, capabilityDenials, sessionStartedAt, sessionDurationMs, tokensEstimate }`.",
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("session_metrics");
      if (g) return g;
      const e = await entryFor(session);
      const snap = e.metrics.snapshot();
      const body = {
        ok: true as const,
        session: e.id,
        ...snap,
        tokensEstimate: 0,
      };
      body.tokensEstimate = estimateTokens(JSON.stringify(body));
      return jsonResult(body);
    },
  );

  // ---------- diagnostics ----------

  register(
    "diagnostics_note",
    {
      capability: "diagnostics",
      description:
        "File a structured note in the diagnostics store: a missing primitive, a workaround that worked, a performance concern, or an ergonomic problem the tool surface did not cover. `ref` optionally points at an earlier tool call (a record id or `tool:ts`). Requires the `diagnostics` capability (off by default); while it is off the call returns a structured refusal, so a note is not lost without notice. The other optional fields have defaults (see their descriptions).",
      inputSchema: {
        insight: z
          .string()
          .min(1)
          .max(16_384)
          .describe(
            "Free-text observation — what was tried, what was missing, what ergonomic friction surfaced.",
          ),
        category: z
          .enum(["missing-primitive", "workaround", "perf-concern", "ergonomic-friction", "other"])
          .optional()
          .describe(
            "Default `other`. `missing-primitive` is the most actionable bucket for the curator — surface when an `eval_js` pattern keeps recurring.",
          ),
        severity: z
          .enum(["info", "warn", "blocker"])
          .optional()
          .describe('Default `info`. `blocker` means "this stopped me completing the task".'),
        ref: z
          .string()
          .max(512)
          .optional()
          .describe(
            "Optional reference to a prior record — e.g. `eval_js:2026-06-08T12:34:56.000Z` or a record id surfaced by `diagnostics_search`.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ insight, category, severity, ref, session }) => {
      const g = gateCheck("diagnostics_note");
      if (g) return g;
      const sessionId = session ?? DEFAULT_SESSION_ID;
      if (sessionId === "." || sessionId === ".." || /[/\\]/.test(sessionId)) {
        return jsonResult({
          ok: false as const,
          error: `diagnostics_note: invalid sessionId "${sessionId}" (must not escape workspace or contain path separators)`,
        });
      }
      try {
        const diagPath = resolveDiagnosticsPath(
          workspace.root,
          sessionId,
          diagnostics.serverStartIso ?? "probe",
        );
        assertWriteStaysInside(workspace.root, diagPath, "diagnostics_note");
      } catch (err) {
        return jsonResult({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      // Agent-written note text lands in the JSONL as is, so URLs and
      // registered secret values are redacted before write. Peek only.
      const mask = makeNoteMasker(host, sessionId);
      const record: DiagnosticsRecord = {
        kind: "note",
        ts: new Date().toISOString(),
        sessionId,
        insight: mask(insight),
        category: category ?? "other",
        severity: severity ?? "info",
        ...(ref ? { ref: mask(ref) } : {}),
      };
      diagnostics.write(record);
      return jsonResult({
        ok: true as const,
        session: sessionId,
        recorded: {
          kind: record.kind,
          ts: record.ts,
          category: record.category,
          severity: record.severity,
        },
        tokensEstimate: estimateTokens(
          JSON.stringify({
            insight: record.insight,
            category: record.category,
            severity: record.severity,
            ...(record.ref ? { ref: record.ref } : {}),
          }),
        ),
      });
    },
  );

  register(
    "diagnostics_search",
    {
      capability: "read",
      description:
        "Query the diagnostics store (tool calls and notes), returning up to `limit` records (default 100, max 1000). Filters: `since` (ISO timestamp), `tool` (exact name), `category` (notes only) and `sessionId`. It reads whatever is on disk, so a server with diagnostics off still shows earlier runs. Use `diagnostics_report` for aggregates. Returns `{ ok, records, count, truncated }`.",
      inputSchema: {
        since: z
          .string()
          .optional()
          .describe("ISO timestamp filter — only records with `ts >= since` are returned."),
        tool: z
          .string()
          .optional()
          .describe('Tool-name filter (exact match) — applies to `kind:"call"` records only.'),
        category: z
          .string()
          .optional()
          .describe('Note-category filter — applies to `kind:"note"` records only.'),
        sessionId: z.string().optional().describe("Session-id filter."),
        limit: z
          .number()
          .int()
          .positive()
          .max(1000)
          .optional()
          .describe("Max records to return. Default 100, hard cap 1000."),
        ...SESSION_ARG,
      },
    },
    async ({ since, tool, category, sessionId, limit }) => {
      const g = gateCheck("diagnostics_search");
      if (g) return g;
      const lim = limit ?? 100;
      const parsedSince = parseSince(since);
      if (!parsedSince.ok) return jsonResult({ ok: false as const, error: parsedSince.error });
      const sinceMs = parsedSince.ms;
      const matched: DiagnosticsRecord[] = [];
      let truncated = false;
      for (const r of diagnostics.readAll()) {
        if (!matchesDiagnosticFilter(r, { sinceMs, sessionId, tool, category })) continue;
        if (matched.length >= lim) {
          truncated = true;
          break;
        }
        matched.push(r);
      }
      const body = {
        ok: true as const,
        records: matched,
        count: matched.length,
        truncated,
        tokensEstimate: 0,
      };
      body.tokensEstimate = estimateTokens(JSON.stringify(body));
      return jsonResult(body);
    },
  );

  register(
    "diagnostics_report",
    {
      capability: "read",
      description:
        "Aggregate the diagnostics store. `summary` (default) returns per-tool counts with p50 and p95 durations, the ten most common `eval_js` patterns with their taxonomy class, capability-denial counts, note counts by category, and `missingPrimitiveHypotheses` (taxonomy classes with a high `eval_js` count that point to a missing primitive: a non-`custom` class with count 3 or more, or a `custom` pattern with count 5 or more). `full` adds a per-record stream capped at 500 (`truncated:true` past that). `since` (ISO) and `sessionId` narrow the window. Use `diagnostics_search` for individual records.",
      inputSchema: {
        format: z
          .enum(["summary", "full"])
          .optional()
          .describe(
            "Default `summary`. `full` additionally streams the per-record list (capped at 500).",
          ),
        since: z
          .string()
          .optional()
          .describe("ISO timestamp filter — only records with `ts >= since` are aggregated."),
        sessionId: z.string().optional().describe("Restrict the rollup to one session id."),
        ...SESSION_ARG,
      },
    },
    async ({ format, since, sessionId }) => {
      const g = gateCheck("diagnostics_report");
      if (g) return g;
      const fmt = format ?? "summary";
      const parsedSince = parseSince(since);
      if (!parsedSince.ok) return jsonResult({ ok: false as const, error: parsedSince.error });
      const all = diagnostics.readAll();
      const sinceMs = parsedSince.ms;
      const filtered = sinceMs === undefined ? all : all.filter((r) => Date.parse(r.ts) >= sinceMs);
      const summary = buildReportSummary(filtered, { since, session: sessionId });
      let records: DiagnosticsRecord[] | undefined;
      let truncated = false;
      if (fmt === "full") {
        const CAP = 500;
        records = [];
        for (const r of filtered) {
          if (sessionId && r.sessionId !== sessionId) continue;
          if (records.length >= CAP) {
            truncated = true;
            break;
          }
          records.push(r);
        }
      }
      const body = {
        ok: true as const,
        format: fmt,
        summary,
        ...(records ? { records, truncated } : {}),
        tokensEstimate: 0,
      };
      body.tokensEstimate = estimateTokens(JSON.stringify(body));
      return jsonResult(body);
    },
  );

  /** `path` writes the spec to a file, which needs `file-io`. */
  const scriptPathRefusal = (path: string | undefined) =>
    path === undefined
      ? null
      : fileWriteGate(gateCheck, "export_playwright_script", "the spec as a file");

  register(
    "export_playwright_script",
    {
      capability: "read",
      description:
        "Turn the session's recorded action trace into a runnable `@playwright/test` spec. It needs an active recording (`start_recording` first) and does not end it; `end_recording` returns the flow-file YAML instead and `export_session_report` bundles QA evidence. Each recorded action becomes one Playwright call using the best selectorHint captured (testid attribute, then role and name, then role only with a `// TODO: fragile selector` comment). Actions that used `coords` are not recorded. Recorded reads lower too: `extract` to a per-field re-read (fields using the property-name rule emit `null` and a TODO), `find` to a named locator, `eval_js` to `page.evaluate` of the recorded expression, `snapshot` to a comment. With `path` it also writes a workspace-rooted `.spec.ts`, which needs the `file-io` capability (off by default); a path outside $BROWX_WORKSPACE is rejected. Returns `{ ok, name, source, path?, stats:{steps,handled,unhandled,fragile}, tokensEstimate }`.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Optional workspace-rooted file path to write the `.spec.ts` to (in addition to returning it inline). Rejected if it escapes $BROWX_WORKSPACE. Requires the `file-io` capability (off by default).",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ path, session }) => {
      const g = gateCheck("export_playwright_script");
      if (g) return g;
      const fg = scriptPathRefusal(path);
      if (fg) return fg;
      const e = await entryFor(session);
      const snap = e.recorder.inspect();
      if (!snap) {
        return jsonResultWithEstimate({
          ok: false,
          tool: "export_playwright_script",
          error:
            "no active recording. Call `start_recording({flowName})` first, " +
            "drive the flow with the usual action tools (navigate, click, fill and so on), " +
            "then call this. Exporting does not end the recording: `end_recording` " +
            "still emits the YAML flow file separately.",
          failure: { source: "browxai", hint: "start_recording before exporting" },
        });
      }
      const egress = egressFor(e);
      const maskedSnap = egress.maskDeep(snap);
      const lowered = lowerTraceToSpec(maskedSnap.name, maskedSnap.steps);
      let source = egress.maskDeep(lowered.source);
      const check = parsePlaywrightSpec(source);
      if (!check.ok) {
        return jsonResultWithEstimate({
          ok: false,
          tool: "export_playwright_script",
          error: `generated spec failed the structural parse-check: ${check.reason}`,
          source,
          stats: lowered.stats,
        });
      }
      let written: { path: string; bytes: number } | undefined;
      if (path !== undefined) {
        if (host.caps?.enabled.has("secrets")) source = maskAcrossSessions(host, source, e.id);
        try {
          written = writeExportedSpec(workspace.root, path, source);
        } catch (err) {
          return jsonResultWithEstimate({
            ok: false,
            tool: "export_playwright_script",
            error: err instanceof Error ? err.message : String(err),
            source,
            stats: lowered.stats,
          });
        }
      }
      const body = {
        ok: true as const,
        name: maskedSnap.name,
        source,
        stats: lowered.stats,
        ...(written ? { path: written.path, bytes: written.bytes } : {}),
        tokensEstimate: 0,
      };
      body.tokensEstimate = estimateTokens(JSON.stringify(body));
      return jsonResult(body);
    },
  );
}
