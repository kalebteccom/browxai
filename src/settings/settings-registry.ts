// The settings registry (RFC 0023 section 2.2): one JSON file,
// src/settings/registry.json, describes every BROWX_* name and every config.json
// key. scripts/gen-settings-registry.mjs writes the Swift copy from the same file.
//
// This module loads and validates it. The validator is strict: a field outside the
// schema, a duplicate id/env/configKey, an exportable secret-adjacent setting, or a
// default that fails its own validator causes `parseSettingsRegistry` to refuse the
// whole file. The daemon does not read the registry at run time; its own readers
// stay where they are and tests hold the registry to them.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SETTING_VALIDATORS,
  validateSettingValue,
  type SettingValidatorName,
} from "./settings-validators.js";

export const SETTING_KINDS = [
  "widening",
  "narrowing",
  "operational",
  "path",
  "secret-adjacent",
  "secret",
] as const;

export const SETTING_TYPES = [
  "bool",
  "int",
  "string",
  "enum",
  "list",
  "path",
  "bundleIdList",
  "originList",
  "schemeList",
  "nameList",
  "url",
  "map",
] as const;

export const SETTING_GATES = ["none", "sheet", "owner"] as const;
export const SETTING_ON_INVALID = ["fail-closed", "ignore", "strictest"] as const;
export const SETTING_RESTARTS = ["daemon", "session", "helper"] as const;
export const SETTING_STATUSES = ["settable", "hard-line", "not-app", "not-a-setting"] as const;
export const HARD_LINE_RULES = ["H1", "H2", "H3", "H4", "H5", "H6", "H7"] as const;
export const TOP_LEVEL_FILE_KEYS = [
  "capabilities",
  "desktopApps",
  "desktopAlwaysAllow",
  "desktopPermaban",
  "desktopApp",
  "axTreeApps",
] as const;

export const SETTING_PANES = [
  "overview",
  "permissions",
  "capabilities",
  "desktop-apps",
  "approvals",
  "sites",
  "browser",
  "attach",
  "phones",
  "credentials",
  "storage",
  "diagnostics",
  "tools",
  "mcp-clients",
  "settings",
  "advanced",
] as const;

export const WIDENS_SCALARS = [
  "add",
  "remove",
  "up",
  "down",
  "true",
  "false",
  "set",
  "none",
] as const;

export type SettingKind = (typeof SETTING_KINDS)[number];
export type SettingType = (typeof SETTING_TYPES)[number];
export type SettingGate = (typeof SETTING_GATES)[number];
export type SettingOnInvalid = (typeof SETTING_ON_INVALID)[number];
export type SettingRestart = (typeof SETTING_RESTARTS)[number];
export type SettingStatus = (typeof SETTING_STATUSES)[number];
export type HardLineRule = (typeof HARD_LINE_RULES)[number];
export type TopLevelFileKey = (typeof TOP_LEVEL_FILE_KEYS)[number];
export type SettingPane = (typeof SETTING_PANES)[number];
export type SettingWidens = (typeof WIDENS_SCALARS)[number] | { order: string[] };
export type SettingDefault = null | boolean | number | string | string[] | Record<string, never>;
export type SettingValueToken = string | number;

export interface SettingHardLine {
  rule: HardLineRule;
  reason: string;
  showReadOnly: boolean;
}

export interface SettingSpec {
  id: string;
  env: string | null;
  configKey: string | null;
  fileKey: TopLevelFileKey | null;
  kind: SettingKind[];
  type: SettingType;
  validator: SettingValidatorName | null;
  default: SettingDefault;
  widens: SettingWidens;
  /** Item values whose widening direction is the reverse of `widens` (not items
   *  that never widen). For example, `confirmRequired` widens on `remove`, so
   *  its exceptions (`native_device_app`, `native_desktop_app`) widen on add. */
  widensExceptions: string[];
  /** When true, transitioning a non-empty list to empty widens because an empty
   *  list removes the restriction (for example, `sites.allowedOrigins`). */
  emptyWidens: boolean;
  gate: SettingGate;
  ownerValues: SettingValueToken[];
  onInvalid: SettingOnInvalid | null;
  restart: SettingRestart | null;
  pane: SettingPane | null;
  control: string | null;
  title: string;
  keywords: string[];
  export: boolean;
  status: SettingStatus;
  hardLine: SettingHardLine | null;
}

export interface SettingsRegistry {
  version: 1;
  entries: SettingSpec[];
}

