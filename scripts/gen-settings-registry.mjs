#!/usr/bin/env node
// Writes the Swift and C# copies of the settings registry. No dependencies, no build.
//
//   node scripts/gen-settings-registry.mjs           write the generated files
//   node scripts/gen-settings-registry.mjs --check   exit 1 when a checked-in file differs
//
// Source: src/settings/registry.json (RFC 0023 section 2.2). Output:
// macos/launcher/status-settings-registry.generated.swift, a table the launcher
// and Settings UI read and never edit. CI builds no Swift, so
// test/architecture/settings-registry-generated.test.ts regenerates the text in
// memory and fails when the checked-in file differs. The registry's own schema
// rules live in src/settings/settings-registry.ts; this script only refuses a
// value it could not write safely as a plain Swift or C# literal.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  HIGH_REACH_MACOS_PATH,
  HIGH_REACH_WINDOWS_PATH,
  PLAIN_ID,
  PLAIN_TEXT,
  REGISTRY_PATH,
  generateHighReachTablesCSharp,
  generateSettingsRegistryCSharp,
} from "./gen-settings-registry-emit.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export {
  HIGH_REACH_MACOS_PATH,
  HIGH_REACH_WINDOWS_PATH,
  REGISTRY_PATH,
  generateHighReachTablesCSharp,
  generateSettingsRegistryCSharp,
};
export const SWIFT_PATH = "macos/launcher/status-settings-registry.generated.swift";
export const CSHARP_PATH = "windows/Browxai.Core/SettingsRegistry.generated.cs";
export const CSHARP_HIGH_REACH_PATH = "windows/Browxai.Core/HighReachTables.generated.cs";

function idLit(value) {
  if (typeof value !== "string" || !PLAIN_ID.test(value)) {
    throw new Error(
      `gen-settings-registry: cannot write ${JSON.stringify(value)} as a plain Swift identifier literal`,
    );
  }
  return `"${value}"`;
}

function textLit(value) {
  if (typeof value !== "string" || !PLAIN_TEXT.test(value)) {
    throw new Error(
      `gen-settings-registry: cannot write ${JSON.stringify(value)} as a plain Swift text literal`,
    );
  }
  return `"${value}"`;
}

const optIdLit = (v) => (v === null ? "nil" : idLit(v));
const idList = (values) => `[${values.map(idLit).join(", ")}]`;
const textList = (values) => `[${values.map(textLit).join(", ")}]`;

