#!/usr/bin/env node
// Writes the Swift copy of the settings registry. No dependencies, no build.
//
//   node scripts/gen-settings-registry.mjs           write the Swift file
//   node scripts/gen-settings-registry.mjs --check   exit 1 when the checked-in file differs
//
// Source: src/settings/registry.json (RFC 0023 section 2.2). Output:
// macos/launcher/status-settings-registry.generated.swift, a table the launcher
// and Settings UI read and never edit. CI builds no Swift, so
// test/architecture/settings-registry-generated.test.ts regenerates the text in
// memory and fails when the checked-in file differs. The registry's own schema
// rules live in src/settings/settings-registry.ts; this script only refuses a
// value it could not write safely as a plain Swift literal.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTRY_PATH = "src/settings/registry.json";
export const SWIFT_PATH = "macos/launcher/status-settings-registry.generated.swift";
export const CSHARP_PATH = "windows/Browxai.Core/SettingsRegistry.generated.cs";
export const HIGH_REACH_MACOS_PATH = "test/fixtures/app-settings/high-reach-macos.json";
export const HIGH_REACH_WINDOWS_PATH = "test/fixtures/app-settings/high-reach-windows.json";
export const CSHARP_HIGH_REACH_PATH = "windows/Browxai.Core/HighReachTables.generated.cs";

const PLAIN_ID = /^[A-Za-z0-9._-]+$/;
const PLAIN_TEXT = /^[A-Za-z0-9 .,/()_:+-]+$/;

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

/** `secret-adjacent` to `SecretAdjacent`, `desktop-apps` to `DesktopApps`. */
function pascalName(id) {
  idLit(id);
  const camel = id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
  return camel[0].toUpperCase() + camel.slice(1);
}

function csIdLit(value) {
  if (typeof value !== "string" || !PLAIN_ID.test(value)) {
    throw new Error(
      `gen-settings-registry: cannot write ${JSON.stringify(value)} as a plain C# identifier literal`,
    );
  }
  return `"${value}"`;
}

function csTextLit(value) {
  if (typeof value !== "string" || !PLAIN_TEXT.test(value)) {
    throw new Error(
      `gen-settings-registry: cannot write ${JSON.stringify(value)} as a plain C# text literal`,
    );
  }
  return `"${value}"`;
}

const csOptIdLit = (v) => (v === null ? "null" : csIdLit(v));
const csIdArray = (values) => (values.length === 0 ? "[]" : `[${values.map(csIdLit).join(", ")}]`);
const csTextArray = (values) =>
  values.length === 0 ? "[]" : `[${values.map(csTextLit).join(", ")}]`;
const csEnumArray = (type, values) =>
  values.length === 0 ? "[]" : `[${values.map((v) => `${type}.${pascalName(v)}`).join(", ")}]`;
const csOptEnum = (type, v) => (v === null ? "null" : `${type}.${pascalName(v)}`);

function csDefaultLiteral(value) {
  if (value === null) return "SettingDefault.None";
  if (typeof value === "boolean") return `SettingDefault.FromBool(${value ? "true" : "false"})`;
  if (typeof value === "number" && Number.isInteger(value))
    return `SettingDefault.FromInt(${value})`;
  if (typeof value === "string") return `SettingDefault.FromString(${csTextLit(value)})`;
  if (Array.isArray(value)) return `SettingDefault.FromStringList(${csIdArray(value)})`;
  if (typeof value === "object" && Object.keys(value).length === 0)
    return "SettingDefault.EmptyMap";
  throw new Error(
    `gen-settings-registry: cannot write default ${JSON.stringify(value)} as a C# literal`,
  );
}

function csWidensLiteral(w) {
  if (typeof w === "string") {
    if (w === "true") return "SettingWidens.BoolTrue";
    if (w === "false") return "SettingWidens.BoolFalse";
    return `SettingWidens.${pascalName(w)}`;
  }
  if (w && typeof w === "object" && Array.isArray(w.order)) {
    return `SettingWidens.FromOrder(${csIdArray(w.order)})`;
  }
  throw new Error(
    `gen-settings-registry: cannot write widens ${JSON.stringify(w)} as a C# literal`,
  );
}

function csValueTokenLiteral(v) {
  if (typeof v === "string") return `SettingValueToken.FromString(${csIdLit(v)})`;
  if (typeof v === "number" && Number.isInteger(v)) return `SettingValueToken.FromInt(${v})`;
  throw new Error(`gen-settings-registry: cannot write token ${JSON.stringify(v)} as a C# literal`);
}