const TOP_KEYS = ["version", "entries"] as const;
const ENTRY_KEYS = [
  "id",
  "env",
  "configKey",
  "fileKey",
  "kind",
  "type",
  "validator",
  "default",
  "widens",
  "widensExceptions",
  "emptyWidens",
  "gate",
  "ownerValues",
  "onInvalid",
  "restart",
  "pane",
  "control",
  "title",
  "keywords",
  "export",
  "status",
  "hardLine",
] as const;

const ENTRY_ID = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/;
const ENV_NAME = /^BROWX_[A-Z0-9_]+$/;
const CONFIG_KEY = /^[a-z][a-zA-Z0-9]*$/;
const CONTROL_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const PLAIN_ID = /^[A-Za-z0-9._-]+$/;
const PLAIN_TEXT = /^[A-Za-z0-9 .,/()_:+-]+$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

function keysExactly(o: Obj, keys: readonly string[], where: string, out: string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) out.push(`${where}: unknown field "${k}"`);
  for (const k of keys) if (!(k in o)) out.push(`${where}: missing field "${k}"`);
}

function orderedSubset(v: unknown, allowed: readonly string[], where: string, out: string[]): void {
  if (!Array.isArray(v) || v.length === 0 || !v.every(isStr)) {
    out.push(`${where}: must be a non-empty list of strings`);
    return;
  }
  const canonical = allowed.filter((a) => v.includes(a));
  if (canonical.length !== v.length || canonical.some((a, i) => a !== v[i])) {
    out.push(`${where}: must hold distinct values from ${allowed.join(", ")} in that order`);
  }
}

function checkWidens(v: unknown, where: string, out: string[]): void {
  if (isStr(v)) {
    if (!(WIDENS_SCALARS as readonly string[]).includes(v)) {
      out.push(`${where}: unknown widens direction "${v}"`);
    }
    return;
  }
  if (!isObj(v) || Object.keys(v).length !== 1 || !("order" in v)) {
    out.push(`${where}: must be a widens keyword or { order: [...] }`);
    return;
  }
  const order = v.order;
  if (
    !Array.isArray(order) ||
    order.length < 2 ||
    !order.every((item) => isStr(item) && PLAIN_ID.test(item)) ||
    new Set(order).size !== order.length
  ) {
    out.push(`${where}.order: must be at least two distinct plain strings`);
  }
}

function checkDefaultShape(v: unknown, where: string, out: string[]): void {
  if (v === null || isBool(v)) return;
  if (typeof v === "number") {
    if (!Number.isInteger(v) || !Number.isSafeInteger(v)) out.push(`${where}: must be an integer`);
    return;
  }
  if (isStr(v)) {
    if (!PLAIN_TEXT.test(v)) out.push(`${where}: string default must use plain text characters`);
    return;
  }
  if (Array.isArray(v)) {
    if (!v.every((item) => isStr(item) && PLAIN_ID.test(item))) {
      out.push(`${where}: list default must hold plain id strings`);
    }
    return;
  }
  if (isObj(v) && Object.keys(v).length === 0) return;
  out.push(`${where}: unsupported default value`);
}

function checkHardLine(
  v: unknown,
  status: unknown,
  where: string,
  out: string[],
): SettingHardLine | null {
  if (status !== "hard-line") {
    if (v !== null) out.push(`${where}.hardLine: must be null unless status is "hard-line"`);
    return null;
  }
  if (!isObj(v)) {
    out.push(`${where}.hardLine: required object when status is "hard-line"`);
    return null;
  }
  keysExactly(v, ["rule", "reason", "showReadOnly"], `${where}.hardLine`, out);
  if (!isStr(v.rule) || !(HARD_LINE_RULES as readonly string[]).includes(v.rule)) {
    out.push(`${where}.hardLine.rule: unknown rule`);
  }
  if (!isStr(v.reason) || !PLAIN_TEXT.test(v.reason)) {
    out.push(`${where}.hardLine.reason: must be plain ASCII text`);
  }
  if (!isBool(v.showReadOnly)) out.push(`${where}.hardLine.showReadOnly: must be boolean`);
  return v as unknown as SettingHardLine;
}

