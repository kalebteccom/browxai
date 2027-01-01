// The doctor findings registry (RFC 0024 section 5.1): one JSON file,
// src/doctor/findings.json, describes every finding the app and the CLI can show.
// scripts/gen-doctor-findings.mjs writes the Swift copy from the same file.
//
// This module loads and validates it. The validator is strict: a field outside the
// schema, an unknown id or a duplicate code is a problem, and `parseFindingsRegistry`
// refuses the whole file. Codes are stable: never renamed, and a retired code moves
// to `retired` with its replacement.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DETECTORS } from "./findings-from.js";

export const SEVERITIES = ["blocking", "attention", "info"] as const;
export const SURFACES = ["app", "cli"] as const;
export const PLATFORMS = ["macos", "linux", "windows"] as const;
/** The wizard steps of RFC 0024 section 2.2 a finding may map to. */
export const SETUP_STEPS = [
  "welcome",
  "device",
  "app-offer",
  "service",
  "command",
  "browser",
  "clients",
  "consent",
  "permissions",
  "check",
  "done",
] as const;

export type Severity = (typeof SEVERITIES)[number];
export type Surface = (typeof SURFACES)[number];
export type Platform = (typeof PLATFORMS)[number];
export type SetupStep = (typeof SETUP_STEPS)[number];

/** The CLI side of a fix: an action `doctor --fix` runs from a closed set in code,
 *  a `browxai` command shown to the person (arguments only, never run from here),
 *  or a catalog key for an instruction. */
export type CliFix = { action: string } | { command: string[] } | { instruction: string };

export interface FindingSpec {
  code: string;
  area: string;
  severity: Severity;
  detect: string;
  step: SetupStep | null;
  surfaces: Surface[];
  platforms: Platform[];
  fix: { app: string | null; cli: CliFix | null };
  text: { title: string; body: string };
  details: string[];
}

export interface RetiredFinding {
  code: string;
  replacement: string | null;
}

export interface FindingsRegistry {
  version: 1;
  appFixActions: string[];
  cliFixActions: string[];
  findings: FindingSpec[];
  retired: RetiredFinding[];
}

const SEGMENT = "[a-z][a-z0-9]*(?:-[a-z0-9]+)*";
const CODE = new RegExp(`^${SEGMENT}\\.${SEGMENT}$`);
const ACTION_ID = new RegExp(`^${SEGMENT}$`);
const INSTRUCTION_KEY = new RegExp(`^doctor\\.fix\\.${SEGMENT}$`);
const COMMAND_ARG = /^[a-z0-9][a-z0-9._-]*$/;
const DETAIL_NAME = /^[a-z][A-Za-z0-9]*$/;
const TOP_KEYS = ["version", "appFixActions", "cliFixActions", "findings", "retired"];
const FINDING_KEYS = [
  "code",
  "area",
  "severity",
  "detect",
  "step",
  "surfaces",
  "platforms",
  "fix",
  "text",
  "details",
];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";

function keysExactly(o: Obj, keys: readonly string[], where: string, out: string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) out.push(`${where}: unknown field "${k}"`);
  for (const k of keys) if (!Object.hasOwn(o, k)) out.push(`${where}: missing field "${k}"`);
}

/** A non-empty list of distinct members of `allowed`, in `allowed` order. */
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

/** A list of distinct ids, each matching `pattern`. */
function idList(v: unknown, pattern: RegExp, where: string, out: string[]): string[] {
  if (!Array.isArray(v) || !v.every(isStr)) {
    out.push(`${where}: must be a list of strings`);
    return [];
  }
  for (const id of v) if (!pattern.test(id)) out.push(`${where}: "${id}" is not a valid id`);
  if (new Set(v).size !== v.length) out.push(`${where}: holds a duplicate`);
  return v;
}

