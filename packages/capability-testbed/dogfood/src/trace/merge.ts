import { DEFAULT_BROWXAI_SERVER_NAMES } from "../config.js";
import type { DiagnosticsCallRecord } from "./diagnostics-reader.js";
import type { CoverageOutcome, ToolEvent, TraceRecord } from "./trace-record.js";

const TIMESTAMP_FALLBACK_MS = 2_000;

function outcomeWithDiagnostics(
  event: ToolEvent,
  failureKind: string | undefined,
): CoverageOutcome {
  if (failureKind === undefined) return event.coverageOutcome;
  if (event.coverageOutcome === "structured_refusal" || event.coverageOutcome === "unavailable") {
    return event.coverageOutcome;
  }
  if (failureKind === "bad-arg") return "schema_error";
  return "error";
}

function attachDiagnostics(event: ToolEvent, diagnostics: DiagnosticsCallRecord): ToolEvent {
  const failureKind = diagnostics.resultMeta?.failureKind;
  const result =
    failureKind === undefined
      ? event.result
      : {
          ...(event.result && typeof event.result === "object" && !Array.isArray(event.result)
            ? (event.result as Record<string, unknown>)
            : { value: event.result }),
          __diagnostics: {
            failureKind,
            ok: diagnostics.resultMeta?.ok,
            warningsCount: diagnostics.resultMeta?.warningsCount,
          },
        };
  return {
    ...event,
    result,
    durationMs: diagnostics.durationMs ?? event.durationMs,
    coverageOutcome: outcomeWithDiagnostics(event, failureKind),
    schemaValidationFailure: event.schemaValidationFailure || failureKind === "bad-arg",
  };
}

function findTimestampFallback(
  candidates: readonly DiagnosticsCallRecord[] | undefined,
  used: ReadonlySet<DiagnosticsCallRecord>,
  eventAtMs: number | undefined,
): DiagnosticsCallRecord | undefined {
  if (!candidates || eventAtMs === undefined || !Number.isFinite(eventAtMs)) return undefined;
  let best: DiagnosticsCallRecord | undefined;
  let bestDelta = TIMESTAMP_FALLBACK_MS + 1;
  for (const record of candidates) {
    if (used.has(record)) continue;
    const recordAtMs = Date.parse(record.ts);
    if (!Number.isFinite(recordAtMs)) continue;
    const delta = Math.abs(eventAtMs - recordAtMs);
    if (delta <= TIMESTAMP_FALLBACK_MS && delta < bestDelta) {
      best = record;
      bestDelta = delta;
    }
  }
  return best;
}

export function mergeDiagnosticsIntoTrace(
  trace: TraceRecord,
  diagnostics: readonly DiagnosticsCallRecord[],
  browxaiServerNames: readonly string[] = DEFAULT_BROWXAI_SERVER_NAMES,
): TraceRecord {
  const serverSet = new Set(browxaiServerNames);
  const byTool = new Map<string, DiagnosticsCallRecord[]>();
  for (const record of diagnostics) {
    const list = byTool.get(record.tool) ?? [];
    list.push(record);
    byTool.set(record.tool, list);
  }
  const used = new Set<DiagnosticsCallRecord>();
  const ordinals = new Map<string, number>();
  const toolEvents = trace.toolEvents.map((event) => {
    if (!serverSet.has(event.server ?? "")) return event;
    const ordinal = ordinals.get(event.tool) ?? 0;
    ordinals.set(event.tool, ordinal + 1);
    const candidates = byTool.get(event.tool);
    let match = candidates?.[ordinal];
    if (match && used.has(match)) match = undefined;
    if (match && event.startedAtMs !== undefined && Number.isFinite(event.startedAtMs)) {
      const recordAtMs = Date.parse(match.ts);
      if (
        Number.isFinite(recordAtMs) &&
        Math.abs(event.startedAtMs - recordAtMs) > TIMESTAMP_FALLBACK_MS
      ) {
        match = undefined;
      }
    }
    if (!match) match = findTimestampFallback(candidates, used, event.startedAtMs);
    if (!match) return event;
    used.add(match);
    return attachDiagnostics(event, match);
  });
  return { ...trace, toolEvents };
}
