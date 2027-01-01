// Pure TypeScript contract for RFC 0023 Slices S13 and S14:
// - exportSettingsText: strips non-exportable, secret-adjacent, hard-line, and
//   non-app keys; emits deterministic sorted version 2 JSON.
// - planSettingsImport: validates fail-closed, refuses hard-line and
//   non-exportable keys, preserves local non-exportable entries, and evaluates
//   widening gates via evaluateSettingsTextGate.
// - planSettingsAdoption: validates inherited BROWX_* values against the
//   registry, skips hard-line/secret/non-exportable/already-set entries,
//   evaluates widening gates, and emits display-only launchctl unsetenv hints.

import type { SettingSpec, SettingsRegistry } from "./settings-registry.js";
import {
  asciiCmp,
  cloneCanonical,
  evaluateCandidate,
  hasOwn,
  indexSpecs,
  parseAndValidateText,
  parseInheritedEnvValue,
  resolvedLocalAllow,
  serializeCanonicalV2,
  type AdoptionEntryRef,
  type AdoptionInvalidEntry,
  type AdoptionSkippedEntry,
  type CanonicalDoc,
  type SettingsAdoptionOptions,
  type SettingsAdoptionPlan,
  type SettingsExportResult,
  type SettingsImportPlan,
  type SettingsPortabilityOptions,
} from "./settings-portability-doc.js";

export type {
  AdoptionEntryRef,
  AdoptionInvalidEntry,
  AdoptionSkipReason,
  AdoptionSkippedEntry,
  PortabilityGateOutcome,
  PortabilityRefusal,
  SettingsAdoptionOptions,
  SettingsAdoptionPlan,
  SettingsExportResult,
  SettingsImportPlan,
  SettingsPortabilityOptions,
} from "./settings-portability-doc.js";

const SAFE_ENV_NAME_RE = /^BROWX_[A-Z0-9_]+$/;

/** Export portable version 2 settings JSON (RFC 0023 section 5.5). */
export function exportSettingsText(
  currentFileText: string,
  registry: SettingsRegistry,
  options: SettingsPortabilityOptions = {},
): SettingsExportResult {
  if (options.configReadOnly) return { ok: false, code: "config-readonly" };
  const specById = indexSpecs(registry);
  const parsed = parseAndValidateText(currentFileText, registry, specById, {
    rejectNonExportable: false,
    platform: options.platform,
    isHighReachDesktopApp: options.isHighReachDesktopApp,
  });
  if (!parsed.ok) return parsed;
  const src = parsed.doc;
  const omitted = new Set<string>();
  const out: CanonicalDoc = { settings: {} };
  if (src.capabilities !== undefined) {
    const capSpec = specById.get("capabilities.enabled");
    if (capSpec?.status === "settable" && capSpec.export) out.capabilities = [...src.capabilities];
    else omitted.add("capabilities.enabled");
  }
  if (src.desktopAlwaysAllow !== undefined || src.desktopApps !== undefined)
    omitted.add("desktop.apps");
  if (src.desktopPermaban !== undefined) omitted.add("desktop.permaban");
  if (src.desktopApp !== undefined) omitted.add("desktop.defaultApp");
  if (src.axTreeApps !== undefined) {
    if (src.axTreeApps.length > 0) omitted.add("desktop.axTreeApps");
    else out.axTreeApps = [];
  }
  for (const id of Object.keys(src.settings).sort(asciiCmp)) {
    const spec = specById.get(id);
    const nonEmptyEnhanced =
      id === "desktop.axEnhancedApps" &&
      Array.isArray(src.settings[id]) &&
      src.settings[id].length > 0;
    if (!spec || spec.status !== "settable" || !spec.export || nonEmptyEnhanced) omitted.add(id);
    else out.settings[id] = cloneCanonical(src.settings[id]);
  }
  return {
    ok: true,
    exportedJson: serializeCanonicalV2(out),
    omittedKeys: [...omitted].sort(asciiCmp),
  };
}

