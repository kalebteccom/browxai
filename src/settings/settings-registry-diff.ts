// Widening classification, gate ordering, and pane display titles for settings
// transitions (RFC 0023 sections 2.2 and 2.6).

import type { SettingGate, SettingPane, SettingSpec } from "./settings-registry-types.js";

export interface SettingChangeEvaluation {
  widens: boolean;
  gate: SettingGate;
  /** Specific widening values that matched `spec.ownerValues` (in `after` order). */
  ownerItems: string[];
}

const GATE_STRENGTH: Record<SettingGate, number> = {
  none: 0,
  sheet: 1,
  owner: 2,
};

/** Return the stricter of two setting gates (`owner > sheet > none`). */
export function strictestGate(a: SettingGate, b: SettingGate): SettingGate {
  return GATE_STRENGTH[a] >= GATE_STRENGTH[b] ? a : b;
}

const PANE_DISPLAY_NAMES: Record<SettingPane, string> = {
  overview: "Overview",
  permissions: "Permissions",
  capabilities: "Capabilities",
  "desktop-apps": "Desktop Apps",
  approvals: "Approvals",
  sites: "Sites",
  browser: "Browser",
  attach: "Attach",
  phones: "Phones",
  credentials: "Credentials",
  storage: "Storage",
  diagnostics: "Diagnostics",
  tools: "Tools",
  "mcp-clients": "MCP Clients",
  settings: "Settings",
  advanced: "Advanced",
};

