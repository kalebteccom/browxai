// Pure TypeScript reference implementation of the settings-file gate function
// (RFC 0023 section 2.6; RFC 0025 section 3.3).
//
// Evaluates the required gate (`none`, `sheet`, `owner`) for a proposed write
// from `before` to `after` against the settings registry. Pinned to Swift's
// `evaluateSettingsBytesGate` in `macos/launcher/status-owner-auth-model.swift`
// through the shared golden file `test/fixtures/app-settings/settings-gate.json`.

import { highReachEntries } from "../engine/adapters/desktop/desktop-high-reach.js";
import {
  evaluateSettingChange,
  settingPaneDisplayName,
  strictestGate,
  type SettingGate,
  type SettingPane,
  type SettingSpec,
  type SettingsRegistry,
} from "./settings-registry.js";
import {
  parseSettingsObject,
  type ParsedSettingsDoc,
  type SettingDiagnostic,
} from "./settings-gate-parse.js";

export type { SettingDiagnostic };

const MACOS_HIGH_REACH_IDS = new Set(
  Object.values(highReachEntries("macos"))
    .flat()
    .map((id) => id.toLowerCase()),
);

function defaultIsHighReachDesktopApp(bundleId: string): boolean {
  return MACOS_HIGH_REACH_IDS.has(bundleId.toLowerCase());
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
  /** Target platform for path validation (defaults to the host `process.platform`). */
  platform?: NodeJS.Platform;
}

function failClosed(code: string): SettingsGateDecision {
  return { gate: "owner", wideningChanges: [], invalidCode: code };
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
      return Object.prototype.hasOwnProperty.call(doc.settings, spec.id)
        ? doc.settings[spec.id]
        : spec.default;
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
  const parseOpts = options.platform ? { platform: options.platform } : undefined;
  const afterParsed = parseSettingsObject(afterRaw, specById, parseOpts);
  if (!afterParsed.ok) return failClosed(afterParsed.code);
  if (afterParsed.doc.settingDiagnostics.length > 0) {
    return failClosed("invalid-setting-value");
  }

  let beforeDoc: ParsedSettingsDoc = { version: 2, settings: {}, settingDiagnostics: [] };
  if (beforeText !== null) {
    try {
      const beforeRaw: unknown = JSON.parse(beforeText);
      const beforeParsed = parseSettingsObject(beforeRaw, specById, parseOpts);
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