/** Plan importing a portable settings file over currentFileText (RFC 0023 section 5.5). */
export function planSettingsImport(
  currentFileText: string | null,
  importFileText: string,
  registry: SettingsRegistry,
  options: SettingsPortabilityOptions = {},
): SettingsImportPlan {
  if (options.configReadOnly) return { ok: false, code: "config-readonly" };
  const specById = indexSpecs(registry);
  const imported = parseAndValidateText(importFileText, registry, specById, {
    rejectNonExportable: true,
    platform: options.platform,
    isHighReachDesktopApp: options.isHighReachDesktopApp,
  });
  if (!imported.ok) return imported;
  const candidate: CanonicalDoc = {
    ...(imported.doc.capabilities !== undefined
      ? { capabilities: [...imported.doc.capabilities] }
      : {}),
    ...(imported.doc.axTreeApps !== undefined ? { axTreeApps: [...imported.doc.axTreeApps] } : {}),
    settings: { ...imported.doc.settings },
  };
  const importedKeys = new Set<string>(Object.keys(imported.doc.settings));
  if (imported.doc.capabilities !== undefined) importedKeys.add("capabilities.enabled");
  if (imported.doc.axTreeApps !== undefined) importedKeys.add("desktop.axTreeApps");
  const preservedLocal = new Set<string>();
  const removed = new Set<string>();
  if (currentFileText !== null) {
    const current = parseAndValidateText(currentFileText, registry, specById, {
      rejectNonExportable: false,
      platform: options.platform,
      isHighReachDesktopApp: options.isHighReachDesktopApp,
    });
    // A current file that does not load ends the plan with its error, which
    // keeps its local entries, the blocked apps among them.
    if (!current.ok) return current;
    const cur = current.doc;
    if (cur.capabilities !== undefined && candidate.capabilities === undefined)
      removed.add("capabilities.enabled");
    const localAllow = resolvedLocalAllow(cur, options.migratedAtIso);
    if (localAllow !== undefined) {
      candidate.desktopAlwaysAllow = localAllow;
      preservedLocal.add("desktop.apps");
      if (cur.desktopApp !== undefined) {
        candidate.desktopApp = cur.desktopApp;
        preservedLocal.add("desktop.defaultApp");
      }
      if (
        cur.axTreeApps !== undefined &&
        cur.axTreeApps.length > 0 &&
        candidate.axTreeApps === undefined
      ) {
        candidate.axTreeApps = [...cur.axTreeApps];
        preservedLocal.add("desktop.axTreeApps");
      }
    }
    if (cur.desktopPermaban !== undefined) {
      candidate.desktopPermaban = cur.desktopPermaban;
      preservedLocal.add("desktop.permaban");
    }
    for (const id of Object.keys(cur.settings).sort(asciiCmp)) {
      const spec = specById.get(id);
      if (!spec) continue;
      const localEnhanced =
        id === "desktop.axEnhancedApps" &&
        candidate.desktopAlwaysAllow !== undefined &&
        Array.isArray(cur.settings[id]) &&
        cur.settings[id].length > 0 &&
        !hasOwn(candidate.settings, id);
      if (!spec.export || localEnhanced) {
        candidate.settings[id] = cloneCanonical(cur.settings[id]);
        preservedLocal.add(id);
      } else if (!hasOwn(candidate.settings, id)) removed.add(id);
    }
  }
  const outcome = evaluateCandidate(
    registry,
    currentFileText,
    candidate,
    options.isHighReachDesktopApp,
    options.platform,
  );
  if (!outcome.ok) return outcome;
  return {
    ...outcome,
    importedKeys: [...importedKeys].sort(asciiCmp),
    preservedLocalKeys: [...preservedLocal].sort(asciiCmp),
    removedKeys: [...removed].sort(asciiCmp),
  };
}

function isAlreadyExplicitlySet(doc: CanonicalDoc, spec: SettingSpec): boolean {
  if (spec.fileKey === "capabilities") return doc.capabilities !== undefined;
  if (spec.fileKey === "desktopAlwaysAllow" || spec.fileKey === "desktopApps")
    return doc.desktopAlwaysAllow !== undefined || doc.desktopApps !== undefined;
  if (spec.fileKey === "desktopPermaban") return doc.desktopPermaban !== undefined;
  if (spec.fileKey === "desktopApp") return doc.desktopApp !== undefined;
  if (spec.fileKey === "axTreeApps") return doc.axTreeApps !== undefined;
  return hasOwn(doc.settings, spec.id);
}

function applyAdoptedEntry(
  candidate: CanonicalDoc,
  spec: SettingSpec,
  value: unknown,
  allowedLower: ReadonlySet<string>,
  bannedLower: ReadonlySet<string>,
): string | null {
  if (spec.fileKey === "capabilities") {
    candidate.capabilities = value as string[];
    return null;
  }
  if (spec.fileKey === "desktopApp") {
    const app = value as string;
    if (!allowedLower.has(app.toLowerCase()) || bannedLower.has(app.toLowerCase()))
      return "default-not-listed";
    candidate.desktopApp = app;
    return null;
  }
  if (spec.fileKey === "axTreeApps") {
    const apps = value as string[];
    if (apps.some((id) => !allowedLower.has(id.toLowerCase()))) return "ax-tree-app-not-listed";
    candidate.axTreeApps = apps;
    return null;
  }
  if (spec.id === "desktop.axEnhancedApps") {
    const apps = value as string[];
    const treeLower = new Set((candidate.axTreeApps ?? []).map((id) => id.toLowerCase()));
    if (
      apps.some((id) => !allowedLower.has(id.toLowerCase()) || !treeLower.has(id.toLowerCase()))
    ) {
      return "ax-enhanced-app-not-listed";
    }
  }
  candidate.settings[spec.id] = value;
  return null;
}

