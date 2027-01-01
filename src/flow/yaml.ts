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
  advanceFlowScanState,
  bumpYamlNode,
  checkYamlDepth,
  createFlowScanState,
  findMappingColon,
  isFlowScanBalanced,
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
  /** The lines of the block scalar this line heads, untouched. */
  block?: string[];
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
  if (rawLines.at(-1) === "") rawLines.pop();
  const out: SourceLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    const lineNo = i + 1;
    const indent = indentOf(raw);
    if (indent < raw.length && raw[indent] === "\t") {
      throw new YamlParseError("tabs are not allowed for YAML indentation", lineNo);
    }
    const rest = raw.slice(indent);
    if (rest.length === 0 || rest.startsWith("#")) continue;
    if (indent === 0 && (rest === "---" || rest === "...")) continue;
    const line: SourceLine = { lineNo, indent, content: rest, raw };
    out.push(line);
    const parent = blockScalarParent(line);
    if (parent === undefined) continue;
    // Inside a block scalar `#`, blank lines and `---` are content.
    line.block = [];
    while (i + 1 < rawLines.length) {
      const next = rawLines[i + 1] ?? "";
      if (next.trim().length > 0 && indentOf(next) <= parent) break;
      line.block.push(next);
      i += 1;
    }
  }
  return out;
}

function indentOf(raw: string): number {
  let indent = 0;
  while (indent < raw.length && raw[indent] === " ") indent += 1;
  return indent;
}

/** The column a block scalar's content must be indented past, when `line` heads
 *  one. Reads the header the way the block parser below does. */
function blockScalarParent(line: SourceLine): number | undefined {
  if (!/[|>][+-]?(?:\s+#.*)?\s*$/.test(line.content)) return undefined;
  const content = stripInlineComment(line.content, line.lineNo);
  const rest = content.startsWith("- ") ? content.slice(1).trimStart() : content;
  if (rest !== content && isBlockScalarHeader(rest)) return line.indent;
  const colon = findMappingColon(rest);
  if (colon === -1 || !isBlockScalarHeader(rest.slice(colon + 1).trim())) return undefined;
  return line.indent + content.length - rest.length;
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
      arr.push(parseBlockScalar(state, rest));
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
  bumpYamlNode(state, lineNo);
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
    obj[key] = parseBlockScalar(state, rawVal);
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
  const scanState = createFlowScanState();
  advanceFlowScanState(scanState, initial);
  // cap: bounded by remaining lines in state.lines; incremental scan keeps total cost O(N).
  while (!isFlowScanBalanced(scanState) && state.pos < state.lines.length) {
    const next = state.lines[state.pos];
    if (next === undefined) break;
    state.pos += 1;
    const chunk = " " + stripInlineComment(next.content, next.lineNo, true);
    buf += chunk;
    advanceFlowScanState(scanState, chunk);
  }
  return parseFlowCollection(buf, startLine, depth, state);
}

function parseBlockScalar(state: ParserState, header: string): string {
  const source = state.lines[state.pos - 1]?.block ?? [];
  const first = source.find((raw) => raw.trim().length > 0);
  const blockIndent = first === undefined ? 0 : indentOf(first);
  const lines: string[] = [];
  for (const raw of source) {
    const indent = indentOf(raw);
    // A comment to the left of the content ends the scalar.
    if (indent < blockIndent && raw.slice(indent).startsWith("#")) break;
    lines.push(raw.slice(Math.min(blockIndent, indent)));
  }
  let trailing = 0;
  while (lines.at(-1) === "") {
    lines.pop();
    trailing += 1;
  }
  const body = header.startsWith(">") ? foldLines(lines) : lines.join("\n");
  const chomp = header.slice(1);
  if (chomp === "-") return body;
  if (chomp === "+") return body + "\n".repeat(body.length > 0 ? trailing + 1 : trailing);
  return body.length > 0 ? body + "\n" : "";
}

/** `>` folding: a line break between two lines becomes a space. Blank lines, and
 *  the breaks around a more indented line, are kept. */
function foldLines(lines: readonly string[]): string {
  let out = "";
  let blanks = 0;
  let previousIndented: boolean | undefined;
  for (const line of lines) {
    if (line === "") {
      blanks += 1;
      continue;
    }
    const indented = line.startsWith(" ") || line.startsWith("\t");
    if (previousIndented === undefined) out = "\n".repeat(blanks) + line;
    else if (indented || previousIndented) out += "\n".repeat(blanks + 1) + line;
    else out += (blanks > 0 ? "\n".repeat(blanks) : " ") + line;
    previousIndented = indented;
    blanks = 0;
  }
  return out;
}
