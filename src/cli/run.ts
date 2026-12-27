// `browxai run <flow.yaml>`: directly execute an RFC 0006 YAML flow against a
// running browxai daemon over its socket bridge, or validate and print the
// execution plan with `--dry-run`.
//
// Exit codes:
//   0  flow completed (or dry-run plan printed)
//   1  file IO error, YAML/schema/input error, strict stability refusal,
//      assertion failure, or step error
//   2  invalid CLI usage or --param / --params-json error
//   3  daemon unreachable or step timed out
//   4  refused by a daemon capability gate

import { readFileSync, statSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  FlowAssertionError,
  FlowRunError,
  MAX_YAML_BYTES,
  parseFlowDocument,
  planFlowRun,
  runFlow,
  type FlowDryRunPlan,
  type FlowRunResult,
  type FlowStepExecutor,
} from "../flow/index.js";
import { DEFAULT_CAPABILITIES, type Capability } from "../util/capabilities.js";
import { printableJson, printableLine } from "../util/terminal-text.js";
import {
  createDaemonFlowExecutor,
  DaemonCapabilityRefusedError,
  DaemonTransportLostError,
} from "./run-daemon.js";
import { coerceFlowParams, parseRunArgs } from "./run-params.js";
import {
  connectDaemon,
  DaemonUnreachableError,
  detectAppSocket,
  isSetupCompleted,
} from "./shell-connect.js";
import { EXIT } from "./shell-result.js";

export { createDaemonFlowExecutor } from "./run-daemon.js";

export const RUN_USAGE =
  "usage: browxai run <flow.yaml> [flags]\n" +
  "  Execute an RFC 0006 YAML flow directly against a running browxai daemon,\n" +
  "  or validate and print the execution plan with --dry-run.\n" +
  "\n" +
  "  <flow.yaml>          path to the flow YAML file\n" +
  "  --param key=value    typed flow input parameter (repeatable)\n" +
  "  --params-json JSON   flow input parameters as a JSON object\n" +
  "  --session ID         daemon session id (or BROWX_SESSION)\n" +
  "  --socket PATH        daemon socket path (or BROWX_SOCKET)\n" +
  "  --timeout MS         per-step daemon timeout in ms (default 120000)\n" +
  "  --strict-stability   refuse flows with low-stability or overstated locators\n" +
  "  --dry-run            validate flow, resolve inputs, and print plan only\n" +
  "  --json               print structured JSON output on stdout\n" +
  "  --verbose            show socket paths and raw errors on connection failures\n" +
  "\n" +
  "  Exit codes: 0 ok, 1 flow/assertion/IO error, 2 usage/param error,\n" +
  "  3 daemon unreachable or timed out, 4 refused by a capability gate.\n";

export interface RunCliDeps {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly executor?: FlowStepExecutor;
  readonly connect?: typeof connectDaemon;
  readonly appSocket?: () => string | undefined;
  readonly appInstalled?: () => boolean;
  readonly setupCompleted?: () => boolean;
  readonly signal?: AbortSignal;
}

function readFlowFile(
  rawPath: string,
  cwd: string,
): { ok: true; text: string } | { ok: false; error: string } {
  if (rawPath.includes("\0")) {
    return { ok: false, error: "invalid flow path containing null byte" };
  }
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
  if (!stats.isFile()) {
    return { ok: false, error: `"${rawPath}" is not a regular file` };
  }
  if (stats.size > MAX_YAML_BYTES) {
    return {
      ok: false,
      error: `"${rawPath}" exceeds maximum flow size (${MAX_YAML_BYTES} bytes)`,
    };
  }
  try {
    return { ok: true, text: readFileSync(absPath, "utf8") };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `could not read "${rawPath}": ${msg}` };
  }
}

