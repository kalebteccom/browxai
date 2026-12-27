// Byte ceilings on what a page can make the daemon hold in memory or write to
// disk through a capture tool. The page decides the size of its own heap, how
// many trace events it emits, how large a download is and how much a HAR
// records, so each capture stops at a ceiling the operator can move.
//
// Each ceiling is a whole number of MiB, read from the server's environment on
// each capture. A value that is not a positive whole number is ignored and the
// default applies; a value over the documented maximum is cut to it. The
// variables are env-only (`src/settings/registry.json`). Heap snapshots and
// traces also share one daemon-wide byte budget across sessions.

export const HEAP_SNAPSHOT_MAX_MB_ENV = "BROWX_HEAP_SNAPSHOT_MAX_MB";
export const PERF_TRACE_MAX_MB_ENV = "BROWX_PERF_TRACE_MAX_MB";
export const DOWNLOAD_MAX_MB_ENV = "BROWX_DOWNLOAD_MAX_MB";
export const HAR_RECORD_MAX_MB_ENV = "BROWX_HAR_RECORD_MAX_MB";

/** Defaults in MiB. A heap snapshot of a large single-page app runs to a few
 *  hundred MiB, a 30-second trace of a busy page to about 100 MiB. */
export const DEFAULT_CAPTURE_LIMITS_MB = {
  heapSnapshot: 480,
  perfTrace: 256,
  download: 1024,
  harRecord: 256,
} as const;

/** The most each variable may raise its limit to. A heap snapshot is joined
 *  into one string and V8 caps a string at about 512 MiB, so 480 leaves room.
 *  A trace and a HAR are written as one JSON string, and the HAR is parsed
 *  and written again by the scrub, so both stop at 384. A larger value is
 *  cut to the maximum. */
export const MAX_CAPTURE_LIMITS_MB = {
  heapSnapshot: 480,
  perfTrace: 384,
  download: 65_536,
  harRecord: 384,
} as const;

/** The most requests one HAR recording logs. Not configurable: the byte
 *  ceiling is the one an operator moves. */
export const HAR_RECORD_MAX_ENTRIES = 50_000;

/** The largest single response body one HAR recording takes, decoded. */
export const HAR_RECORD_MAX_ENTRY_BYTES = 64 * 1024 * 1024;

/** The most bytes heap snapshots and traces of every session may hold in the
 *  daemon at once. Each session's limit still applies on its own. */
export const CAPTURE_GLOBAL_MAX_BYTES = 1024 * 1024 * 1024;

export interface CaptureLimits {
  heapSnapshotBytes: number;
  perfTraceBytes: number;
  downloadBytes: number;
  harRecordBytes: number;
}

const MIB = 1024 * 1024;

/** A positive whole number of MiB from `env[name]`, else `fallback`, cut to
 *  `max`. */
export function mebibytesFrom(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  max = Number.POSITIVE_INFINITY,
): number {
  const raw = env[name]?.trim();
  if (!raw || !/^[0-9]{1,7}$/.test(raw)) return Math.min(fallback, max);
  const n = Number(raw);
  return Math.min(n > 0 ? n : fallback, max);
}

/** The ceilings in bytes for this environment. */
export function captureLimitsFrom(env: NodeJS.ProcessEnv = process.env): CaptureLimits {
  const d = DEFAULT_CAPTURE_LIMITS_MB;
  const m = MAX_CAPTURE_LIMITS_MB;
  return {
    heapSnapshotBytes:
      mebibytesFrom(env, HEAP_SNAPSHOT_MAX_MB_ENV, d.heapSnapshot, m.heapSnapshot) * MIB,
    perfTraceBytes: mebibytesFrom(env, PERF_TRACE_MAX_MB_ENV, d.perfTrace, m.perfTrace) * MIB,
    downloadBytes: mebibytesFrom(env, DOWNLOAD_MAX_MB_ENV, d.download, m.download) * MIB,
    harRecordBytes: mebibytesFrom(env, HAR_RECORD_MAX_MB_ENV, d.harRecord, m.harRecord) * MIB,
  };
}

/** How to raise a limit, for refusal messages: the variable and its maximum. */
export function raiseHint(env: string, maxMb: number): string {
  return `The operator can raise ${env}, up to ${maxMb} MiB.`;
}

/** Bytes held by in-flight heap snapshots and traces across every session. */
export class CaptureBytesInFlight {
  readonly max: number;
  private held = 0;
  constructor(max: number = CAPTURE_GLOBAL_MAX_BYTES) {
    this.max = Number.isFinite(max) && max >= 0 ? max : CAPTURE_GLOBAL_MAX_BYTES;
  }
  /** Take `n` bytes; false (and nothing taken) when it would pass the max or `n` is invalid. */
  reserve(n: number): boolean {
    if (!Number.isFinite(n) || n < 0) return false;
    if (this.held + n > this.max) return false;
    this.held += n;
    return true;
  }
  release(n: number): void {
    if (!Number.isFinite(n) || n <= 0) return;
    this.held = Math.max(0, this.held - n);
  }
  current(): number {
    return this.held;
  }
}

/** The daemon-wide counter the capture tools share. */
export const captureBytesInFlight = new CaptureBytesInFlight();

/** `n` bytes as MiB with one decimal, for messages. */
export function mib(n: number): string {
  return `${(n / MIB).toFixed(1)} MiB`;
}
