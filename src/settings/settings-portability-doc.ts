// Canonical settings-file document parsing, serialization, and inherited env
// decoding for RFC 0023 settings portability and adoption.

import {
  evaluateSettingsTextGate,
  settingsOwnerAuthReason,
  type SettingsGateChange,
} from "./settings-gate.js";
import type { SettingGate, SettingSpec, SettingsRegistry } from "./settings-registry.js";
import { normalizeSettingDirPath, validateSettingValue } from "./settings-validators.js";

const V1_TOP_KEYS = new Set(["version", "capabilities", "desktopApps", "desktopApp", "axTreeApps"]);
const V2_TOP_KEYS = new Set([
  ...V1_TOP_KEYS,
  "desktopAlwaysAllow",
  "desktopPermaban",
  "desktopListsGeneration",
  "desktopListsSeal",
  "settings",
]);
const NOT_OFFERED_CAPS = new Set([
  "credentials",
  "captcha",
  "native-secrets",
  "operator-channel",
  "live-view",
]);
const RETIRED_CAPS = new Set(["unstable"]);
const STRICT_WHOLE_INT_RE = /^\d+$/;
/** Matches MAX_CONFIG_FILE_BYTES (8 MiB) to refuse oversized JSON payloads before parsing. */
const MAX_SETTINGS_DOC_BYTES = 8 * 1024 * 1024;

export interface SettingsPortabilityOptions {
  configReadOnly?: boolean;
  isHighReachDesktopApp?: (bundleId: string) => boolean;
  platform?: NodeJS.Platform;
  migratedAtIso?: string;
}

export interface SettingsAdoptionOptions {
  settingIds?: readonly string[];
  isHighReachDesktopApp?: (bundleId: string) => boolean;
  platform?: NodeJS.Platform;
  migratedAtIso?: string;
}

export interface PortabilityRefusal {
  ok: false;
  code: string;
  refusedKey?: string;
  validationCode?: string;
}

export interface PortabilityGateOutcome {
  ok: true;
  candidateJson: string;
  gate: SettingGate;
  wideningChanges: SettingsGateChange[];
  ownerAuthReason: string | null;
}

export type SettingsExportResult =
  { ok: true; exportedJson: string; omittedKeys: string[] } | PortabilityRefusal;

export type SettingsImportPlan =
  | (PortabilityGateOutcome & {
      importedKeys: string[];
      preservedLocalKeys: string[];
      removedKeys: string[];
    })
  | PortabilityRefusal;

export type AdoptionSkipReason =
  "hard-line" | "secret-adjacent" | "non-exportable" | "already-set" | "not-app" | "not-a-setting";

export interface AdoptionEntryRef {
  id: string;
  env: string;
}

export interface AdoptionSkippedEntry {
  id: string;
  env: string;
  reason: AdoptionSkipReason;
}

export interface AdoptionInvalidEntry {
  id: string;
  env: string;
  code: string;
}

export type SettingsAdoptionPlan =
  | (PortabilityGateOutcome & {
      adopted: AdoptionEntryRef[];
      skipped: AdoptionSkippedEntry[];
      invalidInherited: AdoptionInvalidEntry[];
      unsetHints: string[];
    })
  | PortabilityRefusal;

export interface DesktopAllowEntry {
  id: string;
  added: string;
  via: "prompt" | "settings" | "migrated";
  teamId?: string;
}

export interface DesktopBanEntry {
  id: string;
  added: string;
}

export interface CanonicalDoc {
  capabilities?: string[];
  desktopApps?: string[];
  desktopAlwaysAllow?: DesktopAllowEntry[];
  desktopPermaban?: DesktopBanEntry[];
  desktopApp?: string;
  axTreeApps?: string[];
  settings: Record<string, unknown>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

export const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
export const asciiCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const indexSpecs = (registry: SettingsRegistry): Map<string, SettingSpec> =>
  new Map(registry.entries.map((e) => [e.id, e]));

export function cloneCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneCanonical);
  if (!isObj(value)) return value;
  const out: Obj = {};
  for (const k of Object.keys(value).sort(asciiCmp)) {
    const cloned = cloneCanonical(value[k]);
    if (k === "__proto__") {
      Object.defineProperty(out, k, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[k] = cloned;
    }
  }
  return out;
}

