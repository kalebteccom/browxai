import type { ToolHost } from "./host.js";
import {
  ALL_CONFIRM_HOOKS,
  startTimeCapabilitiesOn,
  type ConfirmHook,
} from "../util/capabilities.js";
import type { ResolvedConfig } from "../util/config-store.js";
import { declaredPluginNames, pluginPaths } from "../plugin/resolver.js";
import { resolveOriginPolicy } from "../policy/origin.js";

export const MAX_CONFIG_PATCH_BYTES = 256 * 1024;
export const MAX_ARRAY_ITEMS = 256;
export const MAX_STRING_LEN = 2048;
export const MAX_VIEWPORT_DIM = 16384;
export const MAX_APPROVE_SCOPES = 16;

const MAX_SPARSE_ARRAY_LENGTH = MAX_CONFIG_PATCH_BYTES / 2;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const START_ONLY_REQUIRED_KEYS = [
  "allowedOrigins",
  "blockedOrigins",
  "confirmRequired",
  "testAttributes",
  "headless",
] as const;

const START_ONLY_OPTIONAL_KEYS = ["defaultDevice", "defaultViewport"] as const;

export interface ConfigValidationError {
  key: string;
  value: string;
  reason: string;
}

export interface PatchValidationInput {
  allowedOrigins?: string[];
  blockedOrigins?: string[];
  confirmRequired?: string[];
  testAttributes?: string[];
  channel?: string;
  defaultDevice?: string;
  unstable?: Record<string, unknown>;
}

const sameJson = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** True when `value` contains ASCII control characters (0x00–0x1f or 0x7f). */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function findUnsafeUnstableIssue(value: unknown): ConfigValidationError | null {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur) && cur.length > MAX_SPARSE_ARRAY_LENGTH) {
      return {
        key: "unstable",
        value: `Array(${cur.length})`,
        reason: `array length ${cur.length} exceeds ${MAX_SPARSE_ARRAY_LENGTH} limit`,
      };
    }
    const rec = cur as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        return {
          key: "unstable",
          value: key,
          reason: `forbidden prototype-pollution key "${key}"`,
        };
      }
      stack.push(rec[key]);
    }
  }
  return null;
}

/** Iteratively return the first own prototype-pollution key found in `value`
 *  (including arrays), avoiding call-stack overflow on deeply nested input. */
export function hasForbiddenPrototypeKey(value: unknown): string | undefined {
  const issue = findUnsafeUnstableIssue(value);
  return issue && FORBIDDEN_PROTO_KEYS.has(issue.value) ? issue.value : undefined;
}

/** Validate patch prototype safety, sparse-array bounds, JSON-serializability,
 *  and byte budget. */
export function validatePatchEnvelope(
  patch: Record<string, unknown>,
): ConfigValidationError | null {
  try {
    if (patch.unstable !== undefined) {
      const unstableErr = findUnsafeUnstableIssue(patch.unstable);
      if (unstableErr) return unstableErr;
    }
    const patchBytes = Buffer.byteLength(JSON.stringify(patch), "utf8");
    if (patchBytes > MAX_CONFIG_PATCH_BYTES) {
      return {
        key: "patch",
        value: `${patchBytes} bytes`,
        reason: `serialized patch exceeds ${MAX_CONFIG_PATCH_BYTES} byte limit`,
      };
    }
    return null;
  } catch (e) {
    return {
      key: "patch",
      value: "(non-serializable)",
      reason: `patch must be JSON-serializable (${e instanceof Error ? e.message : String(e)})`,
    };
  }
}

function invalidStringEntry(
  key: string,
  value: string,
  opts: { rejectComma?: boolean; itemLabel?: string } = {},
): ConfigValidationError | null {
  if (value.length === 0) return { key, value, reason: "cannot be empty" };
  if (value !== value.trim())
    return { key, value, reason: "cannot have leading or trailing whitespace" };
  if (hasControlChar(value)) return { key, value, reason: "cannot contain control characters" };
  if (opts.rejectComma && value.includes(",")) {
    return {
      key,
      value,
      reason: `an entry cannot contain a comma; pass one ${opts.itemLabel ?? "value"} per array item`,
    };
  }
  return null;
}

function invalidOriginList(
  key: "allowedOrigins" | "blockedOrigins",
  values: string[] | undefined,
): ConfigValidationError | null {
  for (const value of values ?? []) {
    const bad = invalidStringEntry(key, value, { rejectComma: true, itemLabel: "origin" });
    if (bad) return bad;
    try {
      resolveOriginPolicy(
        key === "allowedOrigins"
          ? { BROWX_ALLOWED_ORIGINS: value }
          : { BROWX_BLOCKED_ORIGINS: value },
      );
    } catch (e) {
      return { key, value, reason: e instanceof Error ? e.message : String(e) };
    }
  }
  return null;
}

function invalidConfirmList(values: string[] | undefined): ConfigValidationError | null {
  for (const value of values ?? []) {
    const bad = invalidStringEntry("confirmRequired", value, {
      rejectComma: true,
      itemLabel: "hook",
    });
    if (bad) return bad;
    if (!ALL_CONFIRM_HOOKS.includes(value as ConfirmHook)) {
      return {
        key: "confirmRequired",
        value,
        reason: `unknown hook "${value}". Valid: ${ALL_CONFIRM_HOOKS.join(", ")}`,
      };
    }
  }
  return null;
}

function invalidTestAttributes(values: string[] | undefined): ConfigValidationError | null {
  if (values === undefined) return null;
  if (values.length === 0) {
    return {
      key: "testAttributes",
      value: "",
      reason: "cannot be empty; omit the key to keep defaults",
    };
  }
  for (const value of values) {
    const bad = invalidStringEntry("testAttributes", value, {
      rejectComma: true,
      itemLabel: "attribute",
    });
    if (bad) return bad;
  }
  return null;
}

