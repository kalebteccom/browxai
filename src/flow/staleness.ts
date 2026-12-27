// RFC 0006 Slice 6: flow versioning and staleness metadata (`recordedAgainst`).
//
// Pure, zero-dependency, vendor-free validation of ISO-8601 `recordedAgainst`
// dates/timestamps and deterministic staleness diagnostics so stale flows warn
// loudly without blocking execution or compilation.

export const DEFAULT_FLOW_STALE_DAYS = 90;

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export type FlowStalenessStatus = "fresh" | "stale" | "unrecorded" | "future";

export interface FlowStalenessOptions {
  readonly now?: Date;
  readonly maxAgeDays?: number;
}

export interface FlowStalenessAssessment {
  readonly status: FlowStalenessStatus;
  readonly recordedAgainst?: string;
  readonly ageDays?: number;
  readonly maxAgeDays: number;
  readonly warning?: string;
  readonly note?: string;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

/** Format a valid Date as a UTC ISO-8601 calendar date (`YYYY-MM-DD`). */
export function formatIsoDate(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new RangeError("formatIsoDate requires a valid Date");
  }
  return `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/** Parse a strict ISO-8601 calendar date (`YYYY-MM-DD`) or UTC timestamp
 *  (`YYYY-MM-DDTHH:MM:SSZ`, optional fractional seconds) after verifying real
 *  calendar dates and clock bounds. Returns `null` when invalid. */
export function parseRecordedAgainst(raw: unknown): Date | null {
  if (typeof raw !== "string") return null;

  const dateMatch = ISO_DATE_RE.exec(raw);
  if (dateMatch !== null) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (month < 1 || month > 12) return null;
    if (day < 1 || day > daysInMonth(year, month)) return null;
    const d = new Date(0);
    d.setUTCFullYear(year, month - 1, day);
    d.setUTCHours(0, 0, 0, 0);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  const tsMatch = ISO_UTC_TIMESTAMP_RE.exec(raw);
  if (tsMatch === null) return null;

  const year = Number(tsMatch[1]);
  const month = Number(tsMatch[2]);
  const day = Number(tsMatch[3]);
  const hour = Number(tsMatch[4]);
  const minute = Number(tsMatch[5]);
  const second = Number(tsMatch[6]);
  const fracRaw = tsMatch[7];

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const ms = fracRaw !== undefined ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, ms);
  return Number.isFinite(d.getTime()) ? d : null;
}

/** Type guard returning true when `raw` is a valid `recordedAgainst` ISO-8601
 *  calendar date (`YYYY-MM-DD`) or UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`). */
export function isValidRecordedAgainst(raw: unknown): raw is string {
  return parseRecordedAgainst(raw) !== null;
}

/** Human-readable load-time error message for a malformed `recordedAgainst`. */
export function describeInvalidRecordedAgainst(raw: unknown): string {
  const rendered = typeof raw === "string" ? JSON.stringify(raw) : String(raw);
  return (
    `recordedAgainst ${rendered} must be a valid ISO-8601 date (YYYY-MM-DD) ` +
    "or UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)"
  );
}

/** Deterministically assess flow staleness against a reference clock and age
 *  threshold. Never blocks execution; callers surface `warning` as a
 *  diagnostic when `status` is `"stale"` or `"future"`. */
export function assessFlowStaleness(
  recordedAgainst: string | undefined,
  opts: FlowStalenessOptions = {},
): FlowStalenessAssessment {
  const maxAgeDays = opts.maxAgeDays ?? DEFAULT_FLOW_STALE_DAYS;
  if (typeof maxAgeDays !== "number" || !Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    throw new RangeError(
      `maxAgeDays must be a finite non-negative number, got ${String(maxAgeDays)}`,
    );
  }
  const now = opts.now ?? new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError("assessFlowStaleness requires a valid Date for opts.now");
  }

  if (recordedAgainst === undefined) {
    return {
      status: "unrecorded",
      maxAgeDays,
      note: "Flow has no recordedAgainst date; add recordedAgainst (YYYY-MM-DD) to enable staleness tracking.",
    };
  }

  const recorded = parseRecordedAgainst(recordedAgainst);
  if (recorded === null) {
    throw new RangeError(describeInvalidRecordedAgainst(recordedAgainst));
  }

  const diffMs = now.getTime() - recorded.getTime();
  if (diffMs < -MS_PER_DAY) {
    const ageDays = Math.floor(diffMs / MS_PER_DAY);
    const daysAhead = -ageDays;
    const refDate = formatIsoDate(now);
    const unit = daysAhead === 1 ? "day" : "days";
    return {
      status: "future",
      recordedAgainst,
      ageDays,
      maxAgeDays,
      warning:
        `[flow-recorded-future] flow recordedAgainst "${recordedAgainst}" is ${daysAhead} ${unit} ` +
        `in the future relative to ${refDate}; verify the recorded date or system clock`,
    };
  }

  if (diffMs < 0) {
    return { status: "fresh", recordedAgainst, ageDays: 0, maxAgeDays };
  }

  const ageDays = Math.floor(diffMs / MS_PER_DAY);
  if (ageDays > maxAgeDays) {
    const unit = ageDays === 1 ? "day" : "days";
    const limitUnit = maxAgeDays === 1 ? "day" : "days";
    return {
      status: "stale",
      recordedAgainst,
      ageDays,
      maxAgeDays,
      warning:
        `[flow-stale] flow recordedAgainst "${recordedAgainst}" is ${ageDays} ${unit} old ` +
        `(threshold: ${maxAgeDays} ${limitUnit}); site DOM may have drifted, consider re-recording or verifying locators`,
    };
  }

  return { status: "fresh", recordedAgainst, ageDays, maxAgeDays };
}
