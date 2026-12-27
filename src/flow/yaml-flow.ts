// Scalar, quoted-string, comment, and flow-collection (`{...}` / `[...]`)
// parsing primitives for the RFC 0006 YAML 1.2 subset parser (`src/flow/yaml.ts`).

export const MAX_YAML_DEPTH = 32;
export const MAX_YAML_NODES = 10_000;

export const DENIED_YAML_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const NUMBER_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

export class YamlParseError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(`YAML parse error (line ${line}): ${message}`);
    this.name = "YamlParseError";
    this.line = line;
  }
}

export interface NodeCounter {
  nodes: number;
}

export function bumpYamlNode(counter: NodeCounter, lineNo: number): void {
  counter.nodes += 1;
  if (counter.nodes > MAX_YAML_NODES) {
    throw new YamlParseError(`exceeded maximum node count (${MAX_YAML_NODES})`, lineNo);
  }
}

export function checkYamlDepth(depth: number, lineNo: number): void {
  if (depth > MAX_YAML_DEPTH) {
    throw new YamlParseError(`exceeded maximum nesting depth (${MAX_YAML_DEPTH})`, lineNo);
  }
}

interface FlowCursor {
  text: string;
  pos: number;
  lineNo: number;
  counter: NodeCounter;
}

function skipWs(c: FlowCursor): void {
  while (c.pos < c.text.length && /\s/.test(c.text[c.pos] ?? "")) c.pos += 1;
}

/** Parse a complete balanced flow-collection string (`{...}` or `[...]`). */
export function parseFlowCollection(
  text: string,
  lineNo: number,
  depth: number,
  counter: NodeCounter,
): unknown {
  const cursor: FlowCursor = { text, pos: 0, lineNo, counter };
  const val = parseFlowValue(cursor, depth);
  skipWs(cursor);
  if (cursor.pos < cursor.text.length) {
    throw new YamlParseError(
      `unexpected trailing characters in flow value: "${cursor.text.slice(cursor.pos)}"`,
      lineNo,
    );
  }
  return val;
}

export const UNQUOTED_TEMPLATE_ERROR =
  'unquoted template expression "{{ ... }}" cannot start a YAML value; wrap it in quotes (e.g. value: "{{ body }}")';

function parseFlowValue(c: FlowCursor, depth: number): unknown {
  checkYamlDepth(depth, c.lineNo);
  bumpYamlNode(c.counter, c.lineNo);
  skipWs(c);
  const ch = c.text[c.pos];
  if (ch === undefined) throw new YamlParseError("unexpected end of flow value", c.lineNo);
  if (ch === "{") {
    if (c.text[c.pos + 1] === "{") {
      throw new YamlParseError(UNQUOTED_TEMPLATE_ERROR, c.lineNo);
    }
    return parseFlowObject(c, depth);
  }
  if (ch === "[") return parseFlowArray(c, depth);
  if (ch === '"') return parseDoubleQuoted(c);
  if (ch === "'") return parseSingleQuoted(c);
  const start = c.pos;
  while (c.pos < c.text.length) {
    const cur = c.text[c.pos];
    if (cur === "," || cur === "}" || cur === "]") break;
    c.pos += 1;
  }
  const raw = c.text.slice(start, c.pos).trim();
  return parseYamlScalar(raw, c.lineNo);
}

function parseFlowObject(c: FlowCursor, depth: number): Record<string, unknown> {
  c.pos += 1;
  const obj: Record<string, unknown> = {};
  skipWs(c);
  if (c.text[c.pos] === "}") {
    c.pos += 1;
    return obj;
  }
  // cap: cursor.pos advances on each entry.
  while (c.pos < c.text.length) {
    skipWs(c);
    if (c.text[c.pos] === "}") {
      c.pos += 1;
      return obj;
    }
    const key = parseFlowKey(c);
    if (DENIED_YAML_KEYS.has(key)) {
      throw new YamlParseError(`forbidden mapping key "${key}"`, c.lineNo);
    }
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      throw new YamlParseError(`duplicate mapping key "${key}"`, c.lineNo);
    }
    skipWs(c);
    if (c.text[c.pos] !== ":") {
      throw new YamlParseError(`expected ":" after key "${key}" in flow mapping`, c.lineNo);
    }
    c.pos += 1;
    obj[key] = parseFlowValue(c, depth + 1);
    skipWs(c);
    if (c.text[c.pos] === ",") {
      c.pos += 1;
      continue;
    }
    if (c.text[c.pos] === "}") {
      c.pos += 1;
      return obj;
    }
    throw new YamlParseError('expected "," or "}" in flow mapping', c.lineNo);
  }
  throw new YamlParseError('unclosed "{" in flow mapping', c.lineNo);
}

function parseFlowKey(c: FlowCursor): string {
  skipWs(c);
  const ch = c.text[c.pos];
  if (ch === '"') return parseDoubleQuoted(c);
  if (ch === "'") return parseSingleQuoted(c);
  const start = c.pos;
  while (c.pos < c.text.length) {
    const cur = c.text[c.pos];
    if (cur === ":" || cur === "," || cur === "}") break;
    c.pos += 1;
  }
  const key = c.text.slice(start, c.pos).trim();
  if (key.length === 0) throw new YamlParseError("empty key in flow mapping", c.lineNo);
  return key;
}