function formatDryRunText(plan: FlowDryRunPlan): string {
  const stalenessDetail =
    plan.staleness.status === "future" && plan.staleness.ageDays !== undefined
      ? `future, ${Math.abs(plan.staleness.ageDays)}d ahead`
      : plan.staleness.ageDays !== undefined
        ? `${plan.staleness.status}, ${plan.staleness.ageDays}d old`
        : plan.staleness.status;
  const lines: string[] = [
    `Dry run plan for flow "${plan.flow}"`,
    ...(plan.description !== undefined ? [`Description: ${plan.description}`] : []),
    ...(plan.recordedAgainst !== undefined
      ? [`Recorded against: ${plan.recordedAgainst} (${stalenessDetail})`]
      : []),
    `Derived capabilities: ${plan.derivedCapabilities.join(", ") || "none"}`,
    `Locator stability: total=${plan.stability.total}, high=${plan.stability.high}, medium=${plan.stability.medium}, low=${plan.stability.low}, snapshotOnly=${plan.stability.unverifiedDurability}`,
    `Resolved inputs: ${JSON.stringify(plan.resolvedInputs)}`,
    `Steps (${plan.steps.length}):`,
  ];
  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    if (step === undefined) continue;
    const targetInfo =
      step.target !== undefined
        ? ` -> ${step.target}${step.selector !== undefined ? ` (${step.selector})` : ""}`
        : "";
    const policyInfo =
      step.onError === "continue"
        ? " [onError=continue]"
        : step.onError === "retry"
          ? ` [onError=retry, retries=${step.retries ?? 0}, delay=${step.retryDelayMs ?? 0}ms]`
          : "";
    lines.push(`  ${i + 1}. [${step.kind}:${step.op}] ${step.id}${targetInfo}${policyInfo}`);
  }
  const outputNames = Object.keys(plan.outputs);
  lines.push(`Outputs: ${outputNames.length > 0 ? outputNames.join(", ") : "none"}`);
  return lines.map(printableLine).join("\n") + "\n";
}

function emitFailure(
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  exitCode: number,
  payload: Record<string, unknown> & { readonly error: string },
): number {
  if (json) {
    stdout(printableJson({ ok: false, ...payload }) + "\n");
  } else {
    stderr(`browxai run: ${printableLine(payload.error)}\n`);
  }
  return exitCode;
}

function classifyRunError(
  err: unknown,
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
): number {
  if (err instanceof FlowAssertionError) {
    return emitFailure(json, stdout, stderr, 1, {
      code: err.code,
      stepId: err.stepId,
      onFail: err.onFail,
      ...(err.attempts > 1 ? { attempts: err.attempts } : {}),
      reason: err.reason,
      error: err.message,
    });
  }
  if (err instanceof FlowRunError) {
    if (err.code === "capability-refused") {
      return emitFailure(json, stdout, stderr, EXIT.refused, {
        code: "capability-refused",
        requiredCapability: err.missingCapabilities[0] ?? "secrets",
        ...(err.missingCapabilities.length > 0
          ? { missingCapabilities: err.missingCapabilities }
          : {}),
        error: err.message,
      });
    }
    const cause = err.cause;
    if (cause instanceof DaemonCapabilityRefusedError) {
      return emitFailure(json, stdout, stderr, EXIT.refused, {
        code: "capability-refused",
        requiredCapability: cause.requiredCapability,
        ...(err.stepId !== undefined ? { stepId: err.stepId } : {}),
        error: cause.message,
      });
    }
    if (cause instanceof DaemonTransportLostError) {
      return emitFailure(json, stdout, stderr, EXIT.unreachable, {
        code: "daemon-unreachable",
        ...(err.stepId !== undefined ? { stepId: err.stepId } : {}),
        error: cause.message,
      });
    }
    return emitFailure(json, stdout, stderr, 1, {
      code: err.code,
      error: err.message,
      ...(err.stepId !== undefined ? { stepId: err.stepId } : {}),
      ...(err.attempts !== undefined && err.attempts > 1 ? { attempts: err.attempts } : {}),
      ...(err.issues.length > 0 ? { issues: err.issues } : {}),
      ...(err.diagnostics.length > 0 ? { diagnostics: err.diagnostics } : {}),
      ...(err.inputErrors.length > 0 ? { inputErrors: err.inputErrors } : {}),
    });
  }
  if (err instanceof DaemonUnreachableError) {
    return emitFailure(json, stdout, stderr, EXIT.unreachable, {
      code: "daemon-unreachable",
      error: err.message,
    });
  }
  return emitFailure(json, stdout, stderr, 1, {
    code: "run-error",
    error: err instanceof Error ? err.message : String(err),
  });
}

function resolveCliGrantedCapabilities(
  env: Readonly<Record<string, string | undefined>>,
  required: readonly Capability[],
): ReadonlySet<Capability> | undefined {
  const raw = env["BROWX_CAPABILITIES"]?.trim();
  if (raw !== undefined && raw.length > 0) {
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0) as Capability[];
    return new Set(items);
  }
  if (required.includes("secrets")) {
    return new Set(DEFAULT_CAPABILITIES);
  }
  return undefined;
}

