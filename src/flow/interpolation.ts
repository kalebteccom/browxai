// RFC 0006 `{{...}}` template interpolation and typed input resolution.
//
// Substitution runs in a single pass against resolved typed inputs so a value
// containing `{{ other }}` is never re-interpolated. Unresolved references and
// malformed placeholders are load-time validation errors, never silent runtime
// surprises.

export type FlowInputType = "string" | "number" | "boolean" | "secret";

/** Exact alias grammar from `register_secret` (`src/util/secrets.ts`):
 *  uppercase ASCII identifier with no whitespace or angle brackets. */
export const SECRET_ALIAS_RE = /^[A-Z][A-Z0-9_]*$/;

const SECRET_ALIAS_HINT =
  "registered secret alias name matching /^[A-Z][A-Z0-9_]*$/ from register_secret({ name, value }) " +
  "(never pass a raw secret value or angle brackets)";

export function isValidSecretAlias(value: unknown): value is string {
  return typeof value === "string" && SECRET_ALIAS_RE.test(value);
}

/** Collect the names of all inputs declared with `type: "secret"`. */
export function secretInputNames(inputs: Readonly<Record<string, FlowInputSpec>>): Set<string> {
  const names = new Set<string>();
  for (const [name, spec] of Object.entries(inputs)) {
    if (spec.type === "secret") names.add(name);
  }
  return names;
}

const SECRET_PLACEHOLDER_RE = /^<([A-Z][A-Z0-9_]*)>$/;

/** The alias when a whole value is `<NAME>`, as `fill` and `press` substitute it. */
export function secretPlaceholderName(value: string): string | undefined {
  return SECRET_PLACEHOLDER_RE.exec(value)?.[1];
}

