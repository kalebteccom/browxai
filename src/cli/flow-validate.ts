// `browxai validate <flow.yaml>`: offline validation and security/stability
// audit for RFC 0006 YAML flow files without launching a browser or daemon.
//
// Exit codes: 0 valid (or --help/-h), 1 validation/parse/IO error, 2 usage error.

import { readFileSync, statSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_FLOW_STALE_DAYS,
  MAX_YAML_BYTES,
  assessFlowStaleness,
  deriveFlowCapabilities,
  parseFlowYaml,
  parseRecordedAgainst,
  resolveStepFailurePolicy,
  secretInputNames,
  validateFlow,
  type FlowFailureMode,
  type FlowOutputType,
  type FlowStalenessAssessment,
  type FlowValidationIssue,
  type LocatorContractReport,
  type LocatorDiagnostic,
  type NormalizedFlowDocument,
} from "../flow/index.js";
import type { Capability } from "../util/capabilities.js";
import { printableJson, printableLine } from "../util/terminal-text.js";

export const VALIDATE_USAGE =
  "usage: browxai validate <flow.yaml> [flags]\n" +
  "  Validate an RFC 0006 YAML flow file offline without launching a browser\n" +
  "  or connecting to a daemon.\n\n" +
  "  <flow.yaml>           path to the flow YAML file\n" +
  "  --strict              refuse low-stability or overstated locators\n" +
  "                        (alias: --strict-stability)\n" +
  "  --json                print a structured JSON report on stdout\n" +
  "  --max-age-days <N>    staleness threshold in days (default 90)\n" +
  "  --now <YYYY-MM-DD>    reference date/UTC timestamp for staleness checks\n" +
  "  --help, -h            print this usage text and exit 0\n\n" +
  "  Exit codes: 0 valid, 1 validation/parse/IO error, 2 usage error.\n";

export interface ValidateCliArgs {
  readonly flowPath: string;
  readonly strict: boolean;
  readonly json: boolean;
  readonly maxAgeDays?: number;
  readonly now?: Date;
}

export type ParseValidateArgsResult =
  | { readonly ok: true; readonly help: true }
  | { readonly ok: true; readonly help: false; readonly value: ValidateCliArgs }
  | { readonly ok: false; readonly message: string };

export interface ValidateCliDeps {
  readonly cwd?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
}

export interface ValidateInputSummary {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly secret: boolean;
  readonly hasDefault: boolean;
  readonly aliasOnly?: true;
}

export interface ValidateSecretPosture {
  readonly count: number;
  readonly names: readonly string[];
  readonly aliasOnly: true;
  readonly executionMode: "daemon-only" | "any";
  readonly standaloneCompileSupported: boolean;
  readonly requiredCapability?: "secrets";
  readonly sinkPolicy?: "sole-value fill only";
}

export interface ValidateOutputSummary {
  readonly name: string;
  readonly type: FlowOutputType;
  readonly from: string;
}

export interface ValidateNonAbortPolicy {
  readonly stepId: string;
  readonly mode: Exclude<FlowFailureMode, "abort">;
  readonly retries?: number;
  readonly retryDelayMs?: number;
}

export interface ValidateSuccessReport {
  readonly ok: true;
  readonly flow: string;
  readonly description?: string;
  readonly recordedAgainst?: string;
  readonly stepCount: number;
  readonly requiredCapabilities: readonly Capability[];
  readonly inputs: readonly ValidateInputSummary[];
  readonly secretInputs: ValidateSecretPosture;
  readonly outputs: readonly ValidateOutputSummary[];
  readonly stability: LocatorContractReport;
  readonly staleness: FlowStalenessAssessment;
  readonly nonAbortFailurePolicies: readonly ValidateNonAbortPolicy[];
  readonly warnings: readonly string[];
}

/** Parse argv tokens after `validate`. Pure; exported for unit tests. */
export function parseValidateArgs(rest: readonly string[]): ParseValidateArgsResult {
  if (rest.some((arg) => arg === "--help" || arg === "-h")) return { ok: true, help: true };

  let flowPath: string | undefined;
  let strict = false;
  let json = false;
  let maxAgeDays: number | undefined;
  let now: Date | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (arg === "--strict" || arg === "--strict-stability") {
      strict = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--max-age-days" || arg.startsWith("--max-age-days=")) {
      const raw = arg === "--max-age-days" ? rest[++i] : arg.slice("--max-age-days=".length);
      if (!raw) return { ok: false, message: "--max-age-days requires a non-negative integer" };
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return {
          ok: false,
          message: `invalid --max-age-days "${raw}" (expected a non-negative integer)`,
        };
      }
      maxAgeDays = parsed;
    } else if (arg === "--now" || arg.startsWith("--now=")) {
      const raw = arg === "--now" ? rest[++i] : arg.slice("--now=".length);
      if (!raw) return { ok: false, message: "--now requires an ISO-8601 date (YYYY-MM-DD)" };
      const parsed = parseRecordedAgainst(raw);
      if (parsed === null) {
        return {
          ok: false,
          message: `invalid --now "${raw}" (expected YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)`,
        };
      }
      now = parsed;
    } else if (arg.startsWith("-")) {
      return { ok: false, message: `unknown flag "${arg}"` };
    } else if (flowPath !== undefined) {
      return { ok: false, message: `unexpected extra argument "${arg}"` };
    } else {
      flowPath = arg;
    }
  }

  if (!flowPath) return { ok: false, message: "missing <flow.yaml> input path" };
  return {
    ok: true,
    help: false,
    value: {
      flowPath,
      strict,
      json,
      ...(maxAgeDays !== undefined ? { maxAgeDays } : {}),
      ...(now !== undefined ? { now } : {}),
    },
  };
}

