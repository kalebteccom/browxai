import type { Capability } from "../util/capabilities.js";
import type { ToolResponse } from "./host.js";
import { HUMAN_HOLD_CAPABILITIES } from "./human-hold.js";
import { jsonResult } from "./json-result.js";

export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Convert an unknown thrown value into a string without ever throwing (handles
 *  null-prototype objects, symbols, and throwing `.message`/`toString` getters). */
export function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error) return String(err.message);
    return String(err);
  } catch {
    return "[unstringifiable error]";
  }
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** Replace CR, LF, C0/DEL/C1 control characters, and Unicode line separators
 *  (U+2028, U+2029) with a single space for safe single-line log interpolation. */
export function sanitizeLogText(value: string): string {
  let out = "";
  let inControl = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      if (!inControl) {
        out += " ";
        inControl = true;
      }
    } else {
      out += value.charAt(i);
      inControl = false;
    }
  }
  return out;
}

/** Validate an untrusted plugin handler's return value and keep only canonical
 *  `{ type: "text", text }` or `{ type: "image", data, mimeType }` items. Reads
 *  each inspected property once so throwing or mutating getters cannot drift. */
export function normalizePluginResponse(name: string, inner: unknown): ToolResponse {
  if (typeof inner !== "object" || inner === null) {
    return jsonResult({
      ok: false,
      error: `plugin tool "${name}" returned an invalid response: expected { content: [...] }`,
    });
  }
  const rawContent = (inner as { content?: unknown }).content;
  if (!isUnknownArray(rawContent)) {
    return jsonResult({
      ok: false,
      error: `plugin tool "${name}" returned an invalid response: expected { content: [...] }`,
    });
  }
  const content: ToolResponse["content"] = [];
  for (let i = 0; i < rawContent.length; i++) {
    const item = rawContent[i];
    if (typeof item !== "object" || item === null) {
      return jsonResult({
        ok: false,
        error: `plugin tool "${name}" returned an invalid content item at index ${i}: expected a text or image object`,
      });
    }
    const rec = item as Record<string, unknown>;
    const type = rec.type;
    if (type === "text") {
      const text = rec.text;
      if (typeof text === "string") {
        content.push({ type: "text", text });
        continue;
      }
    } else if (type === "image") {
      const data = rec.data;
      const mimeType = rec.mimeType;
      if (typeof data === "string" && typeof mimeType === "string") {
        content.push({ type: "image", data, mimeType });
        continue;
      }
    }
    return jsonResult({
      ok: false,
      error: `plugin tool "${name}" returned an invalid content item at index ${i}: expected { type: "text", text: string } or { type: "image", data: string, mimeType: string }`,
    });
  }
  return { content };
}

/** Check whether a schema field matches the host's zod major version without
 *  invoking user-supplied `.refine()` / `.transform()` callbacks. */
export function isHostZodCompatible(field: unknown, hostUsesZod4: boolean): boolean {
  if (typeof field !== "object" || field === null) return false;
  if (!hostUsesZod4) {
    return "_def" in field && typeof (field as { _parse?: unknown })._parse === "function";
  }
  const zodMeta = (field as { _zod?: unknown })._zod;
  if (typeof zodMeta !== "object" || zodMeta === null) return false;
  const zodDef = (zodMeta as { def?: unknown }).def;
  return (
    typeof zodDef === "object" &&
    zodDef !== null &&
    typeof (zodMeta as { run?: unknown }).run === "function"
  );
}

/** The held capability a plugin declared (`native-desktop` first, since it is
 *  held server-wide), or undefined when it declared none. */
export function heldCapabilityOf(declared: readonly Capability[]): Capability | undefined {
  if (declared.includes("native-desktop")) return "native-desktop";
  return declared.find((c) => HUMAN_HOLD_CAPABILITIES.has(c));
}
