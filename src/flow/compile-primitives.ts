// Low-level codegen, escaping, identifier, template, and locator primitives
// shared by RFC 0006 flow compiler targets (TypeScript and MCP).
//
// Pure TypeScript with zero `playwright-core` imports.

import { locatorRole } from "../util/locator-role.js";
import { parseTemplateSegments, type FlowInputSpec } from "./interpolation.js";
import type { LocatorDiagnostic } from "./stability.js";
import type { FlowOutputType, FlowValidationIssue } from "./types.js";

export type FlowCompileErrorCode =
  | "invalid-flow"
  | "strict-stability-refused"
  | "secret-input-unsafe-sink"
  | "secret-input-requires-daemon"
  | "unsafe-identifier"
  | "unsupported-target";

export class FlowCompileError extends Error {
  readonly code: FlowCompileErrorCode;
  readonly issues: readonly FlowValidationIssue[];
  readonly diagnostics: readonly LocatorDiagnostic[];

  constructor(
    code: FlowCompileErrorCode,
    message: string,
    details: {
      issues?: readonly FlowValidationIssue[];
      diagnostics?: readonly LocatorDiagnostic[];
    } = {},
  ) {
    super(message);
    this.name = "FlowCompileError";
    this.code = code;
    this.issues = details.issues ?? [];
    this.diagnostics = details.diagnostics ?? [];
  }
}

export const DENIED_IDENTIFIERS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const JS_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "arguments",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isUnsafeIdentifier(name: string): boolean {
  return DENIED_IDENTIFIERS.has(name);
}

/** Escape JS/TS LineTerminators (U+2028, U+2029) left raw by JSON.stringify. */
export function jsJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Injection-safe double-quoted TypeScript string literal. */
export function jsString(value: string): string {
  return jsJson(value);
}

/** Sanitize untrusted text before placing it inside a `//` or JSDoc comment so
 *  newlines, Unicode line terminators, or `*` + `/` cannot break out into code. */
export function commentSafe(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\*\//g, "* /");
}

export function propKey(name: string): string {
  if (SIMPLE_IDENT_RE.test(name) && !JS_RESERVED_WORDS.has(name) && !DENIED_IDENTIFIERS.has(name)) {
    return name;
  }
  return jsString(name);
}

export function propAccess(objExpr: string, name: string): string {
  if (SIMPLE_IDENT_RE.test(name) && !JS_RESERVED_WORDS.has(name) && !DENIED_IDENTIFIERS.has(name)) {
    return `${objExpr}.${name}`;
  }
  return `${objExpr}[${jsString(name)}]`;
}

export function toPascalIdentifier(raw: string, fallback: string): string {
  const words = raw
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0);
  if (words.length === 0) return fallback;
  const joined = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
  const safe = /^[A-Za-z_]/.test(joined) ? joined : `${fallback}${joined}`;
  return JS_RESERVED_WORDS.has(safe) || DENIED_IDENTIFIERS.has(safe) ? `${safe}Flow` : safe;
}

export function toCamelIdentifier(raw: string, fallback: string): string {
  const pascal = toPascalIdentifier(raw, fallback);
  const camel = pascal.charAt(0).toLowerCase() + pascal.slice(1);
  return JS_RESERVED_WORDS.has(camel) || DENIED_IDENTIFIERS.has(camel) ? `${camel}Flow` : camel;
}

export function toSafeFilenameSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 64) : "flow";
}

export function toMcpToolName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (cleaned.length === 0) return "run_flow";
  return /^[A-Za-z0-9]/.test(cleaned) ? cleaned.slice(0, 64) : `flow_${cleaned.slice(0, 58)}`;
}

export function stepVarName(stepId: string, used: Set<string>): string {
  const cleaned = stepId.replace(/[^A-Za-z0-9_]/g, "_");
  const base = `step_${cleaned}`;
  let candidate = base;
  // cap: at most used.size collisions before a free suffix is found.
  for (let n = 2; used.has(candidate); n += 1) {
    candidate = `${base}_${n}`;
  }
  used.add(candidate);
  return candidate;
}

export function outputTsType(kind: FlowOutputType): string {
  switch (kind) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return "unknown[]";
    case "object":
      return "Record<string, unknown>";
  }
}

export function inputIsRequired(spec: FlowInputSpec): boolean {
  return spec.required === true && spec.default === undefined;
}

/** Lower a flow template string into a safe TypeScript string expression using
 *  the single-source-of-truth `parseTemplateSegments` parser. Every literal
 *  piece uses `jsString(...)`; input references read `resolvedInputs` directly
 *  (or via `requireFlowInput` for optional inputs without defaults). */
export function lowerTemplateExpr(
  template: string,
  inputs: Readonly<Record<string, FlowInputSpec>>,
  inputsVar = "resolvedInputs",
): string {
  const segments = parseTemplateSegments(template);
  if (segments.length === 0) return jsString("");
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "literal") {
      parts.push(jsString(seg.value));
      continue;
    }
    const spec = inputs[seg.name];
    if (spec?.type === "secret") {
      throw new FlowCompileError(
        "secret-input-requires-daemon",
        `cannot lower secret input "${seg.name}" into standalone Playwright code; ` +
          "execute this flow with `browxai run` against a `browxai serve --socket` daemon",
      );
    }
    const alwaysDefined =
      spec !== undefined && (spec.required === true || spec.default !== undefined);
    const expr = alwaysDefined
      ? `String(${propAccess(inputsVar, seg.name)})`
      : `requireFlowInput(${inputsVar}, ${jsString(seg.name)})`;
    parts.push(expr);
  }
  return parts.join(" + ");
}

/** Lower a flow locator selector string into a Playwright locator expression
 *  rooted at `page`. Mirrors `src/page/export-playwright-script.ts` without
 *  importing `src/page/` or `playwright-core`. */
export function locatorExprFromSelector(selector: string): string {
  const s = selector.trim();
  const attrMatch = s.match(/^\[([a-zA-Z][a-zA-Z0-9-]*)=("([^"]*)"|'([^']*)')\]$/);
  if (attrMatch) {
    return `page.locator(${jsString(s)})`;
  }
  const roleNameMatch = s.match(
    /^role=([a-zA-Z][a-zA-Z0-9-]*)\[name=("((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\]$/,
  );
  if (roleNameMatch) {
    const role = locatorRole(roleNameMatch[1] ?? "");
    const rawName = roleNameMatch[3] ?? roleNameMatch[4] ?? "";
    const name = rawName.replace(/\\(["'\\])/g, "$1");
    return `page.getByRole(${jsString(role)}, { name: ${jsString(name)} })`;
  }
  const roleOnlyMatch = s.match(/^role=([a-zA-Z][a-zA-Z0-9-]*)$/);
  if (roleOnlyMatch) {
    const role = locatorRole(roleOnlyMatch[1] ?? "");
    return `page.getByRole(${jsString(role)})`;
  }
  return `page.locator(${jsString(s)})`;
}
