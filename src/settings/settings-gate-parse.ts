// Structural and value parsing for settings-file JSON documents evaluated by
// the settings gate (RFC 0023 section 2.6; RFC 0025 section 3.3).

import { builtInPermabanEntries } from "../engine/adapters/desktop/desktop-permaban.js";
import type { SettingSpec } from "./settings-registry-types.js";
import { validateSettingValue } from "./settings-validators.js";

const V1_TOP_KEYS = new Set(["version", "capabilities", "desktopApps", "desktopApp", "axTreeApps"]);
const V2_TOP_KEYS = new Set([
  "version",
  "capabilities",
  "desktopApps",
  "desktopApp",
  "axTreeApps",
  "desktopAlwaysAllow",
  "desktopPermaban",
  "desktopListsGeneration",
  "desktopListsSeal",
  "settings",
]);
const ALLOW_ENTRY_KEYS = new Set(["id", "added", "via", "teamId"]);
const BAN_ENTRY_KEYS = new Set(["id", "added"]);
const ALLOW_VIA = new Set(["prompt", "settings", "migrated"]);
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;

function isValidTeamId(value: unknown): value is string {
  return typeof value === "string" && (value === "apple" || TEAM_ID_RE.test(value));
}

const NOT_OFFERED_CAPABILITIES = new Set([
  "credentials",
  "captcha",
  "native-secrets",
  "operator-channel",
  "live-view",
]);
const RETIRED_CAPABILITIES = new Set(["unstable"]);
const ISO_UTC_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MACOS_BUILT_IN_BANS = builtInPermabanEntries("macos");

function builtInBanErrorCode(bundleId: string): "self-app" | "built-in-ban" | null {
  const lower = bundleId.toLowerCase();
  for (const entry of MACOS_BUILT_IN_BANS) {
    const root = entry.key.toLowerCase();
    if (lower === root || (entry.family && lower.startsWith(`${root}.`))) {
      return entry.self ? "self-app" : "built-in-ban";
    }
  }
  return null;
}

export interface SettingDiagnostic {
  id: string;
  code: string;
  action: "ignored" | "strictest";
}