/** CLI handler for `browxai run`. Returns process exit code. */
export async function runFlowCli(rest: string[], deps: RunCliDeps = {}): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));

  const parsed = parseRunArgs(rest, env);
  if (!parsed.ok) {
    stderr(`browxai run: ${printableLine(parsed.message)}\n${RUN_USAGE}`);
    return EXIT.usage;
  }
  const args = parsed.value;

  const file = readFlowFile(args.flowPath, cwd);
  if (!file.ok) {
    return emitFailure(args.json, stdout, stderr, 1, {
      code: "read-error",
      error: file.error,
    });
  }

  const validated = parseFlowDocument(file.text, { strict: false });
  if (!validated.ok) {
    const firstCode = validated.issues[0]?.code ?? "invalid-flow";
    const summary = validated.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    return emitFailure(args.json, stdout, stderr, 1, {
      code: firstCode,
      error: summary,
      issues: validated.issues,
      ...(validated.stability !== undefined
        ? { diagnostics: validated.stability.diagnostics }
        : {}),
    });
  }

  const coerced = coerceFlowParams(args.params, args.paramsJson, validated.flow.inputs);
  if (!coerced.ok) {
    return emitFailure(args.json, stdout, stderr, EXIT.usage, {
      code: "invalid-params",
      error: coerced.message,
    });
  }

  // Validate stability + resolve inputs before dry-run output or daemon connect.
  let plan: FlowDryRunPlan;
  try {
    plan = planFlowRun(validated.flow, {
      params: coerced.values,
      strictStability: args.strictStability,
    });
  } catch (err) {
    return classifyRunError(err, args.json, stdout, stderr);
  }

  if (args.dryRun) {
    if (args.json) {
      stdout(printableJson(plan) + "\n");
    } else {
      for (const w of plan.warnings) stderr(`browxai run: warning: ${printableLine(w)}\n`);
      stdout(formatDryRunText(plan));
    }
    return EXIT.ok;
  }

  const grantedCapabilities = resolveCliGrantedCapabilities(env, plan.derivedCapabilities);
  if (grantedCapabilities !== undefined) {
    const missing = plan.derivedCapabilities.filter((cap) => !grantedCapabilities.has(cap));
    if (missing.length > 0) {
      return emitFailure(args.json, stdout, stderr, EXIT.refused, {
        code: "capability-refused",
        requiredCapability: missing[0]!,
        missingCapabilities: missing,
        error: `Missing required capability: ${missing.join(", ")}. Grant them in BROWX_CAPABILITIES.`,
      });
    }
  }

  const onWarning = args.json
    ? undefined
    : (w: string) => stderr(`browxai run: warning: ${printableLine(w)}\n`);

  let client: Client | undefined;
  let executor: FlowStepExecutor;
  if (deps.executor !== undefined) {
    executor = deps.executor;
  } else {
    const resolvedSocket = args.socket ?? (deps.appSocket ?? detectAppSocket)();
    const isAppSocket = args.socket === undefined && resolvedSocket !== undefined;
    const connector = deps.connect ?? connectDaemon;
    const appInstalled = isAppSocket || deps.appInstalled?.();
    const setupCompleted = (deps.setupCompleted ?? isSetupCompleted)();
    try {
      client = await connector(resolvedSocket, {
        verbose: args.verbose,
        isAppSocket,
        ...(appInstalled !== undefined ? { appInstalled } : {}),
        setupCompleted,
      });
    } catch (err) {
      return classifyRunError(err, args.json, stdout, stderr);
    }
    executor = createDaemonFlowExecutor(client, {
      ...(args.session !== undefined ? { session: args.session } : {}),
      timeoutMs: args.timeoutMs,
    });
  }

  let result: FlowRunResult;
  try {
    result = await runFlow(validated.flow, {
      params: coerced.values,
      strictStability: args.strictStability,
      ...(grantedCapabilities !== undefined ? { grantedCapabilities } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      executor,
      ...(onWarning !== undefined ? { onWarning } : {}),
    });
  } catch (err) {
    return classifyRunError(err, args.json, stdout, stderr);
  } finally {
    if (client !== undefined) {
      await client.close().catch(() => undefined);
    }
  }

  stdout(printableJson(result) + "\n");
  return EXIT.ok;
}