function readFlowFile(
  rawPath: string,
  cwd: string,
): { ok: true; text: string } | { ok: false; error: string } {
  if (rawPath.includes("\0")) return { ok: false, error: "invalid flow path containing null byte" };
  const absPath = resolve(cwd, rawPath);
  let stats: Stats;
  try {
    stats = statSync(absPath);
  } catch (err) {
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    return {
      ok: false,
      error: `could not read "${rawPath}"${code !== undefined ? ` (${code})` : ""}`,
    };
  }
  if (!stats.isFile()) return { ok: false, error: `"${rawPath}" is not a regular file` };
  if (stats.size > MAX_YAML_BYTES) {
    return { ok: false, error: `"${rawPath}" exceeds maximum flow size (${MAX_YAML_BYTES} bytes)` };
  }
  try {
    return { ok: true, text: readFileSync(absPath, "utf8") };
  } catch (err) {
    return {
      ok: false,
      error: `could not read "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function buildSuccessReport(
  flow: NormalizedFlowDocument,
  stability: LocatorContractReport,
  args: ValidateCliArgs,
): ValidateSuccessReport {
  const requiredCapabilities = deriveFlowCapabilities(flow);
  const staleness = assessFlowStaleness(flow.recordedAgainst, {
    ...(args.now !== undefined ? { now: args.now } : {}),
    ...(args.maxAgeDays !== undefined ? { maxAgeDays: args.maxAgeDays } : {}),
  });
  const secrets = [...secretInputNames(flow.inputs)];
  const inputs: ValidateInputSummary[] = Object.entries(flow.inputs).map(([name, spec]) => ({
    name,
    type: spec.type,
    required: spec.required === true && spec.default === undefined,
    secret: spec.type === "secret",
    hasDefault: spec.default !== undefined,
    ...(spec.type === "secret" ? { aliasOnly: true as const } : {}),
  }));
  const secretInputs: ValidateSecretPosture =
    secrets.length > 0
      ? {
          count: secrets.length,
          names: secrets,
          aliasOnly: true,
          executionMode: "daemon-only",
          standaloneCompileSupported: false,
          requiredCapability: "secrets",
          sinkPolicy: "sole-value fill only",
        }
      : {
          count: 0,
          names: [],
          aliasOnly: true,
          executionMode: "any",
          standaloneCompileSupported: true,
        };
  const outputs: ValidateOutputSummary[] = Object.entries(flow.outputs).map(([name, spec]) => ({
    name,
    type: spec.type,
    from: spec.from,
  }));
  const nonAbortFailurePolicies: ValidateNonAbortPolicy[] = [];
  for (const step of flow.steps) {
    const p = resolveStepFailurePolicy(step);
    if (p.mode === "continue") nonAbortFailurePolicies.push({ stepId: step.id, mode: "continue" });
    else if (p.mode === "retry") {
      nonAbortFailurePolicies.push({
        stepId: step.id,
        mode: "retry",
        retries: p.retries,
        retryDelayMs: p.retryDelayMs,
      });
    }
  }
  const warnings: string[] = [];
  if (staleness.warning !== undefined) warnings.push(staleness.warning);
  for (const d of stability.diagnostics) {
    if (d.severity === "warning") warnings.push(`[${d.code}] ${d.message}`);
  }
  if (requiredCapabilities.includes("eval")) {
    warnings.push(
      '[eval-capability] flow contains eval_js step(s); requires the off-by-default "eval" capability',
    );
  }
  if (secrets.length > 0) {
    warnings.push(
      '[secrets-capability] flow declares type "secret" input(s); requires daemon execution via ' +
        '`browxai run` with the off-by-default "secrets" capability (standalone compile refused)',
    );
  }
  return {
    ok: true,
    flow: flow.name,
    ...(flow.description !== undefined ? { description: flow.description } : {}),
    ...(flow.recordedAgainst !== undefined ? { recordedAgainst: flow.recordedAgainst } : {}),
    stepCount: flow.steps.length,
    requiredCapabilities,
    inputs,
    secretInputs,
    outputs,
    stability,
    staleness,
    nonAbortFailurePolicies,
    warnings,
  };
}

function formatStaleness(s: FlowStalenessAssessment): string {
  const maxDays = s.maxAgeDays ?? DEFAULT_FLOW_STALE_DAYS;
  if (s.status === "unrecorded")
    return `unrecorded (no recordedAgainst date; threshold ${maxDays}d)`;
  if (s.status === "future" && s.ageDays !== undefined) {
    return `future (recordedAgainst=${s.recordedAgainst}, ${Math.abs(s.ageDays)}d ahead)`;
  }
  return `${s.status} (recordedAgainst=${s.recordedAgainst}, ${s.ageDays ?? 0}d old, threshold ${maxDays}d)`;
}

function formatHumanReport(report: ValidateSuccessReport): string {
  const lines: string[] = [`Flow: ${report.flow} (valid)`];
  if (report.description !== undefined) lines.push(`Description: ${report.description}`);
  lines.push(
    `Steps: ${report.stepCount}`,
    `Required capabilities: ${report.requiredCapabilities.join(", ") || "none"}`,
  );
  lines.push(
    report.inputs.length === 0
      ? "Inputs: none"
      : `Inputs (${report.inputs.length}): ${report.inputs
          .map((i) => {
            const t = [i.type, i.required ? "required" : "optional"];
            if (i.secret) t.push("secret, alias-only via register_secret");
            else if (i.hasDefault) t.push("default");
            return `${i.name} (${t.join(", ")})`;
          })
          .join("; ")}`,
  );
  if (report.secretInputs.count > 0) {
    lines.push(
      `Secrets posture: ${report.secretInputs.names.join(", ")} (alias-only, daemon-only via browxai run, standalone compile refused)`,
    );
  }
  lines.push(
    report.outputs.length === 0
      ? "Outputs: none"
      : `Outputs (${report.outputs.length}): ${report.outputs.map((o) => `${o.name} (${o.type} <- ${o.from})`).join("; ")}`,
  );
  const s = report.stability.summary;
  lines.push(
    `Locator stability: total=${s.total}, high=${s.high}, medium=${s.medium}, low=${s.low}, snapshotOnly=${s.unverifiedDurability}`,
    `Staleness: ${formatStaleness(report.staleness)}`,
    report.nonAbortFailurePolicies.length === 0
      ? "Non-abort failure policies: none (all steps fail-closed abort)"
      : `Non-abort failure policies: ${report.nonAbortFailurePolicies
          .map((p) =>
            p.mode === "retry"
              ? `${p.stepId} (retry: retries=${p.retries ?? 0}, delay=${p.retryDelayMs ?? 0}ms)`
              : `${p.stepId} (continue)`,
          )
          .join("; ")}`,
  );
  if (report.warnings.length > 0) {
    lines.push(`Warnings (${report.warnings.length}):`, ...report.warnings.map((w) => `  - ${w}`));
  }
  return lines.map(printableLine).join("\n") + "\n";
}

function emitValidateFailure(
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  payload: {
    readonly code: string;
    readonly error: string;
    readonly issues?: readonly FlowValidationIssue[];
    readonly diagnostics?: readonly LocatorDiagnostic[];
  },
): number {
  if (json) {
    stdout(printableJson({ ok: false, ...payload }) + "\n");
    return 1;
  }
  if (payload.issues && payload.issues.length > 0) {
    stderr(`browxai validate: validation failed (${payload.issues.length} issue(s)):\n`);
    for (const iss of payload.issues) {
      stderr(`${printableLine(`  - ${iss.path} [${iss.code}]: ${iss.message}`)}\n`);
    }
    return 1;
  }
  stderr(`browxai validate: ${printableLine(payload.error)}\n`);
  return 1;
}

/** CLI handler for `browxai validate`. Returns process exit code. */
export function runValidateCli(rest: string[], deps: ValidateCliDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));

  const parsed = parseValidateArgs(rest);
  if (!parsed.ok) {
    stderr(`browxai validate: ${printableLine(parsed.message)}\n${VALIDATE_USAGE}`);
    return Promise.resolve(2);
  }
  if (parsed.help) {
    stdout(VALIDATE_USAGE);
    return Promise.resolve(0);
  }
  const args = parsed.value;
  const file = readFlowFile(args.flowPath, cwd);
  if (!file.ok)
    return Promise.resolve(
      emitValidateFailure(args.json, stdout, stderr, { code: "read-error", error: file.error }),
    );

  let raw: unknown;
  try {
    raw = parseFlowYaml(file.text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Promise.resolve(
      emitValidateFailure(args.json, stdout, stderr, {
        code: "yaml-parse-error",
        error: message,
        issues: [{ code: "yaml-parse-error", path: "$", message }],
      }),
    );
  }

  const validated = validateFlow(raw, { strict: args.strict });
  if (!validated.ok) {
    return Promise.resolve(
      emitValidateFailure(args.json, stdout, stderr, {
        code: validated.issues[0]?.code ?? "invalid-flow",
        error: validated.issues.map((i) => `${i.path}: ${i.message}`).join("; "),
        issues: validated.issues,
        ...(validated.stability !== undefined
          ? { diagnostics: validated.stability.diagnostics }
          : {}),
      }),
    );
  }

  const report = buildSuccessReport(validated.flow, validated.stability, args);
  stdout(args.json ? printableJson(report) + "\n" : formatHumanReport(report));
  return Promise.resolve(0);
}