/** The values a `select` step's comma-separated `value` names. */
export function splitSelectValue(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Whether a comma-separated `value` gives back exactly these values. A list it
 *  cannot hold is written as `values`. */
export function fitsSelectValue(values: readonly string[]): boolean {
  const back = splitSelectValue(values.join(", "));
  return back.length === values.length && back.every((v, i) => v === values[i]);
}

export type FlowInputScalar = string | number | boolean;

export interface FlowInputSpec {
  type: FlowInputType;
  required?: boolean;
  default?: FlowInputScalar;
  description?: string;
}

export type TemplateSegment = { kind: "literal"; value: string } | { kind: "input"; name: string };

export interface TemplateScanResult {
  /** Unique declared input identifiers referenced by `{{ name }}` in source order. */
  refs: string[];
  /** Malformed placeholder tokens (unclosed, empty, or non-identifier expressions). */
  malformed: string[];
  /** True when the input exceeded `MAX_TEMPLATE_PLACEHOLDERS`. */
  limitExceeded: boolean;
}

export interface TemplateIssue {
  code:
    | "unresolved-input"
    | "malformed-template"
    | "template-limit-exceeded"
    | "secret-input-unsafe-sink";
  path: string;
  message: string;
}

export interface ValidateTemplateOptions {
  /** Input names declared with `type: "secret"`. */
  readonly secretInputs?: ReadonlySet<string>;
  /** True only for `fill` step `value` fields; all other sinks reject secret inputs. */
  readonly allowSecret?: boolean;
}

export type FlowInterpolationErrorCode =
  | "secret-input-unsafe-sink"
  | "invalid-secret-alias"
  | "unresolved-input"
  | "malformed-template"
  | "template-limit-exceeded";

export class FlowInterpolationError extends Error {
  readonly code: FlowInterpolationErrorCode;

  constructor(code: FlowInterpolationErrorCode, message: string) {
    super(message);
    this.name = "FlowInterpolationError";
    this.code = code;
  }
}

export interface SecretPlaceholderScanResult {
  /** Unique declared secret input names referenced via `{{ name }}`. */
  found: string[];
  /** True when placeholder matches exceeded `MAX_TEMPLATE_PLACEHOLDERS` and scanning stopped early. */
  limitExceeded: boolean;
}

export interface ResolveTemplateOptions {
  /** Input names declared with `type: "secret"`. Resolved alias values are
   *  validated against `SECRET_ALIAS_RE` and emitted as `<ALIAS>`. */
  readonly secretInputs?: ReadonlySet<string>;
  /** Must be true to permit resolving any input in `secretInputs`. Defaults to false (fail-closed). */
  readonly allowSecret?: boolean;
}

export interface InputResolutionError {
  input: string;
  code: "missing-required" | "type-mismatch" | "invalid-secret-alias" | "unknown-input";
  message: string;
}

export type ResolveInputsResult =
  | { ok: true; values: Record<string, FlowInputScalar> }
  | { ok: false; errors: InputResolutionError[] };

/** Hard ceiling on placeholders scanned in a single template string (L7). */
export const MAX_TEMPLATE_PLACEHOLDERS = 256;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Scan a string for `{{ inputName }}` placeholders. Flags unclosed `{{`,
 *  unmatched `}}`, empty `{{}}`, and non-identifier expressions as malformed so
 *  load-time validation rejects them deterministically. */
export function scanTemplate(text: string): TemplateScanResult {
  const refs: string[] = [];
  const seen = new Set<string>();
  const malformed: string[] = [];
  let i = 0;
  let count = 0;

  // cap: `i` strictly advances toward `text.length`, and placeholder count caps at MAX_TEMPLATE_PLACEHOLDERS.
  while (i < text.length && count < MAX_TEMPLATE_PLACEHOLDERS) {
    const open = text.indexOf("{{", i);
    const strayClose = text.indexOf("}}", i);
    if (strayClose !== -1 && (open === -1 || strayClose < open)) {
      malformed.push("}}");
      i = strayClose + 2;
      count += 1;
      continue;
    }
    if (open === -1) break;
    const close = text.indexOf("}}", open + 2);
    if (close === -1) {
      malformed.push(text.slice(open, Math.min(text.length, open + 32)));
      break;
    }
    const inner = text.slice(open + 2, close).trim();
    const nestedOpen = inner.indexOf("{{");
    if (inner.length === 0 || nestedOpen !== -1 || !IDENT_RE.test(inner)) {
      malformed.push(text.slice(open, close + 2));
    } else if (!seen.has(inner)) {
      seen.add(inner);
      refs.push(inner);
    }
    i = close + 2;
    count += 1;
  }

  const limitExceeded =
    count >= MAX_TEMPLATE_PLACEHOLDERS &&
    (text.indexOf("{{", i) !== -1 || text.indexOf("}}", i) !== -1);
  return { refs, malformed, limitExceeded };
}

/** Find unique secret input names referenced via `{{ name }}` in arbitrary text
 *  (including non-template fields such as JS expressions or schema strings)
 *  without flagging unrelated `}}` tokens. Signals `limitExceeded: true` if
 *  placeholder matches exceed `MAX_TEMPLATE_PLACEHOLDERS` so callers fail closed. */
export function findSecretPlaceholders(
  text: string,
  secretInputs: ReadonlySet<string>,
): SecretPlaceholderScanResult {
  if (secretInputs.size === 0 || !text.includes("{{")) {
    return { found: [], limitExceeded: false };
  }
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
  let match: RegExpExecArray | null;
  let count = 0;
  let limitExceeded = false;
  // cap: regex advances monotonically and checks at most MAX_TEMPLATE_PLACEHOLDERS + 1 matches.
  while ((match = re.exec(text)) !== null) {
    count += 1;
    if (count > MAX_TEMPLATE_PLACEHOLDERS) {
      limitExceeded = true;
      break;
    }
    const ref = match[1];
    if (ref !== undefined && secretInputs.has(ref) && !seen.has(ref)) {
      seen.add(ref);
      found.push(ref);
    }
  }
  return { found, limitExceeded };
}

function isSolePlaceholderTemplate(segments: readonly TemplateSegment[]): boolean {
  let inputCount = 0;
  for (const seg of segments) {
    if (seg.kind === "input") {
      inputCount += 1;
      if (inputCount > 1) return false;
    } else if (seg.value.trim().length > 0) {
      return false;
    }
  }
  return inputCount === 1;
}

/** Validate every `{{...}}` placeholder in `text` against `declaredInputs`. */
export function validateTemplate(
  text: string,
  declaredInputs: ReadonlySet<string>,
  path: string,
  options: ValidateTemplateOptions = {},
): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  const scanned = scanTemplate(text);

  if (scanned.limitExceeded) {
    issues.push({
      code: "template-limit-exceeded",
      path,
      message: `template exceeds maximum placeholder count (${MAX_TEMPLATE_PLACEHOLDERS})`,
    });
  }
  for (const token of scanned.malformed) {
    issues.push({
      code: "malformed-template",
      path,
      message: `malformed template placeholder "${token}"`,
    });
  }
  for (const ref of scanned.refs) {
    if (!declaredInputs.has(ref)) {
      issues.push({
        code: "unresolved-input",
        path,
        message: `unresolved input reference "{{ ${ref} }}"`,
      });
    }
  }
  const secretInputs = options.secretInputs;
  if (secretInputs !== undefined && secretInputs.size > 0) {
    const secretRefs = scanned.refs.filter((ref) => secretInputs.has(ref));
    if (secretRefs.length > 0) {
      if (options.allowSecret !== true) {
        for (const ref of secretRefs) {
          issues.push({
            code: "secret-input-unsafe-sink",
            path,
            message:
              `secret input "{{ ${ref} }}" is only permitted inside a "fill" step value field ` +
              "(never in URLs, scripts, assertions, reads, outputs, or non-fill actions)",
          });
        }
      } else if (scanned.malformed.length === 0 && !scanned.limitExceeded) {
        const segments = parseTemplateSegments(text);
        if (!isSolePlaceholderTemplate(segments)) {
          for (const ref of secretRefs) {
            issues.push({
              code: "secret-input-unsafe-sink",
              path,
              message:
                `secret input "{{ ${ref} }}" in a "fill" step value must be the entire value ` +
                `(e.g. "{{ ${ref} }}") so register_secret "<ALIAS>" substitution matches`,
            });
          }
        }
      }
    }
  }
  return issues;
}