export function serializeCanonicalV2(doc: CanonicalDoc): string {
  const out: Obj = { version: 2 };
  if (doc.capabilities !== undefined) out.capabilities = [...doc.capabilities];
  if (doc.desktopAlwaysAllow !== undefined) {
    out.desktopAlwaysAllow = doc.desktopAlwaysAllow.map((e) =>
      e.teamId
        ? { id: e.id, added: e.added, via: e.via, teamId: e.teamId }
        : { id: e.id, added: e.added, via: e.via },
    );
  }
  if (doc.desktopPermaban !== undefined)
    out.desktopPermaban = doc.desktopPermaban.map((e) => ({ id: e.id, added: e.added }));
  if (doc.desktopApp !== undefined) out.desktopApp = doc.desktopApp;
  if (doc.axTreeApps !== undefined) out.axTreeApps = [...doc.axTreeApps];
  const keys = Object.keys(doc.settings).sort(asciiCmp);
  if (keys.length > 0) {
    const sorted: Obj = {};
    for (const k of keys) sorted[k] = cloneCanonical(doc.settings[k]);
    out.settings = sorted;
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

function extractValidatedDoc(raw: Obj): CanonicalDoc {
  const settings: Record<string, unknown> = {};
  if (isObj(raw.settings))
    for (const k of Object.keys(raw.settings).sort(asciiCmp))
      settings[k] = cloneCanonical(raw.settings[k]);
  return {
    ...(Array.isArray(raw.capabilities)
      ? { capabilities: [...(raw.capabilities as string[])] }
      : {}),
    ...(Array.isArray(raw.desktopApps) ? { desktopApps: [...(raw.desktopApps as string[])] } : {}),
    ...(Array.isArray(raw.desktopAlwaysAllow)
      ? { desktopAlwaysAllow: raw.desktopAlwaysAllow as DesktopAllowEntry[] }
      : {}),
    ...(Array.isArray(raw.desktopPermaban)
      ? { desktopPermaban: raw.desktopPermaban as DesktopBanEntry[] }
      : {}),
    ...(isStr(raw.desktopApp) ? { desktopApp: raw.desktopApp } : {}),
    ...(Array.isArray(raw.axTreeApps) ? { axTreeApps: [...(raw.axTreeApps as string[])] } : {}),
    settings,
  };
}

export function resolvedLocalAllow(
  cur: CanonicalDoc,
  migratedAtIso?: string,
): DesktopAllowEntry[] | undefined {
  if (cur.desktopAlwaysAllow !== undefined) return cur.desktopAlwaysAllow;
  const at = migratedAtIso ?? "1970-01-01T00:00:00Z";
  return cur.desktopApps?.map((id) => ({ id, added: at, via: "migrated" as const }));
}

export function parseAndValidateText(
  text: string,
  registry: SettingsRegistry,
  specById: ReadonlyMap<string, SettingSpec>,
  opts: {
    rejectNonExportable: boolean;
    platform?: NodeJS.Platform;
    isHighReachDesktopApp?: (id: string) => boolean;
  },
): { ok: true; doc: CanonicalDoc } | PortabilityRefusal {
  if (
    text.length > MAX_SETTINGS_DOC_BYTES ||
    Buffer.byteLength(text, "utf8") > MAX_SETTINGS_DOC_BYTES
  ) {
    return { ok: false, code: "too-large" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, code: "invalid-json" };
  }
  if (!isObj(raw)) return { ok: false, code: "root-not-object" };
  for (const k of Object.keys(raw).sort(asciiCmp))
    if (!V2_TOP_KEYS.has(k)) return { ok: false, code: "unknown-key" };
  if (raw.version !== 1 && raw.version !== 2) return { ok: false, code: "unsupported-version" };
  if (raw.version === 1) {
    for (const k of Object.keys(raw).sort(asciiCmp))
      if (!V1_TOP_KEYS.has(k)) return { ok: false, code: "unknown-key" };
  } else if (raw.desktopApps !== undefined) return { ok: false, code: "invalid-file" };
  if (opts.rejectNonExportable) {
    if (raw.desktopApps !== undefined || raw.desktopAlwaysAllow !== undefined)
      return { ok: false, code: "secret-adjacent-import-refused", refusedKey: "desktop.apps" };
    if (raw.desktopPermaban !== undefined)
      return { ok: false, code: "secret-adjacent-import-refused", refusedKey: "desktop.permaban" };
    if (raw.desktopListsGeneration !== undefined || raw.desktopListsSeal !== undefined)
      return { ok: false, code: "secret-adjacent-import-refused" };
  }
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || !raw.capabilities.every(isStr))
      return { ok: false, code: "wrong-type" };
    if (raw.capabilities.length === 0)
      return { ok: false, code: "empty-capabilities", refusedKey: "capabilities.enabled" };
    for (const cap of raw.capabilities) {
      if (RETIRED_CAPS.has(cap))
        return { ok: false, code: "retired-capability", refusedKey: "capabilities.enabled" };
      if (NOT_OFFERED_CAPS.has(cap))
        return { ok: false, code: "capability-not-offered", refusedKey: "capabilities.enabled" };
    }
  }
  if (raw.settings !== undefined) {
    if (!isObj(raw.settings)) return { ok: false, code: "wrong-type" };
    const valOpts = opts.platform ? { platform: opts.platform } : undefined;
    for (const id of Object.keys(raw.settings).sort(asciiCmp)) {
      const spec = specById.get(id);
      if (!spec) return { ok: false, code: "unknown-key" };
      if (spec.status === "hard-line") return { ok: false, code: "hard-line-key", refusedKey: id };
      if (spec.status !== "settable") return { ok: false, code: "unknown-key", refusedKey: id };
      if (spec.fileKey !== null)
        return { ok: false, code: "top-level-key-in-settings", refusedKey: id };
      if (spec.env === null) return { ok: false, code: "store-only-key", refusedKey: id };
      if (opts.rejectNonExportable && !spec.export)
        return { ok: false, code: "secret-adjacent-import-refused", refusedKey: id };
      if (!spec.validator) return { ok: false, code: "unknown-key", refusedKey: id };
      const check = validateSettingValue(spec.validator, raw.settings[id], valOpts);
      if (!check.ok)
        return {
          ok: false,
          code: "invalid-setting-value",
          refusedKey: id,
          validationCode: check.code,
        };
    }
  }
  const gateCheck = evaluateSettingsTextGate(registry, null, text, {
    isHighReachDesktopApp: opts.isHighReachDesktopApp,
    platform: opts.platform,
  });
  if (gateCheck.invalidCode !== null) return { ok: false, code: gateCheck.invalidCode };
  return { ok: true, doc: extractValidatedDoc(raw) };
}

