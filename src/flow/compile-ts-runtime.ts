// Self-contained runtime helper emitters embedded into compiled RFC 0006
// TypeScript and MCP modules. Kept separate from step lowering so each module
// has one reason to change and stays well below the repository's 450-line cap.

import { jsString } from "./compile-shared.js";
import { emitActionStateHelpers } from "./compile-ts-ancestors.js";
import {
  DISPATCH_MARKER,
  ELEMENT_ACTION_TIMEOUT,
  NOT_READY_MARKER,
  RESOLVED_MARKER,
  RESOLVED_MARKUP,
  WAITING_LINE,
} from "./dispatch.js";
import type { ResolvedStepFailurePolicy } from "./failure-policy.js";

export interface RuntimeHelperFlags {
  usesLocatorHelper: boolean;
  usesElementBagHelper: boolean;
  usesActionState: boolean;
  usesPredicateHelper: boolean;
  usesRequireInputHelper: boolean;
  usesContinueHelper: boolean;
  usesRetryHelper: boolean;
  usesRequireOutputHelper: boolean;
  usesResendGuard: boolean;
  usesRegexHelper: boolean;
}

export interface WrapStepPolicyArgs {
  readonly stepId: string;
  readonly policy: ResolvedStepFailurePolicy;
  readonly innerLines: readonly string[];
  readonly kind: "action" | "read" | "assert";
  readonly outputVar?: string;
  readonly attemptVar?: string;
  /** Set for a step that acts on the page: it is retried only when the failure
   *  shows that nothing was dispatched. */
  readonly guardResend?: boolean;
}

/** Wrap lowered step statements with non-abort `continue` or bounded `retry`
 *  runtime control flow while preserving output bindings fail-closed. */
export function wrapStepLinesWithFailurePolicy(args: WrapStepPolicyArgs): string[] {
  const { stepId, policy, innerLines, kind, outputVar, attemptVar } = args;
  const indented = innerLines.map((line) => `  ${line}`);
  if (policy.mode === "continue") {
    if (kind === "assert" && outputVar !== undefined) {
      return [
        `let ${outputVar} = false;`,
        "try {",
        ...indented,
        `  ${outputVar} = true;`,
        "} catch (err) {",
        `  recordFlowStepError(${jsString(stepId)}, err, options?.onStepError);`,
        "}",
      ];
    }
    if (kind === "read" && outputVar !== undefined && attemptVar !== undefined) {
      return [
        `let ${outputVar}: unknown = undefined;`,
        "try {",
        ...indented,
        `  ${outputVar} = ${attemptVar};`,
        "} catch (err) {",
        `  recordFlowStepError(${jsString(stepId)}, err, options?.onStepError);`,
        "}",
      ];
    }
    return [
      "try {",
      ...indented,
      "} catch (err) {",
      `  recordFlowStepError(${jsString(stepId)}, err, options?.onStepError);`,
      "}",
    ];
  }
  if (policy.mode === "retry") {
    const callHead =
      outputVar !== undefined
        ? `const ${outputVar} = await runFlowStepWithRetry(`
        : "await runFlowStepWithRetry(";
    const returnLine = attemptVar !== undefined ? [`  return ${attemptVar};`] : [];
    return [
      callHead,
      `  ${jsString(stepId)},`,
      `  ${policy.retries},`,
      `  ${policy.retryDelayMs},`,
      "  async () => {",
      ...indented.map((line) => `  ${line}`),
      ...returnLine.map((line) => `  ${line}`),
      "  },",
      "  options?.onStepError,",
      ...(args.guardResend ? ["  flowFailedBeforeDispatch,"] : []),
      ");",
    ];
  }
  return [...innerLines];
}

