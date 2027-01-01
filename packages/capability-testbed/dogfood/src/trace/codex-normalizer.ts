import { isDeepStrictEqual } from "node:util";
import { DEFAULT_BROWXAI_SERVER_NAMES } from "../config.js";
import type { CodexEvent, RpcFrame } from "../runtime/codex-events.js";
import { mapCodexNotification } from "../runtime/codex-events.js";
import type {
  CoverageOutcome,
  MissionMarker,
  ToolEvent,
  TraceJsonlEntry,
  TraceRecord,
  TraceToolCallRef,
} from "./trace-record.js";

interface ActiveTool {
  readonly id: string;
  readonly label: string;
  readonly server?: string;
  readonly tool: string;
  readonly args: unknown;
  readonly startedAtMs: number;
  readonly wrongToolAttempt: boolean;
  readonly precedingReasoning?: string;
  readonly precedingProse?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function firstJsonObject(result: unknown): Record<string, unknown> | undefined {
  const direct = asRecord(result);
  const content = direct?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      const obj = asRecord(item);
      const text = obj?.text;
      if (typeof text !== "string") continue;
      try {
        const parsed = JSON.parse(text) as unknown;
        const parsedObj = asRecord(parsed);
        if (parsedObj) {
          return direct?.isError === true ? { ...parsedObj, isError: true } : parsedObj;
        }
      } catch {
        /* keep scanning */
      }
    }
  }
  return direct;
}

function diagnosticsFailureKind(result: unknown): string | undefined {
  const obj = asRecord(result);
  const diag = asRecord(obj?.__diagnostics);
  const kind = diag?.failureKind;
  return typeof kind === "string" ? kind : undefined;
}

function structuredErrorText(
  parsed: Record<string, unknown> | undefined,
  fields: readonly string[],
): string {
  if (!parsed) return "";
  const direct = fields
    .map((field) => stringValue(parsed[field]))
    .filter((part) => part.length > 0)
    .join(" ");
  if (direct.length > 0) return direct;
  const content = parsed.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const obj = asRecord(item);
      return typeof obj?.text === "string" ? obj.text : "";
    })
    .filter((part) => part.length > 0)
    .join(" ");
}

function hasSchemaFailure(
  parsed: Record<string, unknown> | undefined,
  failureKind: string | undefined,
): boolean {
  if (failureKind === "bad-arg") return true;
  const text = structuredErrorText(parsed, ["error", "message", "reason", "detail"]);
  return /\b(schema|invalid|unknown|expected|required|must)\b/i.test(text);
}

function isStructuredRefusal(
  parsed: Record<string, unknown> | undefined,
  failureKind: string | undefined,
): boolean {
  if (failureKind === "capability-denied" || failureKind === "bad-arg") return false;
  const text = structuredErrorText(parsed, ["error", "message", "reason", "detail"]);
  return REFUSAL_TEXT.test(text);
}

const UNAVAILABLE_TEXT =
  /\b(unavailable|not configured|no (?:\w+ )?provider|no (?:\w+ )?adapter)\b/i;
// A refused connection is a broken server, so it is left out.
const REFUSAL_TEXT = new RegExp(
  `${UNAVAILABLE_TEXT.source}|\\b(unsupported|not supported|headless|incognito|denied|(?<!connection )refus(?:ed|es|al))\\b`,
  "i",
);

/** True when the result says, in its own fields, that no backend serves the call:
 *  a canvas adapter that is not registered, or a credential or captcha provider
 *  that answered with a hint on how to set it up. */
function isUnavailableBackend(parsed: Record<string, unknown> | undefined): boolean {
  if (parsed?.ok !== false) return false;
  if (parsed.code === "no-adapter") return true;
  const named = parsed.provider === null || typeof parsed.provider === "string";
  return named && typeof parsed.hint === "string" && parsed.hint.length > 0;
}

