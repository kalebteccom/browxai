// `browxai doctor` output. The default is a short summary, one line per area with
// a tick or a cross, failures first, each with its next step. `--verbose` prints
// every row, including the opt-in engine rows.

import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator, type Translator } from "../i18n/translate.js";
import { docsUrl } from "../util/docs-links.js";
import type { Check } from "./doctor.js";
import { SHORT_COMMAND } from "./short-command.js";

/** Row names grouped into the areas the summary shows, in display order. */
const AREAS: ReadonlyArray<readonly [label: string, rows: readonly string[]]> = [
  ["node", ["node"]],
  ["install", ["build"]],
  ["macos-app", ["macos-app"]],
  ["runtime", ["runtime"]],
  ["workspace", ["workspace"]],
  ["browser", ["chrome", "chromium", "chromium-sandbox"]],
  ["capabilities", ["capabilities", "byob-attach"]],
  ["attach", ["cdp-attach"]],
  ["settings", ["test-attrs", "confirm-hooks", "origins", "tool-list", "tool-profile"]],
  ["plugins", ["plugins"]],
  ["engine", ["engine", "firefox", "webkit", "android", "safari", "electron"]],
  ["ios-device", ["ios-device"]],
  ["android-device", ["android-device", "android-pinch"]],
];

type State = "fail" | "warn" | "ok";

interface Area {
  label: string;
  state: State;
  /** Rows that explain the state: the failing or warning ones. */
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

const GLYPH: Record<State, string> = { fail: "✗", warn: "⚠", ok: "✓" };
const RANK: Record<State, number> = { fail: 0, warn: 1, ok: 2 };

export interface DoctorOutput {
  text: string;
  /** False when any row failed. Warnings and informational rows never fail doctor. */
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
}

/** The command a person runs `init` with: the short one when it is on PATH. */
function initCommand(command: string): string {
  return command.startsWith(SHORT_COMMAND)
    ? `${SHORT_COMMAND} init <dir>`
    : "npx browxai init <dir>";
}

export function formatDoctor(checks: readonly Check[], opts: DoctorFormatOptions): DoctorOutput {
  const allOk = checks.every((c) => c.ok);
  const i18n = createTranslator(opts.lang ?? DEFAULT_LANG);
  const command = opts.command ?? "npx -y browxai";
  return {
    text: opts.verbose
      ? verbose(checks, opts.version, allOk)
      : brief(checks, { version: opts.version, allOk, command, i18n }),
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

function verbose(checks: readonly Check[], version: string, allOk: boolean): string {
  let out = `browxai doctor (v${version}): environment and connectivity\n\n`;
  for (const c of checks) {
    const glyph = c.info ? "−" : c.warn ? "⚠" : c.ok ? "✓" : "✗";
    out += `  ${glyph} ${c.name.padEnd(12)} ${c.detail}\n`;
    if ((!c.ok || c.warn) && c.fix) out += `    fix: ${c.fix}\n`;
    if (c.info && c.enable) out += `    enable with: ${c.enable}\n`;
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
}

function brief(checks: readonly Check[], ctx: BriefContext): string {
  const { version, allOk, i18n } = ctx;
  const hidden = i18n.t("doctor.path-hidden");
  const one = (detail: string): string => hidePaths(oneLine(detail), hidden);
  const areas = summarize(checks)
    .map((a, i) => ({ a, i }))
    .sort((x, y) => RANK[x.a.state] - RANK[y.a.state] || x.i - y.i)
    .map(({ a }) => a);
  const width = Math.max(...areas.map((a) => a.label.length)) + 2;
  let out = `browxai doctor (v${version})\n\n`;
  for (const a of areas) {
    if (a.state === "ok") {
      out += `  ${GLYPH[a.state]} ${a.label}\n`;
      continue;
    }
    out += `  ${GLYPH[a.state]} ${a.label.padEnd(width)}`;
    out += `${one(a.shown[0]!.detail)}\n`;
    for (const [n, row] of a.shown.entries()) {
      if (n > 0) out += `    ${row.name}: ${one(row.detail)}\n`;
      if (row.fix) out += `    next: ${hidePaths(row.fix, hidden)}\n`;
    }
  }
  const failed = areas.filter((a) => a.state === "fail").length;
  out += "\n";
  if (allOk) {
    const lead = areas.some((a) => a.state === "warn")
      ? "Nothing failed, but read the ⚠ above."
      : "All good.";
    out +=
      `${lead} ${i18n.t("doctor.summary.connect", { command: ctx.command })}\n` +
      `${i18n.t("doctor.summary.other-client", { init: initCommand(ctx.command), url: docsUrl.gettingStartedConnect })}\n`;
  } else {
    out +=
      `${failed} ${failed === 1 ? "area needs" : "areas need"} a fix. Fix ${failed === 1 ? "it" : "them"}, then run \`browxai doctor\` again.\n` +
      `Common errors: ${docsUrl.troubleshooting}. Every row: \`browxai doctor --verbose\`.\n`;
  }
  return out;
}

/** A row detail on one line. */
function oneLine(detail: string): string {
  return detail.replace(/\s+/g, " ").trim();
}