function invalidScalarStrings(patch: PatchValidationInput): ConfigValidationError | null {
  for (const key of ["channel", "defaultDevice"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    const bad = invalidStringEntry(key, value);
    if (bad) return bad;
  }
  return null;
}

/** The first unparseable origin, unknown confirm hook, or malformed string
 *  value in a patch, or null. Each list entry is checked on its own; a comma
 *  inside one is refused because the start-time resolvers read these lists
 *  comma-joined. */
export function invalidPolicyValues(patch: PatchValidationInput): ConfigValidationError | null {
  return (
    invalidOriginList("allowedOrigins", patch.allowedOrigins) ??
    invalidOriginList("blockedOrigins", patch.blockedOrigins) ??
    invalidConfirmList(patch.confirmRequired) ??
    invalidTestAttributes(patch.testAttributes) ??
    invalidScalarStrings(patch)
  );
}

const pendingRestartNote = (key: string): string =>
  `\`${key}\` was changed via set_config or the environment, but the server reads it once at start. The change applies after you restart the browxai server. The running server enforces \`active\` until then.`;

function applyStartOnlyRequired(
  liveConfig: Record<string, unknown>,
  body: Record<string, unknown>,
  liveResolved: ResolvedConfig,
  resolved: ResolvedConfig,
): void {
  for (const key of START_ONLY_REQUIRED_KEYS) {
    const active = liveResolved[key] ?? resolved[key];
    if (active !== undefined) liveConfig[key] = active;
    if (!sameJson(active, resolved[key])) {
      body[`${key}PendingRestart`] = {
        active,
        persisted: resolved[key],
        note: pendingRestartNote(key),
      };
    }
  }
}

function applyStartOnlyOptional(
  liveConfig: Record<string, unknown>,
  body: Record<string, unknown>,
  liveResolved: ResolvedConfig,
  resolved: ResolvedConfig,
): void {
  for (const key of START_ONLY_OPTIONAL_KEYS) {
    const active = liveResolved[key];
    if (active !== undefined) liveConfig[key] = active;
    else delete liveConfig[key];
    if (!sameJson(active, resolved[key])) {
      body[`${key}PendingRestart`] = {
        active: active ?? null,
        persisted: resolved[key] ?? null,
        note: pendingRestartNote(key),
      };
    }
  }
}

function applyToolSurfaceNotices(
  body: Record<string, unknown>,
  liveResolved: ResolvedConfig,
  resolved: ResolvedConfig,
): { liveToolList: string; liveToolProfile: string } {
  const liveToolList = liveResolved.toolList ?? "enabled";
  const persistedToolList = resolved.toolList ?? "enabled";
  const liveToolProfile = liveResolved.toolProfile ?? "full";
  const persistedToolProfile = resolved.toolProfile ?? "full";
  if (liveToolList !== persistedToolList) {
    body.toolListPendingRestart = {
      active: liveToolList,
      persisted: persistedToolList,
      note: "`toolList` was changed via set_config or the environment, but the server reads it once at start. The change applies after you restart the browxai server. `tools/list` follows `active` until then.",
    };
  }
  if (liveToolProfile !== persistedToolProfile) {
    body.toolProfilePendingRestart = {
      active: liveToolProfile,
      persisted: persistedToolProfile,
      note: "`toolProfile` was changed via set_config or the environment, but the server reads it once at start. The change applies after you restart the browxai server. `tools/list` follows `active` until then.",
    };
  }
  return { liveToolList, liveToolProfile };
}

/** Build the resolved `get_config` payload using live enforced values for
 *  start-time-only keys and attaching pending-restart notices on divergence. */
export function buildResolvedConfigBody(
  host: ToolHost,
  resolved: ResolvedConfig,
): Record<string, unknown> {
  const liveCaps = [...host.caps.enabled].sort();
  const persistedCaps = [
    ...new Set([...resolved.capabilities, ...startTimeCapabilitiesOn(host.caps)]),
  ].sort();
  const livePlugins = host.pluginRecords
    .filter((p) => p.status === "loaded")
    .map((p) => p.manifest.name)
    .sort();
  const startPlugins = host.pluginRecords.map((p) => p.manifest.name).sort();
  const persistedPlugins = declaredPluginNames(pluginPaths(host.workspace.root), resolved.plugins);
  const liveConfig: Record<string, unknown> = {
    ...resolved,
    capabilities: liveCaps,
    plugins: livePlugins,
  };
  const body: Record<string, unknown> = { scope: "resolved", config: liveConfig };
  const { liveToolList, liveToolProfile } = applyToolSurfaceNotices(
    body,
    host.resolvedConfig,
    resolved,
  );
  liveConfig.toolList = liveToolList;
  liveConfig.toolProfile = liveToolProfile;
  if (liveCaps.join(",") !== persistedCaps.join(",")) {
    body.capabilitiesPendingRestart = {
      active: liveCaps,
      persisted: persistedCaps,
      note: "`capabilities` was changed via set_config or the environment, but the server resolves it once at start. The change applies after you restart the browxai server. Tool gating enforces `active` until then.",
    };
  }
  if (startPlugins.join(",") !== persistedPlugins.join(",")) {
    body.pluginsPendingRestart = {
      active: livePlugins,
      persisted: persistedPlugins,
      note: "The declared plugins were changed via set_config, the environment or plugins.json, but the server resolves them once at start. The change applies after you restart the browxai server. Plugin tool registration enforces `active` until then.",
    };
  }
  applyStartOnlyRequired(liveConfig, body, host.resolvedConfig, resolved);
  applyStartOnlyOptional(liveConfig, body, host.resolvedConfig, resolved);
  return body;
}