/** Plan adopting inherited BROWX_* launch-environment variables (RFC 0023 section 6). */
export function planSettingsAdoption(
  currentFileText: string | null,
  inheritedEnv: Readonly<Record<string, string | undefined>>,
  registry: SettingsRegistry,
  options: SettingsAdoptionOptions = {},
): SettingsAdoptionPlan {
  const specById = indexSpecs(registry);
  let filterIds: Set<string> | null = null;
  if (options.settingIds !== undefined) {
    filterIds = new Set<string>();
    for (const id of options.settingIds) {
      if (!specById.has(id)) return { ok: false, code: "unknown-key" };
      filterIds.add(id);
    }
  }
  let candidate: CanonicalDoc = { settings: {} };
  if (currentFileText !== null) {
    const parsed = parseAndValidateText(currentFileText, registry, specById, {
      rejectNonExportable: false,
      platform: options.platform,
      isHighReachDesktopApp: options.isHighReachDesktopApp,
    });
    if (!parsed.ok) return parsed;
    const cur = parsed.doc;
    const localAllow = resolvedLocalAllow(cur, options.migratedAtIso);
    candidate = {
      ...(cur.capabilities !== undefined ? { capabilities: [...cur.capabilities] } : {}),
      ...(localAllow !== undefined ? { desktopAlwaysAllow: localAllow } : {}),
      ...(cur.desktopPermaban !== undefined ? { desktopPermaban: cur.desktopPermaban } : {}),
      ...(cur.desktopApp !== undefined ? { desktopApp: cur.desktopApp } : {}),
      ...(cur.axTreeApps !== undefined ? { axTreeApps: [...cur.axTreeApps] } : {}),
      settings: { ...cur.settings },
    };
  }
  const allowedLower = new Set((candidate.desktopAlwaysAllow ?? []).map((e) => e.id.toLowerCase()));
  const bannedLower = new Set((candidate.desktopPermaban ?? []).map((e) => e.id.toLowerCase()));
  const adopted: AdoptionEntryRef[] = [];
  const skipped: AdoptionSkippedEntry[] = [];
  const invalidInherited: AdoptionInvalidEntry[] = [];
  const ordered = [...registry.entries].sort(
    (a, b) => (a.fileKey !== null ? 0 : 1) - (b.fileKey !== null ? 0 : 1) || asciiCmp(a.id, b.id),
  );
  for (const spec of ordered) {
    if (spec.env === null || (filterIds !== null && !filterIds.has(spec.id))) continue;
    const raw = inheritedEnv[spec.env];
    if (raw === undefined || raw === "") continue;
    if (spec.status === "hard-line") {
      skipped.push({ id: spec.id, env: spec.env, reason: "hard-line" });
      continue;
    }
    if (spec.status !== "settable") {
      skipped.push({ id: spec.id, env: spec.env, reason: spec.status });
      continue;
    }
    if (!spec.export) {
      skipped.push({
        id: spec.id,
        env: spec.env,
        reason: spec.kind.includes("secret-adjacent") ? "secret-adjacent" : "non-exportable",
      });
      continue;
    }
    if (isAlreadyExplicitlySet(candidate, spec)) {
      skipped.push({ id: spec.id, env: spec.env, reason: "already-set" });
      continue;
    }
    const parsedVal = parseInheritedEnvValue(spec, raw, options.platform);
    if (!parsedVal.ok) {
      invalidInherited.push({ id: spec.id, env: spec.env, code: parsedVal.code });
      continue;
    }
    const depErr = applyAdoptedEntry(candidate, spec, parsedVal.value, allowedLower, bannedLower);
    if (depErr !== null) {
      invalidInherited.push({ id: spec.id, env: spec.env, code: depErr });
      continue;
    }
    adopted.push({ id: spec.id, env: spec.env });
  }
  adopted.sort((a, b) => asciiCmp(a.id, b.id));
  skipped.sort((a, b) => asciiCmp(a.id, b.id));
  invalidInherited.sort((a, b) => asciiCmp(a.id, b.id));
  const outcome = evaluateCandidate(
    registry,
    currentFileText,
    candidate,
    options.isHighReachDesktopApp,
    options.platform,
  );
  if (!outcome.ok) return outcome;
  return {
    ...outcome,
    adopted,
    skipped,
    invalidInherited,
    unsetHints: adopted
      .filter((e) => SAFE_ENV_NAME_RE.test(e.env))
      .map((e) => `launchctl unsetenv ${e.env}`),
  };
}