export interface ParsedSettingsDoc {
  version: 1 | 2;
  capabilities?: string[];
  desktopApps?: string[];
  desktopAlwaysAllow?: Array<{
    id: string;
    added: string;
    via: "prompt" | "settings" | "migrated";
    teamId?: string;
  }>;
  desktopPermaban?: Array<{ id: string; added: string }>;
  desktopApp?: string;
  axTreeApps?: string[];
  settings: Record<string, unknown>;
  settingDiagnostics: SettingDiagnostic[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

function strictestSettingValue(spec: SettingSpec): unknown {
  if (spec.type === "bool") {
    if (spec.widens === "false") return true;
    if (spec.widens === "true") return false;
  }
  return undefined;
}

function validateDesktopEntryList(
  raw: unknown,
  kind: "desktopAlwaysAllow" | "desktopPermaban",
):
  | {
      ok: true;
      entries: Array<{
        id: string;
        added: string;
        via?: "prompt" | "settings" | "migrated";
        teamId?: string;
      }>;
    }
  | { ok: false; code: string } {
  if (!Array.isArray(raw)) return { ok: false, code: "wrong-type" };
  if (raw.length > 256) return { ok: false, code: "too-many-apps" };
  const allowedKeys = kind === "desktopAlwaysAllow" ? ALLOW_ENTRY_KEYS : BAN_ENTRY_KEYS;
  const ids: string[] = [];
  const entries: Array<{
    id: string;
    added: string;
    via?: "prompt" | "settings" | "migrated";
    teamId?: string;
  }> = [];
  for (const item of raw) {
    if (!isObj(item)) return { ok: false, code: "wrong-type" };
    for (const k of Object.keys(item)) {
      if (!allowedKeys.has(k)) return { ok: false, code: "invalid-entry" };
    }
    if (!isStr(item.id)) return { ok: false, code: "invalid-entry" };
    if (!isStr(item.added) || !ISO_UTC_TS.test(item.added)) {
      return { ok: false, code: "invalid-entry" };
    }
    let via: "prompt" | "settings" | "migrated" | undefined;
    let teamId: string | undefined;
    if (kind === "desktopAlwaysAllow") {
      if (!isStr(item.via) || !ALLOW_VIA.has(item.via)) {
        return { ok: false, code: "invalid-entry" };
      }
      via = item.via as "prompt" | "settings" | "migrated";
      if (item.teamId !== undefined) {
        if (!isValidTeamId(item.teamId)) return { ok: false, code: "invalid-entry" };
        teamId = item.teamId;
      }
      if ((via === "prompt" || via === "settings") && teamId === undefined) {
        return { ok: false, code: "invalid-entry" };
      }
    }
    ids.push(item.id);
    entries.push({
      id: item.id,
      added: item.added,
      ...(via ? { via } : {}),
      ...(teamId ? { teamId } : {}),
    });
  }
  const idCheck = validateSettingValue("macos-bundle-id-list", ids);
  if (!idCheck.ok) return { ok: false, code: idCheck.code };
  for (const id of ids) {
    const banErr = builtInBanErrorCode(id);
    if (banErr !== null) return { ok: false, code: banErr };
  }
  return { ok: true, entries };
}

export function parseSettingsObject(
  raw: unknown,
  specById: ReadonlyMap<string, SettingSpec>,
  opts?: { readonly platform?: NodeJS.Platform },
): { ok: true; doc: ParsedSettingsDoc } | { ok: false; code: string } {
  if (!isObj(raw)) return { ok: false, code: "root-not-object" };
  for (const k of Object.keys(raw).sort()) {
    if (!V2_TOP_KEYS.has(k)) return { ok: false, code: "unknown-key" };
  }
  if (raw.version !== 1 && raw.version !== 2) {
    return { ok: false, code: "unsupported-version" };
  }
  if (raw.desktopApps !== undefined && raw.desktopAlwaysAllow !== undefined) {
    return { ok: false, code: "invalid-file" };
  }
  if (raw.version === 1) {
    for (const k of Object.keys(raw).sort()) {
      if (!V1_TOP_KEYS.has(k)) return { ok: false, code: "unknown-key" };
    }
  } else if (raw.desktopApps !== undefined) {
    return { ok: false, code: "invalid-file" };
  }

  const doc: ParsedSettingsDoc = { version: raw.version, settings: {}, settingDiagnostics: [] };

  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || !raw.capabilities.every(isStr)) {
      return { ok: false, code: "wrong-type" };
    }
    if (raw.capabilities.length === 0) return { ok: false, code: "empty-capabilities" };
    const seenCaps = new Set<string>();
    for (const cap of raw.capabilities) {
      if (RETIRED_CAPABILITIES.has(cap)) return { ok: false, code: "retired-capability" };
      if (NOT_OFFERED_CAPABILITIES.has(cap)) return { ok: false, code: "capability-not-offered" };
      if (seenCaps.has(cap)) return { ok: false, code: "duplicate-capability" };
      seenCaps.add(cap);
    }
    const check = validateSettingValue("capability-list", raw.capabilities);
    if (!check.ok) return { ok: false, code: check.code };
    doc.capabilities = raw.capabilities;
  }

  if (raw.desktopApps !== undefined) {
    if (!Array.isArray(raw.desktopApps) || !raw.desktopApps.every(isStr)) {
      return { ok: false, code: "wrong-type" };
    }
    if (raw.desktopApps.length > 64) return { ok: false, code: "too-many-apps" };
    const check = validateSettingValue("macos-bundle-id-list", raw.desktopApps);
    if (!check.ok) return { ok: false, code: check.code };
    for (const id of raw.desktopApps) {
      const banErr = builtInBanErrorCode(id);
      if (banErr !== null) return { ok: false, code: banErr };
    }
    doc.desktopApps = raw.desktopApps;
  }

  if (raw.desktopAlwaysAllow !== undefined) {
    const res = validateDesktopEntryList(raw.desktopAlwaysAllow, "desktopAlwaysAllow");
    if (!res.ok) return res;
    doc.desktopAlwaysAllow = res.entries as ParsedSettingsDoc["desktopAlwaysAllow"];
  }

  if (raw.desktopPermaban !== undefined) {
    const res = validateDesktopEntryList(raw.desktopPermaban, "desktopPermaban");
    if (!res.ok) return res;
    doc.desktopPermaban = res.entries;
  }