function csHardLineLiteral(hl) {
  if (hl === null) return "null";
  if (typeof hl !== "object") {
    throw new Error(`gen-settings-registry: invalid hardLine ${JSON.stringify(hl)}`);
  }
  csIdLit(hl.rule);
  const rule = `SettingHardLineRule.${hl.rule.toUpperCase()}`;
  return `new SettingHardLine(${rule}, ${csTextLit(hl.reason)}, ${hl.showReadOnly ? "true" : "false"})`;
}

function csEntryLiteral(e) {
  if (typeof e.emptyWidens !== "boolean") {
    throw new Error(`gen-settings-registry: invalid emptyWidens ${JSON.stringify(e.emptyWidens)}`);
  }
  const ownerValues =
    e.ownerValues.length === 0 ? "[]" : `[${e.ownerValues.map(csValueTokenLiteral).join(", ")}]`;
  return [
    "        new SettingSpec(",
    `            Id: ${csIdLit(e.id)}, Env: ${csOptIdLit(e.env)}, ConfigKey: ${csOptIdLit(e.configKey)}, FileKey: ${csOptEnum("SettingTopLevelFileKey", e.fileKey)},`,
    `            Kind: ${csEnumArray("SettingKind", e.kind)}, Type: SettingType.${pascalName(e.type)}, Validator: ${csOptIdLit(e.validator)},`,
    `            DefaultValue: ${csDefaultLiteral(e.default)}, Widens: ${csWidensLiteral(e.widens)}, WidensExceptions: ${csIdArray(e.widensExceptions)}, EmptyWidens: ${e.emptyWidens ? "true" : "false"},`,
    `            Gate: SettingGate.${pascalName(e.gate)}, OwnerValues: ${ownerValues},`,
    `            OnInvalid: ${csOptEnum("SettingOnInvalid", e.onInvalid)}, Restart: ${csOptEnum("SettingRestart", e.restart)},`,
    `            Pane: ${csOptEnum("SettingPane", e.pane)}, Control: ${csOptIdLit(e.control)},`,
    `            Title: ${csTextLit(e.title)}, Keywords: ${csTextArray(e.keywords)},`,
    `            Exportable: ${e.export ? "true" : "false"}, Status: SettingStatus.${pascalName(e.status)}, HardLine: ${csHardLineLiteral(e.hardLine)}),`,
  ].join("\n");
}

const CSHARP_REGISTRY_HEADER = `// Generated by scripts/gen-settings-registry.mjs from ${REGISTRY_PATH}. Do not edit.
// Change the JSON and run \`node scripts/gen-settings-registry.mjs\`. CI regenerates this
// text and fails when it differs from the checked-in file.

#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;

namespace Browxai.Core;

public enum SettingKind { Widening, Narrowing, Operational, Path, SecretAdjacent, Secret }
public enum SettingType { Bool, Int, String, Enum, List, Path, BundleIdList, OriginList, SchemeList, NameList, Url, Map }
public enum SettingGate { None, Sheet, Owner }
public enum SettingOnInvalid { FailClosed, Ignore, Strictest }
public enum SettingRestart { Daemon, Session, Helper }
public enum SettingStatus { Settable, HardLine, NotApp, NotASetting }
public enum SettingHardLineRule { H1, H2, H3, H4, H5, H6, H7 }
public enum SettingTopLevelFileKey { Capabilities, DesktopApps, DesktopAlwaysAllow, DesktopPermaban, DesktopApp, AxTreeApps }
public enum SettingPane { Overview, Permissions, Capabilities, DesktopApps, Approvals, Sites, Browser, Attach, Phones, Credentials, Storage, Diagnostics, Tools, McpClients, Settings, Advanced }
public sealed record SettingHardLine(SettingHardLineRule Rule, string Reason, bool ShowReadOnly);
public enum SettingWidensKind { Add, Remove, Up, Down, BoolTrue, BoolFalse, Set, Order, None }

public sealed record SettingWidens(SettingWidensKind Kind, IReadOnlyList<string> OrderValues)
{
    public static readonly SettingWidens Add = new(SettingWidensKind.Add, []);
    public static readonly SettingWidens Remove = new(SettingWidensKind.Remove, []);
    public static readonly SettingWidens Up = new(SettingWidensKind.Up, []);
    public static readonly SettingWidens Down = new(SettingWidensKind.Down, []);
    public static readonly SettingWidens BoolTrue = new(SettingWidensKind.BoolTrue, []);
    public static readonly SettingWidens BoolFalse = new(SettingWidensKind.BoolFalse, []);
    public static readonly SettingWidens Set = new(SettingWidensKind.Set, []);
    public static readonly SettingWidens None = new(SettingWidensKind.None, []);
    public static SettingWidens FromOrder(IReadOnlyList<string> order) => new(SettingWidensKind.Order, order);
}

public sealed record SettingValueToken(string? StringValue, int? IntValue)
{
    public static SettingValueToken FromString(string value) => new(value, null);
    public static SettingValueToken FromInt(int value) => new(null, value);
}

public enum SettingDefaultKind { None, Bool, Int, String, StringList, EmptyMap }

public sealed record SettingDefault(
    SettingDefaultKind Kind,
    bool? BoolValue = null,
    int? IntValue = null,
    string? StringValue = null,
    IReadOnlyList<string>? StringListValue = null)
{
    public static readonly SettingDefault None = new(SettingDefaultKind.None);
    public static readonly SettingDefault EmptyMap = new(SettingDefaultKind.EmptyMap);
    public static SettingDefault FromBool(bool value) => new(SettingDefaultKind.Bool, BoolValue: value);
    public static SettingDefault FromInt(int value) => new(SettingDefaultKind.Int, IntValue: value);
    public static SettingDefault FromString(string value) => new(SettingDefaultKind.String, StringValue: value);
    public static SettingDefault FromStringList(IReadOnlyList<string> values) => new(SettingDefaultKind.StringList, StringListValue: values);
}

public sealed record SettingSpec(
    string Id,
    string? Env,
    string? ConfigKey,
    SettingTopLevelFileKey? FileKey,
    IReadOnlyList<SettingKind> Kind,
    SettingType Type,
    string? Validator,
    SettingDefault DefaultValue,
    SettingWidens Widens,
    IReadOnlyList<string> WidensExceptions,
    bool EmptyWidens,
    SettingGate Gate,
    IReadOnlyList<SettingValueToken> OwnerValues,
    SettingOnInvalid? OnInvalid,
    SettingRestart? Restart,
    SettingPane? Pane,
    string? Control,
    string Title,
    IReadOnlyList<string> Keywords,
    bool Exportable,
    SettingStatus Status,
    SettingHardLine? HardLine);
`;