export function parseInheritedEnvValue(
  spec: SettingSpec,
  raw: string,
  platform?: NodeJS.Platform,
): { ok: true; value: unknown } | { ok: false; code: string } {
  if (!spec.validator) return { ok: false, code: "unknown-key" };
  const valOpts = platform ? { platform } : undefined;
  let candidate: unknown;
  if (spec.type === "bool") {
    const t = raw.trim();
    if (spec.validator === "bool-01" || spec.validator === "bool-one") {
      if (t !== "1" && t !== "0") return { ok: false, code: "not-a-boolean" };
      candidate = t === "1";
    } else {
      const l = t.toLowerCase();
      if (l !== "1" && l !== "true" && l !== "0" && l !== "false")
        return { ok: false, code: "not-a-boolean" };
      candidate = l === "1" || l === "true";
    }
  } else if (spec.type === "int") {
    const t = raw.trim();
    if (!STRICT_WHOLE_INT_RE.test(t)) {
      const c = validateSettingValue(spec.validator, Number.NaN, valOpts);
      return { ok: false, code: c.ok ? "invalid-int" : c.code };
    }
    const n = Number(t);
    candidate = Number.isSafeInteger(n) ? n : Number.NaN;
  } else if (
    spec.type === "string" ||
    spec.type === "enum" ||
    spec.type === "path" ||
    spec.type === "url"
  ) {
    candidate = raw;
  } else if (spec.type === "map") {
    return { ok: false, code: "unsupported-env-map" };
  } else {
    const items =
      raw.trim() === ""
        ? []
        : raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
    if (items.length === 0) return { ok: false, code: "empty-list" };
    if (spec.validator === "capability-list") {
      for (const cap of items) {
        if (RETIRED_CAPS.has(cap)) return { ok: false, code: "retired-capability" };
        if (NOT_OFFERED_CAPS.has(cap)) return { ok: false, code: "capability-not-offered" };
      }
    }
    candidate = items;
  }
  const check = validateSettingValue(spec.validator, candidate, valOpts);
  if (!check.ok) return { ok: false, code: check.code };
  if (
    (spec.validator === "workspace-path" || spec.validator === "profile-dir-path") &&
    isStr(candidate)
  ) {
    const norm = normalizeSettingDirPath(candidate, platform);
    if (norm !== null) candidate = norm;
  }
  return { ok: true, value: candidate };
}

export function evaluateCandidate(
  registry: SettingsRegistry,
  currentFileText: string | null,
  candidate: CanonicalDoc,
  isHighReachDesktopApp?: (bundleId: string) => boolean,
  platform?: NodeJS.Platform,
): PortabilityGateOutcome | PortabilityRefusal {
  const candidateJson = serializeCanonicalV2(candidate);
  const decision = evaluateSettingsTextGate(registry, currentFileText, candidateJson, {
    isHighReachDesktopApp,
    platform,
  });
  if (decision.invalidCode !== null) return { ok: false, code: decision.invalidCode };
  return {
    ok: true,
    candidateJson,
    gate: decision.gate,
    wideningChanges: decision.wideningChanges,
    ownerAuthReason: settingsOwnerAuthReason(decision),
  };
}