function checkCliFix(v: unknown, cliActions: readonly string[], where: string, out: string[]) {
  if (v === null) return;
  if (!isObj(v) || Object.keys(v).length !== 1) {
    out.push(`${where}: must be null or one of action, command, instruction`);
    return;
  }
  if (Object.hasOwn(v, "action")) {
    if (!isStr(v.action) || !cliActions.includes(v.action))
      out.push(`${where}: action ${JSON.stringify(v.action)} is not in cliFixActions`);
  } else if (Object.hasOwn(v, "command")) {
    const argv = v.command;
    if (
      !Array.isArray(argv) ||
      argv.length === 0 ||
      !argv.every((a) => isStr(a) && COMMAND_ARG.test(a))
    )
      out.push(`${where}: command must be browxai arguments, plain words only`);
  } else if (
    !Object.hasOwn(v, "instruction") ||
    !isStr(v.instruction) ||
    !INSTRUCTION_KEY.test(v.instruction)
  ) {
    out.push(`${where}: instruction must be a doctor.fix.* key`);
  }
}

interface Ctx {
  appActions: readonly string[];
  cliActions: readonly string[];
}

function checkFix(f: Obj, ctx: Ctx, where: string, out: string[]): void {
  const fix = f.fix;
  if (!isObj(fix)) {
    out.push(`${where}.fix: must be an object`);
    return;
  }
  keysExactly(fix, ["app", "cli"], `${where}.fix`, out);
  if (fix.app !== null && !(isStr(fix.app) && ctx.appActions.includes(fix.app)))
    out.push(`${where}.fix.app: ${JSON.stringify(fix.app)} is not in appFixActions`);
  checkCliFix(fix.cli, ctx.cliActions, `${where}.fix.cli`, out);
  const surfaces = Array.isArray(f.surfaces) ? f.surfaces : [];
  if (surfaces.includes("app") && fix.app === null)
    out.push(`${where}: shown in the app with no app fix`);
  if (surfaces.includes("cli") && fix.cli === null)
    out.push(`${where}: shown in the CLI with no CLI fix`);
}

function checkText(f: Obj, code: string, where: string, out: string[]): void {
  const text = f.text;
  if (!isObj(text)) {
    out.push(`${where}.text: must be an object`);
    return;
  }
  keysExactly(text, ["title", "body"], `${where}.text`, out);
  if (text.title !== `doctor.${code}.title`)
    out.push(`${where}.text.title: must be doctor.${code}.title`);
  if (text.body !== `doctor.${code}.body`)
    out.push(`${where}.text.body: must be doctor.${code}.body`);
}

function checkFinding(f: unknown, i: number, ctx: Ctx, out: string[]): void {
  const where = `findings[${i}]`;
  if (!isObj(f)) {
    out.push(`${where}: must be an object`);
    return;
  }
  keysExactly(f, FINDING_KEYS, where, out);
  const code = isStr(f.code) ? f.code : "";
  if (!CODE.test(code)) out.push(`${where}.code: "${code}" is not area.condition in kebab case`);
  if (f.area !== code.split(".")[0]) out.push(`${where}.area: must be the code's first part`);
  if (!SEVERITIES.includes(f.severity as Severity)) out.push(`${where}.severity: unknown`);
  if (!isStr(f.detect) || !Object.hasOwn(DETECTORS, f.detect))
    out.push(`${where}.detect: ${JSON.stringify(f.detect)} names no detector`);
  if (f.step !== null && !SETUP_STEPS.includes(f.step as SetupStep))
    out.push(`${where}.step: ${JSON.stringify(f.step)} is not a wizard step`);
  orderedSubset(f.surfaces, SURFACES, `${where}.surfaces`, out);
  orderedSubset(f.platforms, PLATFORMS, `${where}.platforms`, out);
  checkFix(f, ctx, where, out);
  checkText(f, code, where, out);
  idList(f.details, DETAIL_NAME, `${where}.details`, out);
}