/** Parse a template string into ordered literal and input-reference segments.
 *  Throws on malformed delimiters, non-identifier placeholders, or placeholder
 *  counts exceeding `MAX_TEMPLATE_PLACEHOLDERS`. Single source of truth shared
 *  by runtime interpolation and compiler expression lowering. */
export function parseTemplateSegments(text: string): TemplateSegment[] {
  const segments: TemplateSegment[] = [];
  let i = 0;
  let count = 0;

  // cap: `i` strictly advances toward `text.length`, and placeholder count caps at MAX_TEMPLATE_PLACEHOLDERS.
  while (i < text.length) {
    const open = text.indexOf("{{", i);
    const strayClose = text.indexOf("}}", i);
    if (strayClose !== -1 && (open === -1 || strayClose < open)) {
      throw new FlowInterpolationError(
        "malformed-template",
        `resolveTemplate: unmatched "}}" at offset ${strayClose}`,
      );
    }
    if (open === -1) {
      if (i < text.length) segments.push({ kind: "literal", value: text.slice(i) });
      break;
    }
    count += 1;
    if (count > MAX_TEMPLATE_PLACEHOLDERS) {
      throw new FlowInterpolationError(
        "template-limit-exceeded",
        `resolveTemplate: exceeded maximum placeholder count (${MAX_TEMPLATE_PLACEHOLDERS})`,
      );
    }
    if (open > i) segments.push({ kind: "literal", value: text.slice(i, open) });
    const close = text.indexOf("}}", open + 2);
    if (close === -1) {
      throw new FlowInterpolationError(
        "malformed-template",
        `resolveTemplate: unclosed "{{" at offset ${open}`,
      );
    }
    const name = text.slice(open + 2, close).trim();
    if (!IDENT_RE.test(name)) {
      throw new FlowInterpolationError(
        "malformed-template",
        `resolveTemplate: invalid placeholder "${text.slice(open, close + 2)}"`,
      );
    }
    segments.push({ kind: "input", name });
    i = close + 2;
  }
  return segments;
}

/** Single-pass interpolation of `{{ name }}` against resolved input values.
 *  Substituted values are appended verbatim and never re-scanned. Secret inputs
 *  declared in `options.secretInputs` require `options.allowSecret === true` and
 *  a sole-placeholder template (optional surrounding whitespace only), are
 *  validated against `SECRET_ALIAS_RE` (without echoing invalid values), and
 *  emit `<ALIAS>` for `register_secret`. */
