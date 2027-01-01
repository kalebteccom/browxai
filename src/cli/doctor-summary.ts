// `browxai doctor` output. The default is a short summary, one line per area with
// a tick or a cross, failures first, each with its next step and finding code.
// `--verbose` prints every row, including the opt-in engine rows and full paths.

import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator, type Translator } from "../i18n/translate.js";
import { docsUrl } from "../util/docs-links.js";
import type { Check } from "./doctor.js";
import {
  isFirstRunSoftened,
  SEVERITY_RANK,
  shouldShowPreSetupLead,
  type ResolvedFinding,
} from "./doctor-findings.js";
import { SHORT_COMMAND } from "./short-command.js";
import { paint } from "./ui/style.js";

/** Row names grouped into the areas the summary shows, in display order. */
const AREAS: ReadonlyArray<readonly [label: string, rows: readonly string[]]> = [
  ["node", ["node"]],
  ["install", ["build"]],
  ["macos-app", ["macos-app"]],
  ["windows-app", ["windows-app"]],
  ["runtime", ["runtime"]],
  ["workspace", ["workspace"]],
  ["browser", ["chrome", "chromium", "chromium-sandbox"]],
  ["capabilities", ["capabilities", "byob-attach", "capabilities-saved"]],
  ["attach", ["cdp-attach"]],
  ["settings", ["test-attrs", "confirm-hooks", "origins", "tool-list", "tool-profile"]],
  ["plugins", ["plugins"]],
  ["engine", ["engine", "firefox", "webkit", "android", "safari", "electron"]],
  ["ios-device", ["ios-device"]],
  ["android-device", ["android-device", "android-pinch"]],
];

type State = "fail" | "warn" | "setup" | "ok";

interface Area {
  label: string;
  state: State;
  /** Rows that explain the state: the failing, warning, or setup rows. */
  shown: Check[];
}

function areaFor(name: string): string {
  return AREAS.find(([, rows]) => rows.includes(name))?.[0] ?? name;
}

/** Group rows into areas. An area whose rows are all informational (an opt-in
 *  lane, no plugins declared) is left out: it has nothing to tick or cross. */
export function summarize(checks: readonly Check[]): Area[] {
  const order = [...AREAS.map(([label]) => label)];
  const byArea = new Map<string, Check[]>();
  for (const c of checks) {
    const label = areaFor(c.name);
    if (!order.includes(label)) order.push(label);
    byArea.set(label, [...(byArea.get(label) ?? []), c]);
  }
  const areas: Area[] = [];
  for (const label of order) {
    const rows = byArea.get(label) ?? [];
    const failing = rows.filter((r) => !r.ok);
    const warning = rows.filter((r) => r.ok && r.warn);
    // An opt-in row that failed (a bad engine name) still counts, so test `ok`
    // first. Otherwise informational rows do not make an area.
    if (!rows.some((r) => !r.info) && failing.length === 0) continue;
    if (failing.length) areas.push({ label, state: "fail", shown: failing });
    else if (warning.length) areas.push({ label, state: "warn", shown: warning });
    else areas.push({ label, state: "ok", shown: [] });
  }
  return areas;
}

const GLYPH: Record<State, string> = { fail: "✗", warn: "⚠", setup: "−", ok: "✓" };
const RANK: Record<State, number> = { fail: 0, warn: 1, setup: 2, ok: 3 };

export interface DoctorOutput {
  text: string;
  /** False when any non-softened row or post-setup blocking finding failed. */
  allOk: boolean;
}

export interface DoctorFormatOptions {
  verbose: boolean;
  version: string;
  /** How a client entry names this install: `browxai` when it is on PATH,
   *  `browxai bridge` from the app, else `npx -y browxai` (the default). */
  command?: string;
  /** The language of the catalog lines. English when absent. */
  lang?: Lang;
  /** Resolved findings from `findingsFrom(registry, facts, "cli")`. */
  findings?: readonly ResolvedFinding[];
  /** Whether first-run setup has completed once. Defaults to true when omitted. */
  completedOnce?: boolean;
  /** Enable ANSI dim styling for finding codes (TTY only). */
  colour?: boolean;
}