/** The whole C# file for one settings registry object. */
export function generateSettingsRegistryCSharp(registry) {
  const entries = registry.entries.map(csEntryLiteral).join("\n");
  const operationalOrNarrowingEnvs = registry.entries
    .filter(
      (e) =>
        e.env !== null &&
        e.fileKey === null &&
        (e.status === "settable" || e.hardLine?.rule === "H5") &&
        !e.kind.includes("widening") &&
        !e.kind.includes("secret") &&
        !e.kind.includes("secret-adjacent"),
    )
    .map((e) => e.env);
  const opArray =
    operationalOrNarrowingEnvs.length === 0
      ? "[]"
      : `[\n${operationalOrNarrowingEnvs.map((v) => `        ${csIdLit(v)},`).join("\n")}\n    ]`;
  return `${CSHARP_REGISTRY_HEADER}
public static class SettingsRegistry
{
    public const int Version = ${Number(registry.version)};

    public static readonly IReadOnlyList<SettingSpec> Specs =
    [
${entries}
    ];

    public static readonly IReadOnlyList<SettingSpec> WideningEnvSpecs =
        Specs.Where(s => s.Env is not null && s.Kind.Contains(SettingKind.Widening)).ToList();

    public static readonly IReadOnlyList<string> OperationalOrNarrowingEnvKeys = ${opArray};

    private static readonly Dictionary<string, SettingSpec> ById =
        Specs.ToDictionary(s => s.Id, StringComparer.Ordinal);

    private static readonly Dictionary<string, SettingSpec> ByEnv =
        Specs.Where(s => s.Env is not null).ToDictionary(s => s.Env!, StringComparer.Ordinal);

    public static SettingSpec? BySettingId(string id) => ById.GetValueOrDefault(id);

    public static SettingSpec? ByEnvVar(string env) => ByEnv.GetValueOrDefault(env);
}
`;
}

function csHighReachRows(table) {
  return Object.entries(table)
    .map(([category, items]) => `        new(${csIdLit(category)}, ${csTextArray(items)}),`)
    .join("\n");
}

/** Generate C# high-reach app tables directly from the shared JSON golden fixtures. */
export function generateHighReachTablesCSharp(macosTable, windowsTable) {
  return `// Generated by scripts/gen-settings-registry.mjs from ${HIGH_REACH_MACOS_PATH} and ${HIGH_REACH_WINDOWS_PATH}. Do not edit.
// Change the JSON fixtures and run \`node scripts/gen-settings-registry.mjs\`. CI regenerates this
// text and fails when it differs from the checked-in file.

#nullable enable

using System.Collections.Generic;

namespace Browxai.Core;

public sealed record HighReachCategoryRow(string Category, IReadOnlyList<string> Entries);

public static class HighReachTables
{
    public static readonly IReadOnlyList<HighReachCategoryRow> Macos =
    [
${csHighReachRows(macosTable)}
    ];

    public static readonly IReadOnlyList<HighReachCategoryRow> Windows =
    [
${csHighReachRows(windowsTable)}
    ];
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