export function resolveTemplate(
  text: string,
  values: Readonly<Record<string, FlowInputScalar>>,
  options: ResolveTemplateOptions = {},
): string {
  const segments = parseTemplateSegments(text);
  const secretInputs = options.secretInputs;
  if (secretInputs !== undefined && secretInputs.size > 0) {
    const secretSegs = segments.filter(
      (seg): seg is { kind: "input"; name: string } =>
        seg.kind === "input" && secretInputs.has(seg.name),
    );
    if (secretSegs.length > 0) {
      const secretName = secretSegs[0]!.name;
      if (options.allowSecret !== true) {
        throw new FlowInterpolationError(
          "secret-input-unsafe-sink",
          `resolveTemplate: secret input "${secretName}" is not permitted in a non-secret sink`,
        );
      }
      if (!isSolePlaceholderTemplate(segments)) {
        throw new FlowInterpolationError(
          "secret-input-unsafe-sink",
          `resolveTemplate: secret input "${secretName}" must be the entire template value`,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(values, secretName)) {
        throw new FlowInterpolationError(
          "unresolved-input",
          `resolveTemplate: unresolved input "${secretName}"`,
        );
      }
      const val = values[secretName];
      if (!isValidSecretAlias(val)) {
        throw new FlowInterpolationError(
          "invalid-secret-alias",
          `resolveTemplate: secret input "${secretName}" requires a ${SECRET_ALIAS_HINT}`,
        );
      }
      return `<${val}>`;
    }
  }
  const out: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "literal") {
      out.push(seg.value);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(values, seg.name)) {
      throw new FlowInterpolationError(
        "unresolved-input",
        `resolveTemplate: unresolved input "${seg.name}"`,
      );
    }
    const val = values[seg.name];
    out.push(val === undefined ? "" : String(val));
  }
  return out.join("");
}

/** Validate runtime inputs against declared `FlowInputSpec` definitions and
 *  fill defaults. */
export function resolveFlowInputs(
  specs: Readonly<Record<string, FlowInputSpec>>,
  provided: Readonly<Record<string, unknown>>,
  opts: { allowUnknown?: boolean } = {},
): ResolveInputsResult {
  const errors: InputResolutionError[] = [];
  const values: Record<string, FlowInputScalar> = {};

  if (!opts.allowUnknown) {
    for (const key of Object.keys(provided)) {
      if (!Object.prototype.hasOwnProperty.call(specs, key)) {
        errors.push({
          input: key,
          code: "unknown-input",
          message: `unknown input "${key}"`,
        });
      }
    }
  }

  for (const [name, spec] of Object.entries(specs)) {
    const hasProvided =
      Object.prototype.hasOwnProperty.call(provided, name) && provided[name] !== undefined;
    if (!hasProvided) {
      if (spec.default !== undefined) {
        if (spec.type === "secret" && !isValidSecretAlias(spec.default)) {
          errors.push({
            input: name,
            code: "invalid-secret-alias",
            message: `default for secret input "${name}" must be a ${SECRET_ALIAS_HINT}`,
          });
          continue;
        }
        values[name] = spec.default;
      } else if (spec.required === true) {
        errors.push({
          input: name,
          code: "missing-required",
          message: `missing required input "${name}" (${spec.type})`,
        });
      }
      continue;
    }
    const val = provided[name];
    if (spec.type === "secret") {
      if (!isValidSecretAlias(val)) {
        errors.push({
          input: name,
          code: "invalid-secret-alias",
          message: `input "${name}" has type "secret" and requires a ${SECRET_ALIAS_HINT}`,
        });
        continue;
      }
      values[name] = val;
      continue;
    }
    if (!matchesInputType(val, spec.type)) {
      errors.push({
        input: name,
        code: "type-mismatch",
        message: `input "${name}" expects ${spec.type}, got ${describeType(val)}`,
      });
      continue;
    }
    values[name] = val;
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, values };
}

export function matchesInputType(
  value: unknown,
  expected: FlowInputType,
): value is FlowInputScalar {
  if (expected === "string") return typeof value === "string";
  if (expected === "secret") return isValidSecretAlias(value);
  if (expected === "boolean") return typeof value === "boolean";
  return typeof value === "number" && Number.isFinite(value);
}

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite number";
  return typeof value;
}