  if (raw.desktopListsGeneration !== undefined) {
    if (typeof raw.desktopListsGeneration !== "number") {
      return { ok: false, code: "wrong-type" };
    }
    if (!Number.isSafeInteger(raw.desktopListsGeneration) || raw.desktopListsGeneration < 1) {
      return { ok: false, code: "invalid-entry" };
    }
  }

  if (raw.desktopListsSeal !== undefined && !isStr(raw.desktopListsSeal)) {
    return { ok: false, code: "wrong-type" };
  }

  const allowedIds = doc.desktopAlwaysAllow
    ? doc.desktopAlwaysAllow.map((e) => e.id)
    : (doc.desktopApps ?? []);
  const allowedLower = new Set(allowedIds.map((id) => id.toLowerCase()));
  const bannedLower = new Set((doc.desktopPermaban ?? []).map((e) => e.id.toLowerCase()));

  if (raw.desktopApp !== undefined) {
    if (!isStr(raw.desktopApp)) return { ok: false, code: "wrong-type" };
    const check = validateSettingValue("macos-bundle-id", raw.desktopApp);
    if (!check.ok) return { ok: false, code: check.code };
    const banErr = builtInBanErrorCode(raw.desktopApp);
    if (banErr !== null) return { ok: false, code: banErr };
    const lower = raw.desktopApp.toLowerCase();
    if (!allowedLower.has(lower) || bannedLower.has(lower)) {
      return { ok: false, code: "default-not-listed" };
    }
    doc.desktopApp = raw.desktopApp;
  } else if (doc.version === 1 && (doc.desktopApps?.length ?? 0) > 1) {
    return { ok: false, code: "no-default-app" };
  }

  if (raw.axTreeApps !== undefined) {
    if (!Array.isArray(raw.axTreeApps) || !raw.axTreeApps.every(isStr)) {
      return { ok: false, code: "wrong-type" };
    }
    const check = validateSettingValue("macos-bundle-id-list", raw.axTreeApps);
    if (!check.ok) return { ok: false, code: check.code };
    for (const id of raw.axTreeApps) {
      const banErr = builtInBanErrorCode(id);
      if (banErr !== null) return { ok: false, code: banErr };
      if (!allowedLower.has(id.toLowerCase())) {
        return { ok: false, code: "ax-tree-app-not-listed" };
      }
    }
    doc.axTreeApps = raw.axTreeApps;
  }

  if (raw.settings !== undefined) {
    if (!isObj(raw.settings)) return { ok: false, code: "wrong-type" };
    for (const id of Object.keys(raw.settings).sort()) {
      const spec = specById.get(id);
      if (!spec) return { ok: false, code: "unknown-key" };
      if (spec.status === "hard-line") return { ok: false, code: "hard-line-key" };
      if (spec.status !== "settable") return { ok: false, code: "unknown-key" };
      if (spec.fileKey !== null) return { ok: false, code: "top-level-key-in-settings" };
      if (spec.env === null) return { ok: false, code: "store-only-key" };
      if (!spec.validator || !spec.onInvalid) return { ok: false, code: "unknown-key" };
      const val = raw.settings[id];
      const check = validateSettingValue(spec.validator, val, opts);
      if (check.ok) {
        doc.settings[id] = val;
      } else if (spec.onInvalid === "ignore") {
        doc.settingDiagnostics.push({ id, code: check.code, action: "ignored" });
      } else if (spec.onInvalid === "strictest") {
        const strict = strictestSettingValue(spec);
        if (strict === undefined) return { ok: false, code: "invalid-setting-value" };
        doc.settings[id] = strict;
        doc.settingDiagnostics.push({ id, code: check.code, action: "strictest" });
      } else {
        return { ok: false, code: "invalid-setting-value" };
      }
    }
    const enhanced = doc.settings["desktop.axEnhancedApps"];
    if (Array.isArray(enhanced)) {
      const treeLower = new Set((doc.axTreeApps ?? []).map((id) => id.toLowerCase()));
      for (const id of enhanced) {
        if (!isStr(id)) return { ok: false, code: "invalid-setting-value" };
        const banErr = builtInBanErrorCode(id);
        if (banErr !== null) return { ok: false, code: banErr };
        const lower = id.toLowerCase();
        if (!allowedLower.has(lower) || !treeLower.has(lower)) {
          return { ok: false, code: "ax-enhanced-app-not-listed" };
        }
      }
    }
  }

  return { ok: true, doc };
}