function checkPostureRules(
  e: Obj,
  hardLine: SettingHardLine | null,
  where: string,
  out: string[],
): void {
  const kinds = Array.isArray(e.kind) ? (e.kind as string[]) : [];
  if (kinds.includes("secret") && e.status !== "hard-line") {
    out.push(`${where}.status: secret entries must have status "hard-line"`);
  }
  const secretLike = kinds.includes("secret") || kinds.includes("secret-adjacent");
  if (secretLike && e.export !== false) {
    out.push(`${where}.export: secret and secret-adjacent entries must set export to false`);
  }
  if (e.status !== "settable" && e.export !== false) {
    out.push(`${where}.export: non-settable entries must set export to false`);
  }
  if (e.status === "settable") {
    if (e.validator === null) out.push(`${where}.validator: required for settable entries`);
    if (e.onInvalid === null) out.push(`${where}.onInvalid: required for settable entries`);
    if (e.restart === null) out.push(`${where}.restart: required for settable entries`);
    if (e.pane === null) out.push(`${where}.pane: required for settable entries`);
    if (e.control === null) out.push(`${where}.control: required for settable entries`);
    const canWiden =
      e.widens !== "none" ||
      e.emptyWidens === true ||
      (Array.isArray(e.widensExceptions) && e.widensExceptions.length > 0);
    const hasOwnerValues = Array.isArray(e.ownerValues) && e.ownerValues.length > 0;
    if (canWiden && e.gate === "none" && !hasOwnerValues) {
      out.push(
        `${where}.gate: settable entry that can widen must set a non-none gate or non-empty ownerValues`,
      );
    }
    if (kinds.includes("widening") && e.onInvalid !== "fail-closed") {
      out.push(`${where}.onInvalid: widening entries must be fail-closed`);
    }
    if (kinds.includes("narrowing") && e.onInvalid !== "strictest") {
      out.push(`${where}.onInvalid: narrowing entries must be strictest`);
    }
    if (
      e.default !== null &&
      isStr(e.validator) &&
      (SETTING_VALIDATORS as readonly string[]).includes(e.validator)
    ) {
      const check = validateSettingValue(e.validator as SettingValidatorName, e.default);
      if (!check.ok) out.push(`${where}.default: fails validator "${e.validator}" (${check.code})`);
    }
    return;
  }
  if (e.gate !== "none") out.push(`${where}.gate: non-settable entries must use gate "none"`);
  if (e.fileKey !== null)
    out.push(`${where}.fileKey: non-settable entries must set fileKey to null`);
  if (
    e.status === "hard-line" &&
    hardLine?.showReadOnly &&
    (e.pane === null || e.control === null)
  ) {
    out.push(`${where}: read-only hard-line entries must name pane and control`);
  }
}

function checkEntry(raw: unknown, i: number, out: string[]): void {
  const where = `entries[${i}]`;
  if (!isObj(raw)) {
    out.push(`${where}: must be an object`);
    return;
  }
  keysExactly(raw, ENTRY_KEYS, where, out);
  if (!isStr(raw.id) || !ENTRY_ID.test(raw.id)) {
    out.push(`${where}.id: must match area.name`);
  }
  if (raw.env !== null && (!isStr(raw.env) || !ENV_NAME.test(raw.env))) {
    out.push(`${where}.env: must be null or a BROWX_* variable name`);
  }
  if (raw.configKey !== null && (!isStr(raw.configKey) || !CONFIG_KEY.test(raw.configKey))) {
    out.push(`${where}.configKey: must be null or a camelCase config key`);
  }
  if (raw.env === null && raw.configKey === null) {
    out.push(`${where}: must name an env variable or a configKey`);
  }
  if (
    raw.fileKey !== null &&
    (!isStr(raw.fileKey) || !(TOP_LEVEL_FILE_KEYS as readonly string[]).includes(raw.fileKey))
  ) {
    out.push(`${where}.fileKey: unknown top-level file key`);
  }
  orderedSubset(raw.kind, SETTING_KINDS, `${where}.kind`, out);
  if (!isStr(raw.type) || !(SETTING_TYPES as readonly string[]).includes(raw.type)) {
    out.push(`${where}.type: unknown type`);
  }
  if (
    raw.validator !== null &&
    (!isStr(raw.validator) || !(SETTING_VALIDATORS as readonly string[]).includes(raw.validator))
  ) {
    out.push(`${where}.validator: unknown validator ${JSON.stringify(raw.validator)}`);
  }
  checkDefaultShape(raw.default, `${where}.default`, out);
  checkWidens(raw.widens, `${where}.widens`, out);
  if (
    !Array.isArray(raw.widensExceptions) ||
    !raw.widensExceptions.every((x) => isStr(x) && PLAIN_ID.test(x))
  ) {
    out.push(`${where}.widensExceptions: must be a list of plain ids`);
  }
  if (!isBool(raw.emptyWidens)) out.push(`${where}.emptyWidens: must be boolean`);
  if (!isStr(raw.gate) || !(SETTING_GATES as readonly string[]).includes(raw.gate)) {
    out.push(`${where}.gate: unknown gate`);
  }
  if (
    !Array.isArray(raw.ownerValues) ||
    !raw.ownerValues.every(
      (x) => (isStr(x) && PLAIN_ID.test(x)) || (typeof x === "number" && Number.isInteger(x)),
    )
  ) {
    out.push(`${where}.ownerValues: must be a list of plain strings or integers`);
  }
  if (
    raw.onInvalid !== null &&
    (!isStr(raw.onInvalid) || !(SETTING_ON_INVALID as readonly string[]).includes(raw.onInvalid))
  ) {
    out.push(`${where}.onInvalid: unknown onInvalid policy`);
  }
  if (
    raw.restart !== null &&
    (!isStr(raw.restart) || !(SETTING_RESTARTS as readonly string[]).includes(raw.restart))
  ) {
    out.push(`${where}.restart: unknown restart scope`);
  }
  if (
    raw.pane !== null &&
    (!isStr(raw.pane) || !(SETTING_PANES as readonly string[]).includes(raw.pane))
  ) {
    out.push(`${where}.pane: unknown pane`);
  }
  if (raw.control !== null && (!isStr(raw.control) || !CONTROL_ID.test(raw.control))) {
    out.push(`${where}.control: must be null or kebab-case control id`);
  }
  if (!isStr(raw.title) || !PLAIN_TEXT.test(raw.title)) {
    out.push(`${where}.title: must be plain ASCII text`);
  }
  if (
    !Array.isArray(raw.keywords) ||
    !raw.keywords.every((k) => isStr(k) && PLAIN_TEXT.test(k)) ||
    new Set(raw.keywords).size !== raw.keywords.length
  ) {
    out.push(`${where}.keywords: must be distinct plain ASCII strings`);
  }
  if (!isBool(raw.export)) out.push(`${where}.export: must be boolean`);
  if (!isStr(raw.status) || !(SETTING_STATUSES as readonly string[]).includes(raw.status)) {
    out.push(`${where}.status: unknown status`);
  }
  const hardLine = checkHardLine(raw.hardLine, raw.status, where, out);
  checkPostureRules(raw, hardLine, where, out);
}