function parseFlowArray(c: FlowCursor, depth: number): unknown[] {
  c.pos += 1;
  const arr: unknown[] = [];
  skipWs(c);
  if (c.text[c.pos] === "]") {
    c.pos += 1;
    return arr;
  }
  // cap: cursor.pos advances on each element.
  while (c.pos < c.text.length) {
    skipWs(c);
    if (c.text[c.pos] === "]") {
      c.pos += 1;
      return arr;
    }
    arr.push(parseFlowValue(c, depth + 1));
    skipWs(c);
    if (c.text[c.pos] === ",") {
      c.pos += 1;
      continue;
    }
    if (c.text[c.pos] === "]") {
      c.pos += 1;
      return arr;
    }
    throw new YamlParseError('expected "," or "]" in flow sequence', c.lineNo);
  }
  throw new YamlParseError('unclosed "[" in flow sequence', c.lineNo);
}

function parseDoubleQuoted(c: FlowCursor): string {
  c.pos += 1;
  let out = "";
  while (c.pos < c.text.length) {
    const ch = c.text[c.pos];
    if (ch === undefined) break;
    if (ch === '"') {
      c.pos += 1;
      return out;
    }
    if (ch === "\\") {
      c.pos += 1;
      const esc = c.text[c.pos];
      if (esc === undefined) throw new YamlParseError("unterminated escape sequence", c.lineNo);
      out += decodeEscape(c, esc);
      continue;
    }
    out += ch;
    c.pos += 1;
  }
  throw new YamlParseError("unclosed double-quoted string", c.lineNo);
}

function decodeEscape(c: FlowCursor, esc: string): string {
  c.pos += 1;
  switch (esc) {
    case '"':
    case "\\":
    case "/":
      return esc;
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case "b":
      return "\b";
    case "f":
      return "\f";
    case "0":
      return "\0";
    case "u": {
      const hex = c.text.slice(c.pos, c.pos + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throw new YamlParseError(`invalid unicode escape "\\u${hex}"`, c.lineNo);
      }
      c.pos += 4;
      return String.fromCharCode(Number.parseInt(hex, 16));
    }
    default:
      throw new YamlParseError(`unsupported escape "\\${esc}"`, c.lineNo);
  }
}

function parseSingleQuoted(c: FlowCursor): string {
  c.pos += 1;
  let out = "";
  while (c.pos < c.text.length) {
    const ch = c.text[c.pos];
    if (ch === "'") {
      if (c.text[c.pos + 1] === "'") {
        out += "'";
        c.pos += 2;
        continue;
      }
      c.pos += 1;
      return out;
    }
    out += ch ?? "";
    c.pos += 1;
  }
  throw new YamlParseError("unclosed single-quoted string", c.lineNo);
}

export function rejectUnsupportedYamlSyntax(raw: string, lineNo: number): void {
  if (raw.startsWith("&") || raw.startsWith("*")) {
    throw new YamlParseError("YAML anchors and aliases are not supported in flow files", lineNo);
  }
  if (raw.startsWith("!")) {
    throw new YamlParseError("YAML custom tags are not supported in flow files", lineNo);
  }
}

export function parseYamlMappingKey(raw: string, lineNo: number): string {
  if (raw.length === 0) throw new YamlParseError("empty mapping key", lineNo);
  if (raw.startsWith('"') || raw.startsWith("'")) {
    const val = parseYamlScalar(raw, lineNo);
    if (typeof val !== "string" || val.length === 0) {
      throw new YamlParseError("mapping key must be a non-empty string", lineNo);
    }
    return val;
  }
  rejectUnsupportedYamlSyntax(raw, lineNo);
  return raw;
}

export function parseYamlScalar(raw: string, lineNo: number): unknown {
  if (raw.length === 0) return null;
  if (raw.startsWith('"')) {
    const c: FlowCursor = { text: raw, pos: 0, lineNo, counter: { nodes: 0 } };
    const val = parseDoubleQuoted(c);
    skipWs(c);
    if (c.pos < raw.length) {
      throw new YamlParseError("unexpected characters after quoted string", lineNo);
    }
    return val;
  }
  if (raw.startsWith("'")) {
    const c: FlowCursor = { text: raw, pos: 0, lineNo, counter: { nodes: 0 } };
    const val = parseSingleQuoted(c);
    skipWs(c);
    if (c.pos < raw.length) {
      throw new YamlParseError("unexpected characters after single-quoted string", lineNo);
    }
    return val;
  }
  rejectUnsupportedYamlSyntax(raw, lineNo);
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null" || raw === "~") return null;
  if (NUMBER_RE.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

export function stripInlineComment(line: string, lineNo: number): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
      return line.slice(0, i).trimEnd();
    }
  }
  if (inDouble || inSingle) {
    throw new YamlParseError("unclosed quoted string", lineNo);
  }
  return line.trimEnd();
}

export function findMappingColon(line: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ":" && braceDepth === 0 && bracketDepth === 0) {
      const next = line[i + 1];
      if (next === undefined || next === " " || next === "\t") return i;
    }
  }
  return -1;
}

export function isFlowBalanced(text: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
  }
  return !inSingle && !inDouble && depth <= 0;
}