/** `secret-adjacent` to `secretAdjacent`, `fail-closed` to `failClosed`. */
function caseName(id) {
  idLit(id);
  return id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

const caseList = (values) => `[${values.map((v) => `.${caseName(v)}`).join(", ")}]`;

function optCase(v) {
  return v === null ? "nil" : `.${caseName(v)}`;
}

function defaultLiteral(value) {
  if (value === null) return ".none";
  if (typeof value === "boolean") return `.bool(${value ? "true" : "false"})`;
  if (typeof value === "number" && Number.isInteger(value)) return `.int(${value})`;
  if (typeof value === "string") return `.string(${textLit(value)})`;
  if (Array.isArray(value)) return `.stringList(${idList(value)})`;
  if (typeof value === "object" && Object.keys(value).length === 0) return ".emptyMap";
  throw new Error(
    `gen-settings-registry: cannot write default ${JSON.stringify(value)} as a Swift literal`,
  );
}

function widensLiteral(w) {
  if (typeof w === "string") {
    if (w === "true") return ".boolTrue";
    if (w === "false") return ".boolFalse";
    return `.${caseName(w)}`;
  }
  if (w && typeof w === "object" && Array.isArray(w.order)) {
    return `.order(${idList(w.order)})`;
  }
  throw new Error(
    `gen-settings-registry: cannot write widens ${JSON.stringify(w)} as a Swift literal`,
  );
}

function valueTokenLiteral(v) {
  if (typeof v === "string") return `.string(${idLit(v)})`;
  if (typeof v === "number" && Number.isInteger(v)) return `.int(${v})`;
  throw new Error(
    `gen-settings-registry: cannot write token ${JSON.stringify(v)} as a Swift literal`,
  );
}

function hardLineLiteral(hl) {
  if (hl === null) return "nil";
  if (typeof hl !== "object") {
    throw new Error(`gen-settings-registry: invalid hardLine ${JSON.stringify(hl)}`);
  }
  const rule = `.${hl.rule.toLowerCase()}`;
  idLit(hl.rule);
  return `SettingHardLine(rule: ${rule}, reason: ${textLit(hl.reason)}, showReadOnly: ${hl.showReadOnly ? "true" : "false"})`;
}

function entryLiteral(e) {
  if (typeof e.emptyWidens !== "boolean") {
    throw new Error(`gen-settings-registry: invalid emptyWidens ${JSON.stringify(e.emptyWidens)}`);
  }
  const ownerValues = `[${e.ownerValues.map(valueTokenLiteral).join(", ")}]`;
  return [
    "    SettingSpec(",
    `        id: ${idLit(e.id)}, env: ${optIdLit(e.env)}, configKey: ${optIdLit(e.configKey)}, fileKey: ${optCase(e.fileKey)},`,
    `        kind: ${caseList(e.kind)}, type: .${caseName(e.type)}, validator: ${optIdLit(e.validator)},`,
    `        defaultValue: ${defaultLiteral(e.default)}, widens: ${widensLiteral(e.widens)}, widensExceptions: ${idList(e.widensExceptions)}, emptyWidens: ${e.emptyWidens ? "true" : "false"},`,
    `        gate: .${caseName(e.gate)}, ownerValues: ${ownerValues},`,
    `        onInvalid: ${optCase(e.onInvalid)}, restart: ${optCase(e.restart)},`,
    `        pane: ${optCase(e.pane)}, control: ${optIdLit(e.control)},`,
    `        title: ${textLit(e.title)}, keywords: ${textList(e.keywords)},`,
    `        exportable: ${e.export ? "true" : "false"}, status: .${caseName(e.status)}, hardLine: ${hardLineLiteral(e.hardLine)}),`,
  ].join("\n");
}

/** The whole Swift file for one settings registry object. */
export function generateSettingsRegistrySwift(registry) {
  const chunkSize = 12;
  const chunks = [];
  for (let i = 0; i < registry.entries.length; i += chunkSize) {
    chunks.push(registry.entries.slice(i, i + chunkSize));
  }
  const chunkFuncs = chunks
    .map(
      (chunk, idx) =>
        `private func settingSpecsPart${idx}() -> [SettingSpec] {\n    [\n${chunk
          .map(entryLiteral)
          .join("\n")}\n    ]\n}`,
    )
    .join("\n\n");
  const chunkCalls = chunks.map((_, idx) => `    settingSpecsPart${idx}(),`).join("\n");
  return `// Generated by scripts/gen-settings-registry.mjs from ${REGISTRY_PATH}. Do not edit.
// Change the JSON and run \`node scripts/gen-settings-registry.mjs\`. CI regenerates this
// text and fails when it differs from the checked-in file.

enum SettingKind: String, CaseIterable, Equatable {
    case widening
    case narrowing
    case operational
    case path
    case secretAdjacent = "secret-adjacent"
    case secret
}

enum SettingType: String, CaseIterable, Equatable {
    case bool, int, string, \`enum\`, list, path
    case bundleIdList, originList, schemeList, nameList, url, map
}

enum SettingGate: String, CaseIterable, Equatable {
    case none, sheet, owner
}

enum SettingOnInvalid: String, CaseIterable, Equatable {
    case failClosed = "fail-closed"
    case ignore
    case strictest
}

enum SettingRestart: String, CaseIterable, Equatable {
    case daemon, session, helper
}

enum SettingStatus: String, CaseIterable, Equatable {
    case settable
    case hardLine = "hard-line"
    case notApp = "not-app"
    case notASetting = "not-a-setting"
}

enum SettingHardLineRule: String, CaseIterable, Equatable {
    case h1 = "H1"
    case h2 = "H2"
    case h3 = "H3"
    case h4 = "H4"
    case h5 = "H5"
    case h6 = "H6"
    case h7 = "H7"
}

enum SettingTopLevelFileKey: String, CaseIterable, Equatable {
    case capabilities, desktopApps, desktopAlwaysAllow, desktopPermaban, desktopApp, axTreeApps
}

enum SettingPane: String, CaseIterable, Equatable {
    case overview
    case permissions
    case capabilities
    case desktopApps = "desktop-apps"
    case approvals
    case sites
    case browser
    case attach
    case phones
    case credentials
    case storage
    case diagnostics
    case tools
    case mcpClients = "mcp-clients"
    case settings
    case advanced
}

struct SettingHardLine: Equatable {
    let rule: SettingHardLineRule
    let reason: String
    let showReadOnly: Bool
}

enum SettingWidens: Equatable {
    case add
    case remove
    case up
    case down
    case boolTrue
    case boolFalse
    case set
    case order([String])
    case none
}

enum SettingValueToken: Equatable {
    case string(String)
    case int(Int)
}

enum SettingDefault: Equatable {
    case none
    case bool(Bool)
    case int(Int)
    case string(String)
    case stringList([String])
    case emptyMap
}

struct SettingSpec: Equatable {
    let id: String
    let env: String?
    let configKey: String?
    let fileKey: SettingTopLevelFileKey?
    let kind: [SettingKind]
    let type: SettingType
    let validator: String?
    let defaultValue: SettingDefault
    let widens: SettingWidens
    /// Items whose widening direction is the reverse of \`widens\` (not items that never widen).
    let widensExceptions: [String]
    /// When true, transitioning a non-empty list to empty widens because empty means unrestricted.
    let emptyWidens: Bool
    let gate: SettingGate
    let ownerValues: [SettingValueToken]
    let onInvalid: SettingOnInvalid?
    let restart: SettingRestart?
    let pane: SettingPane?
    let control: String?
    let title: String
    let keywords: [String]
    let exportable: Bool
    let status: SettingStatus
    let hardLine: SettingHardLine?
}

let settingsRegistryVersion = ${Number(registry.version)}

${chunkFuncs}

let settingSpecs: [SettingSpec] = [
${chunkCalls}
].flatMap { $0 }

func settingSpec(id: String) -> SettingSpec? {
    settingSpecs.first { $0.id == id }
}

func settingSpec(env: String) -> SettingSpec? {
    settingSpecs.first { $0.env == env }
}
`;
}

export function readRegistry(root = ROOT) {
  return JSON.parse(readFileSync(join(root, REGISTRY_PATH), "utf8"));
}

export function readHighReachTables(root = ROOT) {
  return {
    macos: JSON.parse(readFileSync(join(root, HIGH_REACH_MACOS_PATH), "utf8")),
    windows: JSON.parse(readFileSync(join(root, HIGH_REACH_WINDOWS_PATH), "utf8")),
  };
}

function writeOrCheckTarget(relPath, text, checkOnly) {
  const out = join(ROOT, relPath);
  if (checkOnly) {
    if (!existsSync(out) || readFileSync(out, "utf8") !== text) {
      process.stderr.write(`${relPath} is stale. Run node scripts/gen-settings-registry.mjs\n`);
      process.exitCode = 1;
    }
    return;
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text);
  console.log(`wrote ${relPath} (${text.split("\n").length - 1} lines)`);
}

function main(argv) {
  const registry = readRegistry();
  const highReach = readHighReachTables();
  const checkOnly = argv[0] === "--check";
  writeOrCheckTarget(SWIFT_PATH, generateSettingsRegistrySwift(registry), checkOnly);
  writeOrCheckTarget(CSHARP_PATH, generateSettingsRegistryCSharp(registry), checkOnly);
  writeOrCheckTarget(
    CSHARP_HIGH_REACH_PATH,
    generateHighReachTablesCSharp(highReach.macos, highReach.windows),
    checkOnly,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
