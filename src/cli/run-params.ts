// Argument and typed parameter parsing for `browxai run <flow.yaml>`.
//
// Pure: no filesystem or socket I/O. Coerces `--param key=value` pairs strictly
// against the flow's declared `inputs` schema, parses `--params-json`, rejects
// unknown and prototype-polluting keys fail-closed, and validates `type: "secret"`
// inputs as `register_secret` alias handles without ever echoing rejected values.

import {
  DENIED_IDENTIFIERS,
  isValidSecretAlias,
  matchesInputType,
  type FlowInputScalar,
  type FlowInputSpec,
} from "../flow/index.js";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, SESSION_ENV, SOCKET_ENV } from "./shell-args.js";

export interface RawParamEntry {
  readonly key: string;
  readonly rawValue: string;
}

export interface RunCliArgs {
  readonly flowPath: string;
  readonly params: readonly RawParamEntry[];
  readonly paramsJson?: string;
  readonly session?: string;
  readonly socket?: string;
  readonly timeoutMs: number;
  readonly strictStability: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly verbose: boolean;
}

export type ParseRunArgsResult =
  | { readonly ok: true; readonly value: RunCliArgs }
  | { readonly ok: false; readonly message: string };

export type CoerceParamsResult =
  | { readonly ok: true; readonly values: Record<string, FlowInputScalar> }
  | { readonly ok: false; readonly message: string };

function cleanEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function parseParamPair(
  raw: string,
): { ok: true; entry: RawParamEntry } | { ok: false; message: string } {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    return { ok: false, message: "--param expects key=value" };
  }
  const key = raw.slice(0, eq).trim();
  if (key.length === 0) {
    return { ok: false, message: "--param key must not be empty" };
  }
  const rawValue = raw.slice(eq + 1);
  return { ok: true, entry: { key, rawValue } };
}

function parseTimeoutMs(
  raw: string | undefined,
): { ok: true; value: number } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: DEFAULT_TIMEOUT_MS };
  if (!/^\d+$/.test(raw)) {
    return { ok: false, message: "--timeout takes whole milliseconds (0 for longest wait)" };
  }
  const ms = Number(raw);
  return { ok: true, value: ms === 0 ? MAX_TIMEOUT_MS : Math.min(ms, MAX_TIMEOUT_MS) };
}

/** Parse argv tokens after `run`. Pure; exported for unit tests. */
export function parseRunArgs(
  rest: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): ParseRunArgsResult {
  let flowPath: string | undefined;
  const params: RawParamEntry[] = [];
  let paramsJson: string | undefined;
  let sessionFlag: string | undefined;
  let socketFlag: string | undefined;
  let timeoutRaw: string | undefined;
  let strictStability = false;
  let dryRun = false;
  let json = false;
  let verbose = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) continue;

    if (arg === "--param") {
      const next = rest[i + 1];
      if (next === undefined) {
        return { ok: false, message: "--param requires key=value" };
      }
      const pair = parseParamPair(next);
      if (!pair.ok) return pair;
      params.push(pair.entry);
      i += 1;
      continue;
    }
    if (arg.startsWith("--param=")) {
      const pair = parseParamPair(arg.slice("--param=".length));
      if (!pair.ok) return pair;
      params.push(pair.entry);
      continue;
    }
    if (arg === "--params-json") {
      const next = rest[i + 1];
      if (next === undefined || next.length === 0) {
        return { ok: false, message: "--params-json requires a JSON object" };
      }
      paramsJson = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--params-json=")) {
      const val = arg.slice("--params-json=".length);
      if (val.length === 0) {
        return { ok: false, message: "--params-json requires a JSON object" };
      }
      paramsJson = val;
      continue;
    }
    if (arg === "--session") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--") || next.trim().length === 0) {
        return { ok: false, message: "--session requires a session id" };
      }
      sessionFlag = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--session=")) {
      const val = arg.slice("--session=".length).trim();
      if (val.length === 0) return { ok: false, message: "--session requires a session id" };
      sessionFlag = val;
      continue;
    }
    if (arg === "--socket") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--") || next.trim().length === 0) {
        return { ok: false, message: "--socket requires a socket path" };
      }
      socketFlag = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--socket=")) {
      const val = arg.slice("--socket=".length).trim();
      if (val.length === 0) return { ok: false, message: "--socket requires a socket path" };
      socketFlag = val;
      continue;
    }
    if (arg === "--timeout") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return { ok: false, message: "--timeout requires milliseconds" };
      }
      timeoutRaw = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--timeout=")) {
      timeoutRaw = arg.slice("--timeout=".length);
      continue;
    }
    if (arg === "--strict-stability") {
      strictStability = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--verbose") {
      verbose = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `unknown flag "${arg}"` };
    }
    if (flowPath !== undefined) {
      return { ok: false, message: `unexpected extra argument "${arg}"` };
    }
    flowPath = arg;
  }

  if (flowPath === undefined || flowPath.length === 0) {
    return { ok: false, message: "missing <flow.yaml> input path" };
  }
  const timeout = parseTimeoutMs(timeoutRaw);
  if (!timeout.ok) return timeout;

  const session = sessionFlag ?? cleanEnv(env[SESSION_ENV]);
  const socket = socketFlag ?? cleanEnv(env[SOCKET_ENV]);

  return {
    ok: true,
    value: {
      flowPath,
      params,
      ...(paramsJson !== undefined ? { paramsJson } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(socket !== undefined ? { socket } : {}),
      timeoutMs: timeout.value,
      strictStability,
      dryRun,
      json,
      verbose,
    },
  };
}

