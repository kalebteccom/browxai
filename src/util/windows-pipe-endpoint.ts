// Daemon Windows named-pipe endpoint discovery file schema and parser
// (`%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json`, RFC 0028 section 5.1).
//
// Contains zero secrets or tokens: only schema version, hardened daemon pipe
// name (`\\.\pipe\browxai-daemon-<sid-hash>-<nonce>`), listener PID, listener
// process creation timestamp (`processStartTime`, 64-bit 100ns FILETIME ticks),
// and UTC `startedAt` timestamp (capped at 4 KiB).

import { win32 } from "node:path";
import { getEnvValue, isWin32DriveAbsoluteDir } from "./win32-fs.js";
import { parseHardenedWindowsPipeName } from "./windows-pipe.js";

/** Maximum permitted size of `pipe-endpoint.json` in bytes (RFC 0028 section 5.1). */
export const MAX_PIPE_ENDPOINT_BYTES = 4096;

/** Current schema version for `pipe-endpoint.json`. */
export const PIPE_ENDPOINT_VERSION = 1;

const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]00:00)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const POSITIVE_U64_RE = /^[1-9]\d{0,19}$/;
const ALLOWED_KEYS = new Set(["version", "pipe", "pid", "processStartTime", "startedAt"]);

function isValidUtcIsoTimestamp(value: string): boolean {
  const m = UTC_ISO_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day &&
    d.getUTCHours() === hour &&
    d.getUTCMinutes() === minute &&
    d.getUTCSeconds() === second
  );
}

export interface PipeEndpointRecord {
  readonly version: 1;
  readonly pipe: string;
  /** Rust listener PID (matched against `GetNamedPipeServerProcessId`). */
  readonly pid: number;
  /** Listener process creation time in 100ns FILETIME ticks (defeats PID reuse). */
  readonly processStartTime: string;
  readonly startedAt: string;
}

/** Default path of the daemon discovery file on Windows (`%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json`). */
export function defaultWindowsPipeEndpointPath(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = getEnvValue(env, "LOCALAPPDATA", "win32")?.trim();
  if (!localAppData) {
    throw new Error("LOCALAPPDATA is not set; cannot locate pipe-endpoint.json");
  }
  if (CONTROL_CHAR_RE.test(localAppData) || !isWin32DriveAbsoluteDir(localAppData)) {
    throw new Error(
      "LOCALAPPDATA must be an absolute Windows drive path without control characters",
    );
  }
  return win32.join(localAppData, "Browxai", "run", "pipe-endpoint.json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when `value` is a positive unsigned 64-bit decimal timestamp string. */
export function isValidProcessStartTime(value: string): boolean {
  if (!POSITIVE_U64_RE.test(value)) return false;
  try {
    const parsed = BigInt(value);
    return parsed > 0n && parsed <= 0xffff_ffff_ffff_ffffn;
  } catch {
    return false;
  }
}

export interface ParsePipeEndpointOptions {
  /** Expected 16-char lowercase hex SID hash for the current user. */
  readonly expectedSidHash?: string;
}

/** Parse and strictly validate `pipe-endpoint.json` (<= 4 KiB, zero unknown keys). */
export function parsePipeEndpointJson(
  raw: string | Buffer,
  opts: ParsePipeEndpointOptions = {},
): PipeEndpointRecord {
  const byteLength = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
  if (byteLength === 0) throw new Error("pipe-endpoint.json is empty");
  if (byteLength > MAX_PIPE_ENDPOINT_BYTES) {
    throw new Error(`pipe-endpoint.json exceeds ${MAX_PIPE_ENDPOINT_BYTES} bytes`);
  }
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("pipe-endpoint.json is not valid JSON");
  }
  if (!isPlainRecord(parsed)) throw new Error("pipe-endpoint.json must be a JSON object");
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_KEYS.has(key)) {
      const safeKey = key.replace(/[^\x20-\x7e]/g, "?").slice(0, 32);
      throw new Error(`pipe-endpoint.json contains unexpected field "${safeKey}"`);
    }
  }
  const { version, pipe, pid, processStartTime, startedAt } = parsed;
  if (version !== PIPE_ENDPOINT_VERSION) {
    throw new Error("pipe-endpoint.json has unsupported schema version");
  }
  if (typeof pipe !== "string") throw new Error("pipe-endpoint.json pipe must be a string");
  const parsedPipe = parseHardenedWindowsPipeName(pipe);
  if (!parsedPipe || parsedPipe.role !== "daemon") {
    throw new Error("pipe-endpoint.json pipe must be a hardened daemon pipe path");
  }
  if (opts.expectedSidHash !== undefined && parsedPipe.sidHash !== opts.expectedSidHash) {
    throw new Error("pipe-endpoint.json pipe SID hash does not match current user");
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0xffff_ffff) {
    throw new Error("pipe-endpoint.json pid must be a positive 32-bit integer");
  }
  if (typeof processStartTime !== "string" || !isValidProcessStartTime(processStartTime)) {
    throw new Error("pipe-endpoint.json processStartTime must be a positive u64 decimal string");
  }
  if (typeof startedAt !== "string" || !isValidUtcIsoTimestamp(startedAt)) {
    throw new Error("pipe-endpoint.json startedAt must be a UTC ISO-8601 timestamp");
  }
  return { version: 1, pipe, pid, processStartTime, startedAt };
}

/** Serialize a validated `PipeEndpointRecord` to JSON (<= 4 KiB). */
export function serializePipeEndpointJson(record: PipeEndpointRecord): string {
  const json = JSON.stringify({
    version: record.version,
    pipe: record.pipe,
    pid: record.pid,
    processStartTime: record.processStartTime,
    startedAt: record.startedAt,
  });
  parsePipeEndpointJson(json);
  return json;
}
