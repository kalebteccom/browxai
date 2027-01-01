// Compact tool descriptor projection for `BROWX_TOOL_PROFILE=agy-compact`.
//
// Strips only descriptive prose (top-level description shortened to a compact
// summary; per-property `description` strings dropped from JSON Schema nodes)
// while keeping every validation keyword (`type`, `properties`, `required`,
// `enum`, `const`, `items`, `additionalProperties`, numeric/length bounds,
// `anyOf`/`oneOf`/`allOf`) untouched so input validation semantics never drift.
//
// Every compacted descriptor fits within `AGY_COMPACT_MAX_TOOL_BYTES` (1,100
// UTF-8 bytes) so clients with a tight per-tool serialization budget (such as
// Antigravity ACP's 1,500 B cap after injecting its prefix and summary param)
// never silently drop tools.

import { log } from "./logging.js";
import { isCoreTool, TOOL_CATALOG_TOOL, type ToolProfile } from "./tool-profile.js";

/** Maximum UTF-8 byte length of a compacted tool descriptor JSON object. */
export const AGY_COMPACT_MAX_TOOL_BYTES = 1_100;

/** Default maximum character length of a compacted top-level tool description. */
const DEFAULT_COMPACT_DESC_CHARS = 120;

/** JSON Schema keywords whose values are maps of user-defined names to subschemas.
 *  A property literally named `"description"` inside one of these maps is a
 *  schema property name, not prose, and must never be stripped. */
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/** JSON Schema keywords whose values are literal JSON data, not subschemas.
 *  Copied verbatim without recursion so a literal object holding a `"description"`
 *  key (for example `const: { description: "x" }`) never loses its payload. */
const LITERAL_VALUE_KEYS = new Set(["enum", "const", "default", "examples"]);

/** The first sentence of a tool description, cut to `max` characters. */
export function summaryOf(description: string, max = 140): string {
  const flat = description.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  const first = end === -1 ? flat : flat.slice(0, end + 1);
  return first.length > max ? `${first.slice(0, max - 3).trimEnd()}...` : first;
}

/** UTF-8 byte length of `JSON.stringify({ name, description, inputSchema })`. */
export function toolDescriptorBytes(tool: {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
}): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }),
    "utf8",
  );
}

/** Define an own enumerable writable configurable data property so a literal
 *  `"__proto__"` key is preserved without mutating the object's prototype. */
function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Return a copy of `schema` with only JSON Schema `description` prose removed.
 *  All structural and validation keywords remain intact. */
export function compactInputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(compactInputSchema);
  if (schema === null || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "description" && typeof value === "string") continue;
    if (LITERAL_VALUE_KEYS.has(key)) {
      setOwn(out, key, structuredClone(value));
    } else if (
      SCHEMA_MAP_KEYS.has(key) &&
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const mapOut: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        setOwn(mapOut, propName, compactInputSchema(propSchema));
      }
      setOwn(out, key, mapOut);
    } else {
      setOwn(out, key, compactInputSchema(value));
    }
  }
  return out;
}

function fitDescriptionToBudget(
  build: (desc: string) => Record<string, unknown>,
  initial: string,
  maxBytes: number,
): string {
  if (Buffer.byteLength(JSON.stringify(build(initial)), "utf8") <= maxBytes) return initial;
  const chars = Array.from(initial);
  let low = 0;
  let high = chars.length;
  let best = "";
  // cap: binary search over `chars` length takes at most ceil(log2(len + 1)) steps.
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate =
      mid === 0
        ? ""
        : mid >= chars.length
          ? initial
          : `${chars.slice(0, mid).join("").trimEnd()}...`;
    const size = Buffer.byteLength(JSON.stringify(build(candidate)), "utf8");
    if (size <= maxBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export interface CompactToolOptions {
  readonly maxBytes?: number;
  /** Drop `_meta` when projecting a daemon listing for an MCP client. */
  readonly stripMeta?: boolean;
}

/** Compact one MCP `tools/list` entry so its serialized JSON fits within `maxBytes`
 *  while preserving its tool name and full JSON Schema validation semantics. */
export function compactToolDescriptor(tool: unknown, opts: CompactToolOptions = {}): unknown {
  if (tool === null || typeof tool !== "object") return tool;
  const maxBytes = opts.maxBytes ?? AGY_COMPACT_MAX_TOOL_BYTES;
  const { name, description, inputSchema, _meta, ...rest } = tool as Record<string, unknown>;
  const compactSchema = inputSchema === undefined ? undefined : compactInputSchema(inputSchema);
  const assemble = (desc: string | undefined): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (name !== undefined) out.name = name;
    if (desc !== undefined) out.description = desc;
    if (compactSchema !== undefined) out.inputSchema = compactSchema;
    for (const [key, value] of Object.entries(rest)) setOwn(out, key, value);
    if (!opts.stripMeta && _meta !== undefined) out._meta = _meta;
    return out;
  };
  const result =
    typeof description === "string"
      ? assemble(
          fitDescriptionToBudget(
            assemble,
            summaryOf(description, DEFAULT_COMPACT_DESC_CHARS),
            maxBytes,
          ),
        )
      : assemble(undefined);
  const finalBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  if (finalBytes > maxBytes) {
    const label = typeof name === "string" && name.length > 0 ? name : "<unnamed>";
    log.warn(
      `agy-compact: tool "${label}" is ${finalBytes} bytes after compaction (budget ${maxBytes} bytes); tight-budget clients such as Antigravity may drop it`,
    );
  }
  return result;
}

/** The `_meta` key a daemon sets to `true` on a tool a `tool_catalog` load added. */
export const LOADED_META_KEY = "browxai/loaded";

/** True when a `tools/list` entry belongs to `profile`. Used by `browxai bridge`
 *  to intersect a daemon's advertised tools with a client-side profile without
 *  ever adding tools the daemon omitted (keeping daemon capability gates authoritative).
 *  A tool the daemon marks as loaded passes: the daemon listed it, so the projection
 *  only stops hiding it. */
export function isProfileToolEntry(tool: unknown, profile: ToolProfile): boolean {
  if (profile === "full") return true;
  if (tool === null || typeof tool !== "object") return true;
  const record = tool as { name?: unknown; _meta?: unknown };
  if (typeof record.name !== "string") return true;
  if (isCoreTool(record.name) || record.name === TOOL_CATALOG_TOOL) return true;
  const meta = record._meta;
  if (meta !== null && typeof meta === "object") {
    const fields = meta as Record<string, unknown>;
    if (fields["browxai/capability"] === "plugin") return true;
    if (fields[LOADED_META_KEY] === true) return true;
  }
  return record.name.includes(".");
}