function checkUnique(
  entries: Obj[],
  field: "id" | "env" | "configKey" | "fileKey",
  out: string[],
): void {
  const seen = new Set<string>();
  for (const e of entries) {
    const v = e[field];
    if (!isStr(v)) continue;
    if (seen.has(v)) out.push(`entries: duplicate ${field} "${v}"`);
    seen.add(v);
  }
}

/** Every problem with `raw` as a settings registry. Empty means valid. */
export function validateSettingsRegistry(raw: unknown): string[] {
  const out: string[] = [];
  if (!isObj(raw)) return ["registry: must be an object"];
  keysExactly(raw, TOP_KEYS, "registry", out);
  if (raw.version !== 1) out.push("registry.version: must be 1");
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) {
    out.push("entries: must be a non-empty list");
    return out;
  }
  raw.entries.forEach((e, i) => checkEntry(e, i, out));
  const objects = raw.entries.filter(isObj);
  checkUnique(objects, "id", out);
  checkUnique(objects, "env", out);
  checkUnique(objects, "configKey", out);
  checkUnique(objects, "fileKey", out);
  return out;
}

export class SettingsRegistryError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid settings registry:\n${problems.join("\n")}`);
    this.name = "SettingsRegistryError";
  }
}

/** Parse and validate the registry's JSON text. Throws `SettingsRegistryError`
 *  with every problem found, so one run shows all of them. */
export function parseSettingsRegistry(text: string): SettingsRegistry {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new SettingsRegistryError([`registry: not JSON (${(e as Error).message})`]);
  }
  const problems = validateSettingsRegistry(raw);
  if (problems.length > 0) throw new SettingsRegistryError(problems);
  return raw as SettingsRegistry;
}

/** Load and validate the checked-in `src/settings/registry.json`. */
export function loadSettingsRegistry(
  path = join(dirname(fileURLToPath(import.meta.url)), "registry.json"),
): SettingsRegistry {
  return parseSettingsRegistry(readFileSync(path, "utf8"));
}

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

function upgradeGate(base: SettingGate, hitsOwnerValue: boolean): SettingGate {
  return hitsOwnerValue ? "owner" : base;
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(isStr) : [];
}

function asOriginMap(v: unknown): Record<string, string[]> {
  if (!isObj(v)) return {};
  const out: Record<string, string[]> = {};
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

  if (typeof widens === "object") {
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
