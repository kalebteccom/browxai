// Pure TypeScript reference implementation of the settings-file gate function
// (RFC 0023 section 2.6; RFC 0025 section 3.3).
//
// Evaluates the required gate (`none`, `sheet`, `owner`) for a proposed write
// from `before` to `after` against the settings registry. Pinned to Swift's
// `evaluateSettingsBytesGate` in `macos/launcher/status-owner-auth-model.swift`
// through the shared golden file `test/fixtures/app-settings/settings-gate.json`.

import { highReachEntries } from "../engine/adapters/desktop/desktop-high-reach.js";
import { builtInPermabanEntries } from "../engine/adapters/desktop/desktop-permaban.js";
import {
  evaluateSettingChange,
  settingPaneDisplayName,
  strictestGate,
  type SettingGate,
  type SettingPane,
  type SettingSpec,
  type SettingsRegistry,
} from "./settings-registry.js";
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

const MACOS_HIGH_REACH_IDS = new Set(
  Object.values(highReachEntries("macos"))
    .flat()
    .map((id) => id.toLowerCase()),
);
const MACOS_BUILT_IN_BANS = builtInPermabanEntries("macos");

function defaultIsHighReachDesktopApp(bundleId: string): boolean {
  return MACOS_HIGH_REACH_IDS.has(bundleId.toLowerCase());
}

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

export interface SettingsGateChange {
  id: string;
  pane: SettingPane | null;
  gate: SettingGate;
  ownerItems: string[];
}

export interface SettingsGateDecision {
  gate: SettingGate;
  wideningChanges: SettingsGateChange[];
  /** Non-null when `after` failed structural, registry, or value validation (fails closed to `owner`). */
  invalidCode: string | null;
}

export interface SettingsGateOptions {
  /** Predicate identifying high-reach desktop bundle IDs (defaults to the real macOS table). */
  isHighReachDesktopApp?: (bundleId: string) => boolean;
}

