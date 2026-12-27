// Schema constants and TypeScript types for the settings registry
// (RFC 0023 section 2.2).

import type { SettingValidatorName } from "./settings-validators.js";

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