/** The command a person runs `init` with: the short one when it is on PATH. */
function initCommand(command: string): string {
  return command.startsWith(SHORT_COMMAND)
    ? `${SHORT_COMMAND} init <dir>`
    : "npx browxai init <dir>";
}

function isRowSoftened(
  row: Check,
  byCode: ReadonlyMap<string, ResolvedFinding>,
  completedOnce: boolean,
): boolean {
  if (completedOnce || !row.findingCode) return false;
  const finding = byCode.get(row.findingCode);
  return finding !== undefined && isFirstRunSoftened(finding, completedOnce);
}

/** Compute exit health: non-softened check failures or non-softened blocking findings fail. */
export function computeDoctorOk(
  checks: readonly Check[],
  findings: readonly ResolvedFinding[],
  completedOnce: boolean,
): boolean {
  const byCode = new Map(findings.map((f) => [f.code, f]));
  const checksOk = checks.every((c) => c.ok || isRowSoftened(c, byCode, completedOnce));
  if (!checksOk) return false;
  const blockingFinding = findings.some(
    (f) => f.severity === "blocking" && !isFirstRunSoftened(f, completedOnce),
  );
  return !blockingFinding;
}

export function formatDoctor(checks: readonly Check[], opts: DoctorFormatOptions): DoctorOutput {
  const findings = opts.findings ?? [];
  const hasFindingsInput = opts.findings !== undefined;
  const completedOnce = opts.completedOnce ?? true;
  const colour = opts.colour ?? false;
  const allOk = hasFindingsInput
    ? computeDoctorOk(checks, findings, completedOnce)
    : checks.every((c) => c.ok);
  const i18n = createTranslator(opts.lang ?? DEFAULT_LANG);
  const command = opts.command ?? "npx -y browxai";
  const preSetup = shouldShowPreSetupLead(findings, completedOnce);
  return {
    text: opts.verbose
      ? verbose(checks, { version: opts.version, allOk, findings, preSetup, i18n, colour })
      : brief(checks, {
          version: opts.version,
          allOk,
          command,
          i18n,
          findings,
          hasFindingsInput,
          completedOnce,
          preSetup,
          colour,
        }),
    allOk,
  };
}

/** An absolute POSIX path of two segments or more, or a Windows drive path. A
 *  slash right after a word, a dot, `~`, `:`, `<` or another slash is part of a
 *  relative path, a URL or a placeholder, and is left alone. */