/** Each code once, each detector once, every declared action used. */
function checkCrossRefs(findings: Obj[], retired: unknown, ctx: Ctx, out: string[]): void {
  const codes = findings.map((f) => f.code);
  const detects = findings.map((f) => f.detect);
  if (new Set(codes).size !== codes.length) out.push("findings: a code appears twice");
  if (new Set(detects).size !== detects.length) out.push("findings: a detector is used twice");
  for (const d of Object.keys(DETECTORS))
    if (!detects.includes(d)) out.push(`detectors: "${d}" is used by no finding`);
  const appUsed = new Set(findings.map((f) => (isObj(f.fix) ? f.fix.app : null)));
  for (const a of ctx.appActions) if (!appUsed.has(a)) out.push(`appFixActions: "${a}" is unused`);
  const cliUsed = new Set(
    findings.map((f) =>
      isObj(f.fix) && isObj(f.fix.cli) && Object.hasOwn(f.fix.cli, "action")
        ? f.fix.cli.action
        : null,
    ),
  );
  for (const a of ctx.cliActions) if (!cliUsed.has(a)) out.push(`cliFixActions: "${a}" is unused`);
  if (!Array.isArray(retired)) {
    out.push("retired: must be a list");
    return;
  }
  const liveCodes = new Set(codes.filter(isStr));
  const seenRetired = new Set<string>();
  for (const [i, r] of retired.entries()) {
    if (
      !isObj(r) ||
      Object.keys(r).length !== 2 ||
      !Object.hasOwn(r, "code") ||
      !Object.hasOwn(r, "replacement") ||
      !isStr(r.code) ||
      !CODE.test(r.code) ||
      liveCodes.has(r.code) ||
      seenRetired.has(r.code) ||
      !(r.replacement === null || (isStr(r.replacement) && liveCodes.has(r.replacement)))
    ) {
      out.push(`retired[${i}]: needs a code not in use and a live replacement or null`);
      continue;
    }
    seenRetired.add(r.code);
  }
}

/** Every problem with `raw` as a findings registry. Empty means valid. */
export function validateFindingsRegistry(raw: unknown): string[] {
  const out: string[] = [];
  if (!isObj(raw)) return ["registry: must be an object"];
  keysExactly(raw, TOP_KEYS, "registry", out);
  if (raw.version !== 1) out.push("registry.version: must be 1");
  const ctx: Ctx = {
    appActions: idList(raw.appFixActions, ACTION_ID, "appFixActions", out),
    cliActions: idList(raw.cliFixActions, ACTION_ID, "cliFixActions", out),
  };
  if (!Array.isArray(raw.findings) || raw.findings.length === 0) {
    out.push("findings: must be a non-empty list");
    return out;
  }
  raw.findings.forEach((f, i) => checkFinding(f, i, ctx, out));
  checkCrossRefs(raw.findings.filter(isObj), raw.retired, ctx, out);
  return out;
}

export class FindingsRegistryError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`invalid doctor findings registry:\n${problems.join("\n")}`);
    this.name = "FindingsRegistryError";
  }
}

/** Parse and validate the registry's JSON text. Throws `FindingsRegistryError` with
 *  every problem found, so one run shows all of them. */
export function parseFindingsRegistry(text: string): FindingsRegistry {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new FindingsRegistryError([`registry: not JSON (${(e as Error).message})`]);
  }
  const problems = validateFindingsRegistry(raw);
  if (problems.length > 0) throw new FindingsRegistryError(problems);
  return raw as FindingsRegistry;
}

let cachedDefaultRegistry: FindingsRegistry | undefined;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Load and validate the checked-in `findings.json` registry. Looks beside the
 *  running module first (`src/doctor/` or `dist/doctor/`) and falls back to the
 *  repo's `src/doctor/findings.json` when running compiled output without assets. */
export function loadFindingsRegistry(path?: string): FindingsRegistry {
  if (path !== undefined) {
    return parseFindingsRegistry(readFileSync(path, "utf8"));
  }
  if (cachedDefaultRegistry !== undefined) return cachedDefaultRegistry;
  const here = dirname(fileURLToPath(import.meta.url));
  const adjacent = join(here, "findings.json");
  const resolved = existsSync(adjacent) ? adjacent : join(here, "../../src/doctor/findings.json");
  cachedDefaultRegistry = deepFreeze(parseFindingsRegistry(readFileSync(resolved, "utf8")));
  return cachedDefaultRegistry;
}