function classifyCoverage(input: {
  readonly result: unknown;
  readonly abandoned: boolean;
  readonly wrongToolAttempt: boolean;
  readonly itemErrored?: boolean;
}): CoverageOutcome {
  if (input.abandoned) return "abandoned";
  if (input.wrongToolAttempt) return "wrong_tool";
  const parsed = firstJsonObject(input.result);
  const failureKind = diagnosticsFailureKind(input.result);
  const isError = parsed?.isError === true;
  const okFalse = parsed?.ok === false;
  const hasParsedError =
    parsed?.ok !== true &&
    parsed?.error !== undefined &&
    parsed?.error !== null &&
    parsed?.error !== false &&
    parsed?.error !== "";
  if (
    !isError &&
    !okFalse &&
    failureKind === undefined &&
    !input.itemErrored &&
    !hasParsedError
  ) {
    return "success";
  }
  if (isUnavailableBackend(parsed)) return "unavailable";
  if (hasSchemaFailure(parsed, failureKind)) return "schema_error";
  if (isStructuredRefusal(parsed, failureKind)) {
    const text = structuredErrorText(parsed, ["error", "message", "reason", "detail"]);
    return UNAVAILABLE_TEXT.test(text) ? "unavailable" : "structured_refusal";
  }
  return "error";
}

function isCoverageEligible(outcome: CoverageOutcome): boolean {
  return outcome === "success" || outcome === "structured_refusal" || outcome === "unavailable";
}