const ABSOLUTE_PATH = /(?<![\w.~:/<>-])\/[^\s/'"`()]+(?:\/[^\s'"`()]*)+|\b[A-Za-z]:\\[^\s'"`()]+/g;

/**
 * `text` with every absolute path replaced by `word`. The summary prints rows a
 * person reads first, so internal paths stay for `--verbose` (RFC 0024 rule E4).
 * Punctuation that ends a sentence stays after the replacement.
 */
export function hidePaths(text: string, word: string): string {
  return text.replace(ABSOLUTE_PATH, (path) => {
    const tail = /[.,;:]+$/.exec(path)?.[0] ?? "";
    return word + tail;
  });
}

interface VerboseContext {
  version: string;
  allOk: boolean;
  findings: readonly ResolvedFinding[];
  preSetup: boolean;
  i18n: Translator;
  colour: boolean;
}

function codeSuffix(code: string | undefined, colour: boolean): string {
  return code ? `  ${paint(code, "dim", colour)}` : "";
}

function verbose(checks: readonly Check[], ctx: VerboseContext): string {
  const { version, allOk, findings, preSetup, i18n, colour } = ctx;
  let out = preSetup
    ? `${i18n.t("doctor.lead.not-set-up", { command: `${SHORT_COMMAND} setup` })}\n\n`
    : "";
  out += `browxai doctor (v${version}): environment and connectivity\n\n`;
  const attachedCodes = new Set<string>();
  for (const c of checks) {
    const attached = c.findingCode ? findings.find((x) => x.code === c.findingCode) : undefined;
    if (c.findingCode) attachedCodes.add(c.findingCode);
    const glyph = c.info ? "−" : c.warn ? "⚠" : c.ok ? "✓" : "✗";
    out += `  ${glyph} ${c.name.padEnd(12)} ${c.detail}\n`;
    if ((!c.ok || c.warn) && c.fix) {
      out += `    fix: ${c.fix}${codeSuffix(c.findingCode, colour)}\n`;
    } else if (attached?.fix) {
      out += `    fix: ${attached.fix}${codeSuffix(attached.code, colour)}\n`;
    }
    if (c.info && c.enable) out += `    enable with: ${c.enable}\n`;
    for (const detail of attached?.verboseDetails ?? []) out += `    detail: ${detail}\n`;
  }
  const extra = findings.filter((f) => !attachedCodes.has(f.code));
  if (extra.length > 0) {
    out += "\n";
    for (const f of extra) {
      const glyph = f.severity === "blocking" ? "✗" : f.severity === "attention" ? "⚠" : "−";
      out += `  ${glyph} ${f.area.padEnd(12)} ${f.title}. ${f.body}\n`;
      if (f.fix) out += `    fix: ${f.fix}${codeSuffix(f.code, colour)}\n`;
      for (const detail of f.verboseDetails ?? []) out += `    detail: ${detail}\n`;
    }
  }
  out += `\n${
    allOk
      ? `all checks passed. Next: add browxai to your MCP client, see ${docsUrl.gettingStartedConnect}`
      : `fix the ✗ items above, then run \`browxai doctor\` again. Common errors: ${docsUrl.troubleshooting}`
  }\n`;
  return out;
}

interface BriefContext {
  version: string;
  allOk: boolean;
  command: string;
  i18n: Translator;
  findings: readonly ResolvedFinding[];
  hasFindingsInput: boolean;
  completedOnce: boolean;
  preSetup: boolean;
  colour: boolean;
}

function findingState(finding: ResolvedFinding, completedOnce: boolean): State {
  if (isFirstRunSoftened(finding, completedOnce)) return "setup";
  if (finding.severity === "blocking") return "fail";
  if (finding.severity === "attention") return "warn";
  return "setup";
}

function findingHeadline(
  finding: ResolvedFinding,
  completedOnce: boolean,
  i18n: Translator,
): string {
  if (isFirstRunSoftened(finding, completedOnce)) {
    return `${i18n.t("doctor.first-run.row")}: ${finding.title}`;
  }
  return `${finding.title}. ${finding.body}`;
}

function buildDisplayAreas(checks: readonly Check[], ctx: BriefContext): Area[] {
  const byCode = new Map(ctx.findings.map((f) => [f.code, f]));
  const attachedCodes = new Set<string>();
  const base = summarize(checks).map((area): Area => {
    for (const r of area.shown) {
      if (r.findingCode) attachedCodes.add(r.findingCode);
    }
    if (
      (area.state === "fail" || area.state === "warn") &&
      area.shown.length > 0 &&
      area.shown.every((r) => isRowSoftened(r, byCode, ctx.completedOnce))
    ) {
      return { ...area, state: "setup" };
    }
    return area;
  });

  const extra = [...ctx.findings]
    .filter((f) => !attachedCodes.has(f.code))
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  for (const finding of extra) {
    const state = findingState(finding, ctx.completedOnce);
    const row: Check = {
      name: finding.area,
      ok: state !== "fail",
      ...(state === "warn" ? { warn: true } : {}),
      ...(state === "setup" ? { info: true } : {}),
      detail: findingHeadline(finding, ctx.completedOnce, ctx.i18n),
      fix: finding.fix,
      findingCode: finding.code,
    };
    base.push({ label: finding.area, state, shown: [row] });
  }

  return base
    .map((a, i) => ({ a, i }))
    .sort((x, y) => RANK[x.a.state] - RANK[y.a.state] || x.i - y.i)
    .map(({ a }) => a);
}

function brief(checks: readonly Check[], ctx: BriefContext): string {
  const { version, i18n, colour, preSetup } = ctx;
  const byCode = new Map(ctx.findings.map((f) => [f.code, f]));
  const hidden = i18n.t("doctor.path-hidden");
  const nextWord = i18n.t("ui.next");
  const one = (detail: string): string => hidePaths(oneLine(detail), hidden);
  const areas = buildDisplayAreas(checks, ctx);
  const width = Math.max(0, ...areas.map((a) => a.label.length)) + 2;

  let out = preSetup
    ? `${i18n.t("doctor.lead.not-set-up", { command: `${SHORT_COMMAND} setup` })}\n\n`
    : "";
  out += `browxai doctor (v${version})\n\n`;

  for (const a of areas) {
    if (a.state === "ok") {
      out += `  ${GLYPH[a.state]} ${a.label}\n`;
      continue;
    }
    const first = a.shown[0]!;
    const firstFinding = first.findingCode ? byCode.get(first.findingCode) : undefined;
    const firstText = firstFinding
      ? findingHeadline(firstFinding, ctx.completedOnce, i18n)
      : one(first.detail);
    out += `  ${GLYPH[a.state]} ${a.label.padEnd(width)}${firstText}\n`;

    for (const [n, row] of a.shown.entries()) {
      const finding = row.findingCode ? byCode.get(row.findingCode) : undefined;
      if (n > 0) {
        const text = finding ? findingHeadline(finding, ctx.completedOnce, i18n) : one(row.detail);
        out += `    ${row.name}: ${text}\n`;
      }
      const fixText = finding ? finding.fix : row.fix ? hidePaths(row.fix, hidden) : undefined;
      if (fixText) {
        out += `    ${nextWord} ${fixText}${codeSuffix(row.findingCode, colour)}\n`;
      }
    }
  }

  out += "\n";
  out += formatBriefFooter(areas, ctx);
  return out;
}

function formatBriefFooter(areas: readonly Area[], ctx: BriefContext): string {
  const { allOk, i18n, findings, hasFindingsInput, completedOnce, preSetup } = ctx;
  const failed = areas.filter((a) => a.state === "fail").length;

  if (hasFindingsInput) {
    const actionable = findings.filter(
      (f) => f.severity === "blocking" || f.severity === "attention",
    );
    const nonSoftenedActionable = actionable.filter((f) => !isFirstRunSoftened(f, completedOnce));
    if (allOk && preSetup) {
      const count = findings.length;
      const summary = count > 0 ? `${i18n.tn("doctor.attention", count)}. ` : "";
      return `${summary}${i18n.t("doctor.summary.other-client", { init: initCommand(ctx.command), url: docsUrl.gettingStartedConnect })}\n`;
    }
    if (allOk && nonSoftenedActionable.length > 0) {
      return (
        `${i18n.tn("doctor.attention", nonSoftenedActionable.length)}. ${i18n.t("doctor.summary.connect", { command: ctx.command })}\n` +
        `${i18n.t("doctor.summary.other-client", { init: initCommand(ctx.command), url: docsUrl.gettingStartedConnect })}\n`
      );
    }
    if (!allOk) {
      const attentionCount = Math.max(failed, nonSoftenedActionable.length);
      return (
        `${i18n.tn("doctor.attention", attentionCount)}.\n` +
        `Common errors: ${docsUrl.troubleshooting}. Every row: \`browxai doctor --verbose\`.\n`
      );
    }
  }

  if (allOk) {
    const lead = areas.some((a) => a.state === "warn")
      ? "Nothing failed, but read the ⚠ above."
      : i18n.t("doctor.all-good");
    return (
      `${lead} ${i18n.t("doctor.summary.connect", { command: ctx.command })}\n` +
      `${i18n.t("doctor.summary.other-client", { init: initCommand(ctx.command), url: docsUrl.gettingStartedConnect })}\n`
    );
  }
  return (
    `${failed} ${failed === 1 ? "area needs" : "areas need"} a fix. Fix ${failed === 1 ? "it" : "them"}, then run \`browxai doctor\` again.\n` +
    `Common errors: ${docsUrl.troubleshooting}. Every row: \`browxai doctor --verbose\`.\n`
  );
}

/** A row detail on one line. */
function oneLine(detail: string): string {
  return detail.replace(/\s+/g, " ").trim();
}
