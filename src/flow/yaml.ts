// Zero-dependency YAML 1.2 block parser for RFC 0006 flow files.
//
// Parses block mappings, block sequences, block scalars (`|` / `>`), and
// delegates inline/multi-line flow collections and scalar decoding to
// `src/flow/yaml-flow.ts`. Fails closed on syntax errors, anchors/aliases/tags,
// duplicate keys, prototype-polluting keys, and size/depth/node limits.

import { validateFlow, type FlowValidationResult } from "./schema.js";
import type { LocatorContractOptions } from "./stability.js";
import {
  DENIED_YAML_KEYS,
  MAX_YAML_DEPTH,
  MAX_YAML_NODES,
  UNQUOTED_TEMPLATE_ERROR,
  YamlParseError,
  bumpYamlNode,
  checkYamlDepth,
  findMappingColon,
  isFlowBalanced,
  parseFlowCollection,
  parseYamlMappingKey,
  parseYamlScalar,
  stripInlineComment,
} from "./yaml-flow.js";

export const MAX_YAML_BYTES = 512 * 1024;
export { MAX_YAML_DEPTH, MAX_YAML_NODES, YamlParseError };

interface SourceLine {
  lineNo: number;
  indent: number;
  content: string;
  raw: string;
}

interface ParserState {
  lines: SourceLine[];
  pos: number;
  nodes: number;
}

/** Parse a YAML 1.2 flow file string into plain JS values. */
export function parseFlowYaml(text: string): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_YAML_BYTES) {
    throw new YamlParseError(`input exceeds maximum size (${MAX_YAML_BYTES} bytes)`, 1);
  }
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = preprocessLines(normalized);
  const first = lines[0];
  if (first === undefined) {
    throw new YamlParseError("empty flow document", 1);
  }
  const state: ParserState = { lines, pos: 0, nodes: 0 };
  const value = parseBlockNode(state, first.indent, 0);
  if (state.pos < state.lines.length) {
    const trailing = state.lines[state.pos];
    throw new YamlParseError(
      `unexpected trailing content "${trailing?.content ?? ""}"`,
      trailing?.lineNo ?? 1,
    );
  }
  return value;
}

/** Parse a YAML flow file string and run RFC 0006 load-time validation. */
export function parseFlowDocument(
  text: string,
  opts: LocatorContractOptions = {},
): FlowValidationResult {
  let raw: unknown;
  try {
    raw = parseFlowYaml(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      issues: [{ code: "yaml-parse-error", path: "$", message }],
    };
  }
  return validateFlow(raw, opts);
}

function preprocessLines(text: string): SourceLine[] {
  const rawLines = text.split("\n");
  const out: SourceLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    const lineNo = i + 1;
    let indent = 0;
    while (indent < raw.length && raw[indent] === " ") indent += 1;
    if (indent < raw.length && raw[indent] === "\t") {
      throw new YamlParseError("tabs are not allowed for YAML indentation", lineNo);
    }
    const rest = raw.slice(indent);
    if (rest.length === 0 || rest.startsWith("#")) continue;
    if (indent === 0 && (rest === "---" || rest === "...")) continue;
    out.push({ lineNo, indent, content: rest, raw });
  }
  return out;
}

function isSequenceLine(content: string): boolean {
  return content === "-" || content.startsWith("- ");
}

function isBlockScalarHeader(raw: string): boolean {
  return /^[|>][+-]?$/.test(raw);
}

function parseBlockNode(state: ParserState, minIndent: number, depth: number): unknown {
  const line = state.lines[state.pos];
  if (line === undefined) return null;
  checkYamlDepth(depth, line.lineNo);
  bumpYamlNode(state, line.lineNo);

  const trimmed = stripInlineComment(line.content, line.lineNo);
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    state.pos += 1;
    return parseFlowAcrossLines(state, trimmed, line.lineNo, depth);
  }
  if (isSequenceLine(trimmed)) {
    return parseBlockSequence(state, line.indent, depth);
  }
  if (findMappingColon(trimmed) !== -1) {
    return parseBlockMapping(state, line.indent, depth);
  }
  if (line.indent < minIndent) return null;
  state.pos += 1;
  return parseYamlScalar(trimmed, line.lineNo);
}