function coerceSingleParam(
  key: string,
  rawValue: string,
  spec: FlowInputSpec,
): { ok: true; value: FlowInputScalar } | { ok: false; message: string } {
  if (spec.type === "secret") {
    if (!isValidSecretAlias(rawValue)) {
      return {
        ok: false,
        message:
          `invalid secret alias for --param ${key}: type "secret" requires a registered secret name ` +
          "matching /^[A-Z][A-Z0-9_]*$/ from register_secret({ name, value }); never pass a raw secret value",
      };
    }
    return { ok: true, value: rawValue };
  }
  if (spec.type === "string") {
    return { ok: true, value: rawValue };
  }
  if (spec.type === "boolean") {
    if (rawValue === "true") return { ok: true, value: true };
    if (rawValue === "false") return { ok: true, value: false };
    return {
      ok: false,
      message: `invalid boolean for --param ${key}: expected "true" or "false", got "${rawValue}"`,
    };
  }
  // number
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: `invalid number for --param ${key}: empty value` };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      message: `invalid number for --param ${key}: "${rawValue}" is not a finite number`,
    };
  }
  return { ok: true, value: parsed };
}

function describeJsonValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite number";
  return typeof value;
}

/** Merge `--params-json` and repeatable `--param key=value` entries with strict
 *  typing driven by the flow's declared `inputs` schema. Refuses unknown keys
 *  and prototype-polluting keys (`__proto__`, `constructor`, `prototype`). */
export function coerceFlowParams(
  entries: readonly RawParamEntry[],
  paramsJson: string | undefined,
  inputSpecs: Readonly<Record<string, FlowInputSpec>>,
): CoerceParamsResult {
  const values: Record<string, FlowInputScalar> = {};

  if (paramsJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(paramsJson);
    } catch {
      return { ok: false, message: "--params-json is not valid JSON" };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, message: "--params-json must be a JSON object" };
    }
    const obj = parsed as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (DENIED_IDENTIFIERS.has(key)) {
        return { ok: false, message: `forbidden parameter key "${key}" in --params-json` };
      }
      if (!Object.prototype.hasOwnProperty.call(inputSpecs, key)) {
        return { ok: false, message: `unknown parameter "${key}" in --params-json` };
      }
      const spec = inputSpecs[key]!;
      const val = obj[key];
      if (spec.type === "secret") {
        if (!isValidSecretAlias(val)) {
          return {
            ok: false,
            message:
              `invalid secret alias for "${key}" in --params-json: type "secret" requires a registered secret name ` +
              "matching /^[A-Z][A-Z0-9_]*$/ from register_secret({ name, value }); never pass a raw secret value",
          };
        }
        values[key] = val;
        continue;
      }
      if (!matchesInputType(val, spec.type)) {
        return {
          ok: false,
          message: `invalid value for "${key}" in --params-json: expected ${spec.type}, got ${describeJsonValue(val)}`,
        };
      }
      values[key] = val;
    }
  }

  for (const { key, rawValue } of entries) {
    if (DENIED_IDENTIFIERS.has(key)) {
      return { ok: false, message: `forbidden parameter key "${key}"` };
    }
    if (!Object.prototype.hasOwnProperty.call(inputSpecs, key)) {
      return { ok: false, message: `unknown parameter "${key}"` };
    }
    const spec = inputSpecs[key]!;
    const coerced = coerceSingleParam(key, rawValue, spec);
    if (!coerced.ok) return coerced;
    values[key] = coerced.value;
  }

  return { ok: true, values };
}