/** Human-facing pane title used in batched owner authentication reasons. */
export function settingPaneDisplayName(pane: SettingPane): string {
  return PANE_DISPLAY_NAMES[pane];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

function upgradeGate(base: SettingGate, hitsOwnerValue: boolean): SettingGate {
  return hitsOwnerValue ? "owner" : base;
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(isStr) : [];
}

function asOriginMap(v: unknown): Record<string, string[]> {
  const out = Object.create(null) as Record<string, string[]>;
  if (!isObj(v)) return out;
  for (const [k, list] of Object.entries(v)) out[k] = asStringArray(list);
  return out;
}

/** Classify whether changing `spec` from effective value `before` to `after`
 *  widens posture and which gate (`none`, `sheet`, `owner`) applies (RFC 0023
 *  sections 2.2 and 2.6).
 *
 *  - `widensExceptions` names items whose widening direction is the reverse of
 *    `widens` (e.g. `confirmRequired` widens on `remove`, except
 *    `native_device_app` and `native_desktop_app`, which widen on add).
 *  - `emptyWidens` marks list entries where an empty list removes the
 *    restriction (e.g. `sites.allowedOrigins`), so non-empty -> `[]` widens
 *    and `[]` -> non-empty narrows.
 *  - `bundleIdList` entries compare case-insensitively, matching macOS and the
 *    daemon's desktop identity rules. */
export function evaluateSettingChange(
  spec: SettingSpec,
  before: unknown,
  after: unknown,
): SettingChangeEvaluation {
  const { widens } = spec;
  if (widens === "none" && !spec.emptyWidens && spec.widensExceptions.length === 0) {
    return { widens: false, gate: "none", ownerItems: [] };
  }

  if (widens === "add" || widens === "remove") {
    if (spec.type === "map") {
      const prev = asOriginMap(before);
      const next = asOriginMap(after);
      let widened = false;
      if (widens === "add") {
        for (const [acct, origins] of Object.entries(next)) {
          const prevSet = new Set(prev[acct] ?? []);
          if (origins.some((o) => !prevSet.has(o))) {
            widened = true;
            break;
          }
        }
      } else {
        for (const [acct, origins] of Object.entries(prev)) {
          const nextSet = new Set(next[acct] ?? []);
          if (origins.some((o) => !nextSet.has(o))) {
            widened = true;
            break;
          }
        }
      }
      return { widens: widened, gate: widened ? spec.gate : "none", ownerItems: [] };
    }

    const prevList = asStringArray(before);
    const nextList = asStringArray(after);
    if (spec.emptyWidens) {
      if (prevList.length === 0) return { widens: false, gate: "none", ownerItems: [] };
      if (nextList.length === 0) return { widens: true, gate: spec.gate, ownerItems: [] };
    }
    const keyOf = (s: string): string => (spec.type === "bundleIdList" ? s.toLowerCase() : s);
    const prevSet = new Set(prevList.map(keyOf));
    const nextSet = new Set(nextList.map(keyOf));
    const exceptions = new Set(spec.widensExceptions.map(keyOf));
    const wideningItems: string[] = [];
    const seenWidening = new Set<string>();
    for (const item of nextList) {
      const k = keyOf(item);
      if (prevSet.has(k) || seenWidening.has(k)) continue;
      if ((widens === "add" && !exceptions.has(k)) || (widens === "remove" && exceptions.has(k))) {
        seenWidening.add(k);
        wideningItems.push(item);
      }
    }
    for (const item of prevList) {
      const k = keyOf(item);
      if (nextSet.has(k) || seenWidening.has(k)) continue;
      if ((widens === "remove" && !exceptions.has(k)) || (widens === "add" && exceptions.has(k))) {
        seenWidening.add(k);
        wideningItems.push(item);
      }
    }
    if (wideningItems.length === 0) return { widens: false, gate: "none", ownerItems: [] };
    const ownerStrings = new Set(spec.ownerValues.filter(isStr).map(keyOf));
    const ownerItems = wideningItems.filter((item) => ownerStrings.has(keyOf(item)));
    return {
      widens: true,
      gate: upgradeGate(spec.gate, ownerItems.length > 0),
      ownerItems,
    };
  }

  if (widens === "up" || widens === "down") {
    if (typeof before !== "number" || typeof after !== "number") {
      return { widens: false, gate: "none", ownerItems: [] };
    }
    const widened = widens === "up" ? after > before : after < before;
    if (!widened) return { widens: false, gate: "none", ownerItems: [] };
    const hitsOwner = spec.ownerValues.includes(after);
    return { widens: true, gate: upgradeGate(spec.gate, hitsOwner), ownerItems: [] };
  }

  if (widens === "true" || widens === "false") {
    const target = widens === "true";
    const widened =
      typeof before === "boolean" &&
      typeof after === "boolean" &&
      before !== after &&
      after === target;
    return { widens: widened, gate: widened ? spec.gate : "none", ownerItems: [] };
  }

  if (widens === "set") {
    const widened = after !== null && after !== undefined && after !== before;
    if (!widened) return { widens: false, gate: "none", ownerItems: [] };
    const hitsOwner =
      (isStr(after) || typeof after === "number") && spec.ownerValues.includes(after);
    return { widens: true, gate: upgradeGate(spec.gate, hitsOwner), ownerItems: [] };
  }

  if (widens !== null && typeof widens === "object") {
    if (!isStr(before) || !isStr(after)) return { widens: false, gate: "none", ownerItems: [] };
    const fromIdx = widens.order.indexOf(before);
    const toIdx = widens.order.indexOf(after);
    if (fromIdx === -1 || toIdx === -1 || toIdx <= fromIdx) {
      return { widens: false, gate: "none", ownerItems: [] };
    }
    const hitsOwner = spec.ownerValues.includes(after);
    return { widens: true, gate: upgradeGate(spec.gate, hitsOwner), ownerItems: [] };
  }

  return { widens: false, gate: "none", ownerItems: [] };
}

/** True when changing `spec` from `before` to `after` widens posture. */
export function doesSettingChangeWiden(
  spec: SettingSpec,
  before: unknown,
  after: unknown,
): boolean {
  return evaluateSettingChange(spec, before, after).widens;
}

/** Gate required when changing `spec` from `before` to `after`. */
export function gateForSettingChange(
  spec: SettingSpec,
  before: unknown,
  after: unknown,
): SettingGate {
  return evaluateSettingChange(spec, before, after).gate;
}