function parseBlockSequence(state: ParserState, seqIndent: number, depth: number): unknown[] {
  const arr: unknown[] = [];
  // cap: each iteration advances state.pos until lines are exhausted.
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line === undefined || line.indent < seqIndent) break;
    if (line.indent > seqIndent) {
      throw new YamlParseError("unexpected indentation inside sequence", line.lineNo);
    }
    const content = stripInlineComment(line.content, line.lineNo);
    if (!isSequenceLine(content)) break;
    bumpYamlNode(state, line.lineNo);

    const rest = content.slice(1).trimStart();
    if (rest.length === 0) {
      state.pos += 1;
      const next = state.lines[state.pos];
      arr.push(
        next !== undefined && next.indent > seqIndent
          ? parseBlockNode(state, next.indent, depth + 1)
          : null,
      );
      continue;
    }

    const itemCol = line.indent + 1 + (content.slice(1).length - rest.length);
    if (rest.startsWith("{") || rest.startsWith("[")) {
      state.pos += 1;
      arr.push(parseFlowAcrossLines(state, rest, line.lineNo, depth + 1));
      continue;
    }
    if (isBlockScalarHeader(rest)) {
      state.pos += 1;
      arr.push(parseBlockScalar(state, rest, seqIndent, line.lineNo));
      continue;
    }
    if (findMappingColon(rest) !== -1) {
      checkYamlDepth(depth + 1, line.lineNo);
      const obj: Record<string, unknown> = {};
      state.pos += 1;
      parseMappingEntry(state, obj, rest, itemCol, line.lineNo, depth + 1);
      parseBlockMappingInto(state, obj, itemCol, depth + 1);
      arr.push(obj);
      continue;
    }
    state.pos += 1;
    arr.push(parseYamlScalar(rest, line.lineNo));
  }
  return arr;
}

function parseBlockMapping(
  state: ParserState,
  mapIndent: number,
  depth: number,
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  parseBlockMappingInto(state, obj, mapIndent, depth);
  return obj;
}

function parseBlockMappingInto(
  state: ParserState,
  obj: Record<string, unknown>,
  mapIndent: number,
  depth: number,
): void {
  // cap: each iteration advances state.pos until lines are exhausted.
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line === undefined || line.indent < mapIndent) break;
    if (line.indent > mapIndent) {
      throw new YamlParseError("unexpected indentation inside mapping", line.lineNo);
    }
    const content = stripInlineComment(line.content, line.lineNo);
    if (isSequenceLine(content)) break;
    state.pos += 1;
    parseMappingEntry(state, obj, content, mapIndent, line.lineNo, depth);
  }
}

function parseMappingEntry(
  state: ParserState,
  obj: Record<string, unknown>,
  entry: string,
  mapIndent: number,
  lineNo: number,
  depth: number,
): void {
  const colonIdx = findMappingColon(entry);
  if (colonIdx === -1) {
    throw new YamlParseError(`expected "key: value" mapping entry, got "${entry}"`, lineNo);
  }
  const key = parseYamlMappingKey(entry.slice(0, colonIdx).trim(), lineNo);
  if (DENIED_YAML_KEYS.has(key)) {
    throw new YamlParseError(`forbidden mapping key "${key}"`, lineNo);
  }
  if (Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new YamlParseError(`duplicate mapping key "${key}"`, lineNo);
  }
  const rawVal = entry.slice(colonIdx + 1).trim();

  if (rawVal.length === 0) {
    const next = state.lines[state.pos];
    if (next === undefined) {
      obj[key] = null;
      return;
    }
    const nextTrimmed = stripInlineComment(next.content, next.lineNo);
    if (next.indent > mapIndent || (next.indent === mapIndent && isSequenceLine(nextTrimmed))) {
      obj[key] = parseBlockNode(state, next.indent, depth + 1);
      return;
    }
    obj[key] = null;
    return;
  }

  if (isBlockScalarHeader(rawVal)) {
    obj[key] = parseBlockScalar(state, rawVal, mapIndent, lineNo);
    return;
  }
  if (rawVal.startsWith("{") || rawVal.startsWith("[")) {
    obj[key] = parseFlowAcrossLines(state, rawVal, lineNo, depth + 1);
    return;
  }
  obj[key] = parseYamlScalar(rawVal, lineNo);
}

function parseFlowAcrossLines(
  state: ParserState,
  initial: string,
  startLine: number,
  depth: number,
): unknown {
  if (initial.startsWith("{{")) {
    throw new YamlParseError(UNQUOTED_TEMPLATE_ERROR, startLine);
  }
  let buf = initial;
  // cap: bounded by remaining lines in state.lines.
  while (!isFlowBalanced(buf) && state.pos < state.lines.length) {
    const next = state.lines[state.pos];
    if (next === undefined) break;
    state.pos += 1;
    buf += " " + stripInlineComment(next.content, next.lineNo);
  }
  return parseFlowCollection(buf, startLine, depth, state);
}

function parseBlockScalar(
  state: ParserState,
  header: string,
  parentIndent: number,
  lineNo: number,
): string {
  const folded = header.startsWith(">");
  const chomp = header.slice(1);
  const collected: string[] = [];
  let blockIndent: number | null = null;
  let prevLineNo = lineNo;

  // cap: bounded by remaining lines in state.lines.
  while (state.pos < state.lines.length) {
    const line = state.lines[state.pos];
    if (line === undefined || line.indent <= parentIndent) break;
    if (blockIndent === null) blockIndent = line.indent;
    const blankGap = line.lineNo - prevLineNo - 1;
    for (let g = 0; g < blankGap && collected.length > 0; g += 1) collected.push("");
    collected.push(line.raw.slice(Math.min(blockIndent, line.indent)));
    prevLineNo = line.lineNo;
    state.pos += 1;
  }

  let result = folded ? collected.join(" ") : collected.join("\n");
  if (chomp === "-") return result;
  if (chomp === "+") return result + "\n";
  if (result.length > 0) result += "\n";
  return result;
}