interface ParsedSettingsDoc {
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

function failClosed(code: string): SettingsGateDecision {
  return { gate: "owner", wideningChanges: [], invalidCode: code };
}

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

function parseSettingsObject(
  raw: unknown,
  specById: ReadonlyMap<string, SettingSpec>,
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
      const check = validateSettingValue(spec.validator, val);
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

function effectiveValueForSpec(doc: ParsedSettingsDoc, spec: SettingSpec): unknown {
  switch (spec.fileKey) {
    case "capabilities":
      return doc.capabilities ?? spec.default;
    case "desktopAlwaysAllow":
    case "desktopApps":
      if (doc.desktopAlwaysAllow !== undefined) return doc.desktopAlwaysAllow.map((e) => e.id);
      if (doc.desktopApps !== undefined) return doc.desktopApps;
      return spec.default;
    case "desktopPermaban":
      if (doc.desktopPermaban !== undefined) return doc.desktopPermaban.map((e) => e.id);
      return spec.default;
    case "desktopApp":
      return doc.desktopApp ?? spec.default;
    case "axTreeApps":
      return doc.axTreeApps ?? spec.default;
    case null:
      return spec.id in doc.settings ? doc.settings[spec.id] : spec.default;
  }
}

/** True when `after` promotes any high-reach desktop app from R7 (`via: migrated`
 *  or legacy v1 `desktopApps`) to confirmed Permanent Allow (`via: settings` or
 *  `via: prompt`), which requires owner authentication (RFC 0025 section 3.1). */
function promotesMigratedHighReachAllow(
  before: ParsedSettingsDoc,
  after: ParsedSettingsDoc,
  isHighReach: (bundleId: string) => boolean,
): boolean {
  if (!after.desktopAlwaysAllow) return false;
  const beforeConfirmed = new Set(
    (before.desktopAlwaysAllow ?? [])
      .filter((e) => e.via !== "migrated")
      .map((e) => e.id.toLowerCase()),
  );
  for (const entry of after.desktopAlwaysAllow) {
    if (entry.via === "migrated") continue;
    if (!isHighReach(entry.id)) continue;
    if (!beforeConfirmed.has(entry.id.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** Evaluate the required gate (`none`, `sheet`, `owner`) for writing `afterText`
 *  over `beforeText`. Matches Swift's `evaluateSettingsBytesGate` semantics:
 *  - A valid `beforeText` with `onInvalid: ignore` or `strictest` diagnostics keeps
 *    every other valid key (and applies strictest coercions), matching what the
 *    launcher runs. A malformed or `fail-closed` `beforeText` falls back to registry
 *    defaults (RFC 0023 section 2.6).
 *  - Any validation error or diagnostic in `afterText` fails closed to `owner`. */
export function evaluateSettingsTextGate(
  registry: SettingsRegistry,
  beforeText: string | null,
  afterText: string,
  options: SettingsGateOptions = {},
): SettingsGateDecision {
  const specById = new Map<string, SettingSpec>(registry.entries.map((e) => [e.id, e]));

  let afterRaw: unknown;
  try {
    afterRaw = JSON.parse(afterText);
  } catch {
    return failClosed("invalid-json");
  }
  const afterParsed = parseSettingsObject(afterRaw, specById);
  if (!afterParsed.ok) return failClosed(afterParsed.code);
  if (afterParsed.doc.settingDiagnostics.length > 0) {
    return failClosed("invalid-setting-value");
  }

  let beforeDoc: ParsedSettingsDoc = { version: 2, settings: {}, settingDiagnostics: [] };
  if (beforeText !== null) {
    try {
      const beforeRaw: unknown = JSON.parse(beforeText);
      const beforeParsed = parseSettingsObject(beforeRaw, specById);
      if (beforeParsed.ok) beforeDoc = beforeParsed.doc;
    } catch {
      // Unparseable prior file counts as registry defaults (fail-closed toward gating).
    }
  }

  return evaluateParsedSettingsGate(registry, beforeDoc, afterParsed.doc, options);
}

function evaluateParsedSettingsGate(
  registry: SettingsRegistry,
  before: ParsedSettingsDoc,
  after: ParsedSettingsDoc,
  options: SettingsGateOptions,
): SettingsGateDecision {
  const isHighReach = options.isHighReachDesktopApp ?? defaultIsHighReachDesktopApp;
  let gate: SettingGate = "none";
  const wideningChanges: SettingsGateChange[] = [];

  for (const spec of registry.entries) {
    if (spec.status !== "settable") continue;
    if (spec.fileKey === null && spec.env === null) continue;

    const beforeVal = effectiveValueForSpec(before, spec);
    const afterVal = effectiveValueForSpec(after, spec);
    let evalResult = evaluateSettingChange(spec, beforeVal, afterVal);

    if (
      spec.id === "desktop.apps" &&
      !evalResult.widens &&
      promotesMigratedHighReachAllow(before, after, isHighReach)
    ) {
      evalResult = { widens: true, gate: spec.gate, ownerItems: [] };
    }

    if (evalResult.widens) {
      wideningChanges.push({
        id: spec.id,
        pane: spec.pane,
        gate: evalResult.gate,
        ownerItems: evalResult.ownerItems,
      });
      gate = strictestGate(gate, evalResult.gate);
    }
  }

  return { gate, wideningChanges, invalidCode: null };
}

function spokenList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** Format the macOS `LAContext` reason string for an owner-gated decision
 *  (RFC 0023 section 2.6). Returns null when owner authentication is not needed. */
export function settingsOwnerAuthReason(decision: SettingsGateDecision): string | null {
  if (decision.gate !== "owner") return null;
  if (decision.invalidCode !== null) return "change settings in its settings file";

  const ownerChanges = decision.wideningChanges.filter((c) => c.gate === "owner");
  if (
    ownerChanges.length === 1 &&
    ownerChanges[0]!.id === "capabilities.enabled" &&
    ownerChanges[0]!.ownerItems.length > 0
  ) {
    return `turn on ${spokenList(ownerChanges[0]!.ownerItems)} in its settings file`;
  }

  const uniquePanes: string[] = [];
  for (const change of ownerChanges) {
    const label = change.pane ? settingPaneDisplayName(change.pane) : "Settings";
    if (!uniquePanes.includes(label)) uniquePanes.push(label);
  }
  if (uniquePanes.length === 0) return "change settings in its settings file";
  if (uniquePanes.length <= 3) {
    return `change ${spokenList(uniquePanes)} in its settings file`;
  }
  const firstTwo = new Set([uniquePanes[0]!, uniquePanes[1]!]);
  const remaining = ownerChanges.filter((c) => {
    const label = c.pane ? settingPaneDisplayName(c.pane) : "Settings";
    return !firstTwo.has(label);
  }).length;
  return `change ${uniquePanes[0]!}, ${uniquePanes[1]!} and ${remaining} more settings in its settings file`;
}