/** Emit self-contained runtime helper functions needed by lowered flow steps. */
export function emitRuntimeHelpers(flags: RuntimeHelperFlags): string[] {
  const lines: string[] = [];
  if (flags.usesRequireInputHelper) {
    lines.push(
      "function requireFlowInput(inputs: object, name: string): string {",
      "  const val = (inputs as Record<string, unknown>)[name];",
      '  if (val === undefined) throw new Error("Missing optional input required by template: " + name);',
      '  return typeof val === "string" || typeof val === "number" || typeof val === "boolean" ? String(val) : JSON.stringify(val);',
      "}",
      "",
    );
  }
  if (flags.usesLocatorHelper) {
    lines.push(
      "interface FlowLocatorMeta {",
      '  stability: "high" | "medium" | "low";',
      '  durability: "snapshot-only" | "verified-durable";',
      '  onMiss: "refuse" | "warn" | "wait";',
      "  fallback?: string;",
      "}",
      "",
      "async function resolveFlowLocator(",
      "  name: string,",
      "  locator: Locator,",
      "  meta: FlowLocatorMeta,",
      "): Promise<Locator> {",
      "  const count = await locator.count();",
      "  if (count > 1) {",
      "    throw new Error(",
      '      "locator $" + name + " matched " + String(count) + " elements (expected exactly 1); refusing to guess",',
      "    );",
      "  }",
      '  if (count === 0 && meta.onMiss !== "wait") {',
      '    const fallbackNote = meta.fallback ? " (fallback: " + meta.fallback + ")" : "";',
      '    const msg = "locator $" + name + " matched 0 elements (stability=" + meta.stability + ", durability=" + meta.durability + ", onMiss=" + meta.onMiss + ")" + fallbackNote;',
      '    if (meta.onMiss === "refuse") throw new Error(msg);',
      "    console.warn(msg);",
      "  }",
      "  return locator;",
      "}",
      "",
    );
  }
  if (flags.usesActionState) lines.push(...emitActionStateHelpers());
  if (flags.usesElementBagHelper) {
    const prior = flags.usesActionState ? ", prior?: FlowPriorAction" : "";
    lines.push(
      "interface FlowElementBag {",
      "  element: {",
      "    displayText: string;",
      "    value: string | null;",
      "    ownerControl: { displayTextAfter: string; changed?: boolean };",
      "    container: { rowText?: string };",
      "  };",
      "}",
      "",
      "async function readFlowElementBag(locator: Locator" + prior + "): Promise<FlowElementBag> {",
      '  const displayText = (await locator.innerText().catch(() => "")).trim();',
      // The `value` property as the runner reads it, for any element that has one.
      "  const raw = await locator.evaluate((el) => (el as unknown as { value?: unknown }).value).catch(() => undefined);",
      "  const value = raw === undefined || raw === null ? null : String(raw);",
      ...(flags.usesActionState
        ? [
            "  const after = prior ? await readFlowAncestors(prior.locator) : {};",
            "  const owned = prior !== undefined && (prior.ownerText !== undefined || after.ownerText !== undefined);",
            "  const changed = owned ? after.ownerText !== prior.ownerText : undefined;",
          ]
        : []),
      "  return {",
      "    element: {",
      "      displayText,",
      "      value,",
      "      ownerControl: { displayTextAfter: displayText" +
        (flags.usesActionState ? ", changed" : "") +
        " },",
      "      container: {" + (flags.usesActionState ? " rowText: after.rowText " : "") + "},",
      "    },",
      "  };",
      "}",
      "",
    );
  }
  if (flags.usesRegexHelper) {
    lines.push(
      "// A match over page text is stopped after 250 ms, as `browxai run` does.",
      "function testFlowRegex(pattern: string, text: string): boolean {",
      "  try {",
      "    const slot = createContext({ re: new RegExp(pattern), text });",
      '    return new Script("re.test(text)").runInContext(slot, { timeout: 250 }) === true;',
      "  } catch {",
      "    return false;",
      "  }",
      "}",
      "",
    );
  }
  if (flags.usesPredicateHelper) {
    lines.push(
      "interface FlowPredicateNode {",
      "  kind: string;",
      "  key?: string;",
      "  value?: string | number | boolean | null;",
      "  lo?: number;",
      "  hi?: number;",
      "  predicates?: FlowPredicateNode[];",
      "}",
      "",
      'const DENIED_PREDICATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);',
      "",
      "function resolveFlowPredicateKey(data: unknown, key: string): unknown {",
      "  let cur: unknown = data;",
      '  for (const part of key.split(".")) {',
      "    if (cur === null || cur === undefined || DENIED_PREDICATE_KEYS.has(part)) return undefined;",
      '    if (part === "length" && (Array.isArray(cur) || typeof cur === "string")) {',
      "      cur = cur.length;",
      "      continue;",
      "    }",
      '    if (typeof cur !== "object") return undefined;',
      "    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;",
      "    cur = (cur as Record<string, unknown>)[part];",
      "  }",
      "  return cur;",
      "}",
      "",
      "function flowContains(haystack: unknown, needle: unknown): boolean {",
      '  if (typeof needle !== "string" && typeof needle !== "number") return false;',
      "  const n = String(needle);",
      '  if (typeof haystack === "string") return haystack.includes(n);',
      "  return Array.isArray(haystack) && haystack.some((item) => item === needle || String(item) === n);",
      "}",
      "",
      "function evalFlowPredicate(node: FlowPredicateNode, data: unknown): boolean {",
      '  if (node.kind === "and") return (node.predicates ?? []).every((c) => evalFlowPredicate(c, data));',
      '  if (node.kind === "or") return (node.predicates ?? []).some((c) => evalFlowPredicate(c, data));',
      '  if (node.kind === "not") {',
      "    const child = node.predicates?.[0];",
      "    return child !== undefined && !evalFlowPredicate(child, data);",
      "  }",
      '  const actual = resolveFlowPredicateKey(data, node.key ?? "");',
      "  switch (node.kind) {",
      '    case "equals": return actual === (node.value ?? null);',
      '    case "notEquals": return actual !== (node.value ?? null);',
      '    case "contains": return flowContains(actual, node.value);',
      '    case "notContains": return !flowContains(actual, node.value);',
      '    case "gt": return typeof actual === "number" && typeof node.value === "number" && actual > node.value;',
      '    case "lt": return typeof actual === "number" && typeof node.value === "number" && actual < node.value;',
      '    case "gte": return typeof actual === "number" && typeof node.value === "number" && actual >= node.value;',
      '    case "lte": return typeof actual === "number" && typeof node.value === "number" && actual <= node.value;',
      '    case "between": return typeof actual === "number" && typeof node.lo === "number" && typeof node.hi === "number" && actual >= node.lo && actual <= node.hi;',
      flags.usesRegexHelper
        ? '    case "matches": return typeof actual === "string" && typeof node.value === "string" && testFlowRegex(node.value, actual);'
        : "",
      '    case "exists": return actual !== undefined && actual !== null;',
      "    default: return false;",
      "  }",
      "}",
      "",
    );
  }
  if (flags.usesContinueHelper || flags.usesRetryHelper) {
    lines.push(
      "export interface FlowStepError {",
      "  stepId: string;",
      '  mode: "continue" | "retry";',
      "  message: string;",
      "  attempts: number;",
      "  recovered: boolean;",
      "}",
      "",
      "export interface FlowRunOptions {",
      "  onStepError?: (error: FlowStepError) => void;",
      "}",
      "",
    );
  }
  if (flags.usesContinueHelper) {
    lines.push(
      "function recordFlowStepError(",
      "  stepId: string,",
      "  err: unknown,",
      "  onStepError?: (error: FlowStepError) => void,",
      "): void {",
      "  // A refusal stops the flow whatever the step's policy says.",
      '  if (err instanceof Error && err.name === "FlowRefusalError") throw err;',
      "  const message = err instanceof Error ? err.message : String(err);",
      '  const rec: FlowStepError = { stepId, mode: "continue", message, attempts: 1, recovered: false };',
      '  console.warn("[step-continued] step " + stepId + " failed: " + message + "; continuing flow");',
      "  onStepError?.(rec);",
      "}",
      "",
    );
  }
  if (flags.usesRetryHelper) {
    lines.push(
      "async function runFlowStepWithRetry<T>(",
      "  stepId: string,",
      "  retries: number,",
      "  delayMs: number,",
      "  fn: () => Promise<T>,",
      "  onStepError?: (error: FlowStepError) => void,",
      "  mayResend: (err: unknown) => boolean = () => true,",
      "): Promise<T> {",
      "  const maxAttempts = retries + 1;",
      "  let lastErr: unknown;",
      "  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {",
      "    try {",
      "      const res = await fn();",
      "      if (attempt > 1) {",
      "        const message = lastErr instanceof Error ? lastErr.message : String(lastErr);",
      '        const rec: FlowStepError = { stepId, mode: "retry", message, attempts: attempt, recovered: true };',
      '        console.warn("[step-retried] step " + stepId + " succeeded on attempt " + String(attempt) + "/" + String(maxAttempts) + ": " + message);',
      "        onStepError?.(rec);",
      "      }",
      "      return res;",
      "    } catch (err) {",
      "      lastErr = err;",
      '      if (err instanceof Error && err.name === "FlowRefusalError") throw err;',
      "      if (attempt >= maxAttempts || !mayResend(err)) throw err;",
      "      if (delayMs > 0) {",
      "        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));",
      "      }",
      "    }",
      "  }",
      "  throw lastErr;",
      "}",
      "",
    );
  }
  if (flags.usesResendGuard) {
    lines.push(
      "// True only for a failure that stopped before the action reached the page.",
      "function flowFailedBeforeDispatch(err: unknown): boolean {",
      "  const message = err instanceof Error ? err.message : String(err);",
      '  if (message.startsWith("locator $")) return true;',
      `  if (!${String(ELEMENT_ACTION_TIMEOUT)}.test(message) || ${String(DISPATCH_MARKER)}.test(message)) return false;`,
      `  return !${String(RESOLVED_MARKER)}.test(message) || ${String(NOT_READY_MARKER)}.test(message.replace(${String(RESOLVED_MARKUP)}, "").replace(${String(WAITING_LINE)}, ""));`,
      "}",
      "",
    );
  }
  if (flags.usesRequireOutputHelper) {
    lines.push(
      "function requireFlowStepOutput(outputName: string, stepId: string, value: unknown): unknown {",
      "  if (value === undefined) {",
      '    throw new Error("output " + JSON.stringify(outputName) + " references step " + JSON.stringify(stepId) + " which produced no result");',
      "  }",
      "  return value;",
      "}",
      "",
    );
  }
  return lines;
}