function extractJsonObjectAt(text: string, start: number): string | undefined {
  if (text[start] !== "{") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function extractMissionMarker(text: string, missionId: string): MissionMarker | undefined {
  const marker = /DOGFOOD_MISSION_DONE\s+\{/g;
  let match: RegExpExecArray | null;
  let parsed: MissionMarker | undefined;
  while ((match = marker.exec(text)) !== null) {
    const braceIndex = match.index + match[0].length - 1;
    const raw = extractJsonObjectAt(text, braceIndex);
    if (!raw) continue;
    try {
      const value = JSON.parse(raw) as Partial<MissionMarker>;
      if (
        value.missionId === missionId &&
        (value.status === "done" || value.status === "blocked") &&
        typeof value.reflection === "string"
      ) {
        parsed = {
          missionId: value.missionId,
          status: value.status,
          reflection: value.reflection,
        };
      }
    } catch {
      /* ignore malformed marker candidates */
    }
  }
  return parsed;
}

export class TraceBuilder {
  private readonly startedAtMs: number;
  private readonly browxaiServerSet: ReadonlySet<string>;
  private readonly entries: TraceJsonlEntry[] = [];
  private readonly active = new Map<string, ActiveTool>();
  private readonly toolEvents: ToolEvent[] = [];
  private readonly reasoningItems: Array<{ text: string; atMs: number }> = [];
  private readonly planSnapshots: Array<TraceRecord["planSnapshots"][number]> = [];
  private readonly assistantToolRefs: TraceToolCallRef[] = [];
  private readonly seenAssistantToolRefIds = new Set<string>();
  private assistantText = "";
  private lastReasoning: string | undefined;
  private lastProse: string | undefined;
  private tokenUsage = { input: 0, output: 0, total: 0 };
  private turnCompleted = false;
  private turnCount = 0;
  private finalizedResult:
    | {
        record: TraceRecord;
        entries: readonly TraceJsonlEntry[];
      }
    | undefined;
  private termination:
    | {
        readonly kind: "completed" | "timed_out" | "budget_exhausted" | "errored";
        readonly reason: string;
      }
    | undefined;

  private readonly input: {
    readonly sessionId: string;
    readonly missionId: string;
    readonly runIndex: number;
    readonly prompt: string;
    readonly startedAtMs?: number;
    readonly browxaiServerNames?: readonly string[];
  };

  constructor(input: {
    readonly sessionId: string;
    readonly missionId: string;
    readonly runIndex: number;
    readonly prompt: string;
    readonly startedAtMs?: number;
    readonly browxaiServerNames?: readonly string[];
  }) {
    this.input = input;
    this.startedAtMs = input.startedAtMs ?? Date.now();
    this.browxaiServerSet = new Set(input.browxaiServerNames ?? DEFAULT_BROWXAI_SERVER_NAMES);
  }

  addRaw(direction: "in" | "out", frame: RpcFrame, atMs = Date.now()): void {
    this.entries.push({ kind: "codex_raw", direction, atMs, frame });
    if (direction === "in") {
      for (const event of mapCodexNotification(frame, atMs)) this.addEvent(event);
    }
  }

  addEvent(event: CodexEvent): void {
    this.entries.push({ kind: "codex_event", atMs: event.atMs, event });
    if (event.kind === "reasoning") {
      this.reasoningItems.push({ text: event.text, atMs: event.atMs });
      this.lastReasoning = event.text;
      return;
    }
    if (event.kind === "assistant_message") {
      this.assistantText += `${this.assistantText.length > 0 ? "\n" : ""}${event.text}`;
      this.lastProse = event.text;
      return;
    }
    if (event.kind === "plan_update") {
      this.planSnapshots.push({ atMs: event.atMs, items: event.items });
      return;
    }
    if (event.kind === "context_usage") {
      this.tokenUsage = event.usage;
      return;
    }
    if (event.kind === "status") {
      if (event.state === "active") this.turnCount += 1;
      this.turnCompleted = event.state === "idle";
      return;
    }
    if (event.kind !== "tool_call") return;

    const wrongToolAttempt =
      event.itemType !== "mcpToolCall" || !this.browxaiServerSet.has(event.server ?? "");
    this.recordAssistantToolRef({ id: event.itemId, label: event.label, tool: event.tool });
    if (event.phase === "started") {
      this.active.set(event.itemId, {
        id: event.itemId,
        label: event.label,
        ...(event.server !== undefined ? { server: event.server } : {}),
        tool: event.tool,
        args: event.args,
        startedAtMs: event.atMs,
        wrongToolAttempt,
        ...(this.lastReasoning !== undefined ? { precedingReasoning: this.lastReasoning } : {}),
        ...(this.lastProse !== undefined ? { precedingProse: this.lastProse } : {}),
      });
      return;
    }

    const active = this.active.get(event.itemId) ?? {
      id: event.itemId,
      label: event.label,
      ...(event.server !== undefined ? { server: event.server } : {}),
      tool: event.tool,
      args: event.args,
      startedAtMs: event.atMs,
      wrongToolAttempt,
      ...(this.lastReasoning !== undefined ? { precedingReasoning: this.lastReasoning } : {}),
      ...(this.lastProse !== undefined ? { precedingProse: this.lastProse } : {}),
    };
    this.active.delete(event.itemId);
    const rawItem = asRecord(event.rawItem);
    const itemErrored =
      (rawItem?.error !== undefined && rawItem?.error !== null) || rawItem?.status === "failed";
    this.toolEvents.push(
      this.completeToolEvent(active, event.result, event.atMs, false, itemErrored),
    );
  }

  addDiagnosticsRecord(record: unknown): void {
    const obj = asRecord(record);
    const ts = typeof obj?.ts === "string" ? Date.parse(obj.ts) : undefined;
    this.entries.push({
      kind: "browxai_diagnostics",
      ...(Number.isFinite(ts) ? { atMs: ts } : {}),
      record,
    });
  }

  finalize(completedAtMs = Date.now()): {
    record: TraceRecord;
    entries: readonly TraceJsonlEntry[];
  } {
    if (this.finalizedResult !== undefined) return this.finalizedResult;
    for (const active of this.active.values()) {
      this.toolEvents.push(this.completeToolEvent(active, undefined, completedAtMs, true));
    }
    this.active.clear();

    const marker = extractMissionMarker(this.assistantText, this.input.missionId);
    const record: TraceRecord = {
      sessionId: this.input.sessionId,
      missionId: this.input.missionId,
      runIndex: this.input.runIndex,
      startedAt: new Date(this.startedAtMs).toISOString(),
      completedAt: new Date(completedAtMs).toISOString(),
      ...(marker !== undefined ? { missionMarker: marker } : {}),
      turns: [
        { role: "user", content: this.input.prompt, toolCalls: [] },
        { role: "assistant", content: this.assistantText, toolCalls: this.assistantToolRefs },
      ],
      toolEvents: this.toolEvents,
      reasoningItems: this.reasoningItems,
      planSnapshots: this.planSnapshots,
      tokenUsage: this.tokenUsage,
      ...(this.termination !== undefined
        ? {
            termination: {
              ...this.termination,
              toolCalls: this.toolEvents.length,
              turns: this.turnCount,
            },
          }
        : {}),
    };
    this.entries.push({ kind: "trace_record", record });
    this.finalizedResult = { record, entries: this.entries };
    return this.finalizedResult;
  }

  hasCompletedTurn(): boolean {
    return this.turnCompleted;
  }

  hasMissionMarker(): boolean {
    return extractMissionMarker(this.assistantText, this.input.missionId) !== undefined;
  }

  markTermination(kind: "completed" | "timed_out" | "budget_exhausted" | "errored", reason: string): void {
    if (this.termination !== undefined) return;
    this.termination = { kind, reason };
  }

  toolCallCount(): number {
    return this.toolEvents.length + this.active.size;
  }

  turnCountSoFar(): number {
    return this.turnCount;
  }

  private recordAssistantToolRef(ref: TraceToolCallRef): void {
    if (this.seenAssistantToolRefIds.has(ref.id)) return;
    this.seenAssistantToolRefIds.add(ref.id);
    this.assistantToolRefs.push(ref);
  }

  private completeToolEvent(
    active: ActiveTool,
    result: unknown,
    completedAtMs: number,
    abandoned: boolean,
    itemErrored = false,
  ): ToolEvent {
    const previousForTool = this.toolEvents.filter((event) => event.tool === active.tool);
    const previousFailure = previousForTool.find(
      (event) => !isCoverageEligible(event.coverageOutcome) || event.abandoned,
    );
    const changedArgumentRetry =
      previousFailure !== undefined && !isDeepStrictEqual(previousFailure.args, active.args);
    const retried = previousFailure !== undefined;
    const outcome = classifyCoverage({
      result,
      abandoned,
      wrongToolAttempt: active.wrongToolAttempt,
      itemErrored,
    });
    const firstSuccessSeen = this.toolEvents.some(
      (event) => event.tool === active.tool && isCoverageEligible(event.coverageOutcome),
    );
    const firstSuccessLatencyMs =
      !firstSuccessSeen && isCoverageEligible(outcome)
        ? completedAtMs - this.startedAtMs
        : undefined;
    return {
      id: active.id,
      label: active.label,
      ...(active.server !== undefined ? { server: active.server } : {}),
      tool: active.tool,
      args: active.args,
      result,
      durationMs: Math.max(0, completedAtMs - active.startedAtMs),
      retried,
      abandoned,
      schemaValidationFailure: outcome === "schema_error",
      wrongToolAttempt: active.wrongToolAttempt,
      changedArgumentRetry,
      ...(firstSuccessLatencyMs !== undefined ? { firstSuccessLatencyMs } : {}),
      coverageOutcome: outcome,
      startedAtMs: active.startedAtMs,
      ...(active.precedingReasoning !== undefined
        ? { precedingReasoning: active.precedingReasoning }
        : {}),
      ...(active.precedingProse !== undefined ? { precedingProse: active.precedingProse } : {}),
    };
  }
}

export function coverageEligibleOutcome(outcome: CoverageOutcome): boolean {
  return isCoverageEligible(outcome);
}
