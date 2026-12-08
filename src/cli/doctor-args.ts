// Argument parsing, usage text, and terminal confirmation for `browxai doctor`
// (RFC 0024 section 5.4).

import { createInterface } from "node:readline/promises";
import type { Lang } from "../i18n/locale.js";
import type { ClientRewritePlan } from "./doctor-clients.js";
import { CLIENT_LABELS } from "./init-clients.js";

/** Printed to stdout for `--help` (exit 0, from `cli.ts`) and to stderr when
 *  the arguments are wrong (exit 2). */
export const DOCTOR_USAGE =
  "usage: browxai doctor [--verbose] [--json] [--fix [<code>]] [--lang <en|es>]\n" +
  "  --verbose        print every check, including the opt-in engines (on macOS, also where browxai runs from)\n" +
  "  --json           print one JSON document: { version, ok, checks, findings }. Same exit code\n" +
  "  --fix [<code>]   run one finding's local fix, or walk each fixable finding in a terminal.\n" +
  "                   An explicit --fix <code> counts as consent for local reversible actions\n" +
  "                   (creating a command link, restarting service/helper, opening System Settings);\n" +
  "                   client config rewrites and replacing an existing command link always require\n" +
  "                   a terminal and explicit interactive confirmation.\n" +
  "  --lang <en|es>   language for doctor output (default: setup record, then locale)\n";

export interface DoctorOpts {
  verbose: boolean;
  json: boolean;
  fix: boolean;
  fixCode?: string;
  lang?: string;
}

/** Parse `browxai doctor` flags. Returns null on unknown, duplicate, or incompatible flags. */
export function parseDoctorArgs(args: readonly string[]): DoctorOpts | null {
  const opts: DoctorOpts = { verbose: false, json: false, fix: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--verbose" && !opts.verbose) {
      opts.verbose = true;
    } else if (a === "--json" && !opts.json) {
      opts.json = true;
    } else if (a === "--fix" && !opts.fix) {
      opts.fix = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        opts.fixCode = next;
        i++;
      }
    } else if (a.startsWith("--fix=") && !opts.fix) {
      const code = a.slice("--fix=".length);
      if (!code) return null;
      opts.fix = true;
      opts.fixCode = code;
    } else if (a === "--lang" && opts.lang === undefined) {
      const next = args[i + 1];
      if (next === undefined || next === "" || next.startsWith("-")) return null;
      opts.lang = next;
      i++;
    } else if (a.startsWith("--lang=") && opts.lang === undefined) {
      const val = a.slice("--lang=".length);
      if (!val) return null;
      opts.lang = val;
    } else {
      return null;
    }
  }
  if (opts.fix && opts.json) return null;
  return opts;
}

/** Default terminal yes/no prompt (default: no). */
export async function promptYesNo(
  question: string,
  lang: Lang,
  out: (s: string) => void = (s) => process.stdout.write(s),
): Promise<boolean> {
  const hint = lang === "es" ? "[s/N]" : "[y/N]";
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} ${hint} `)).trim().toLowerCase();
    return lang === "es"
      ? answer === "s" || answer === "si" || answer === "sí" || answer === "y" || answer === "yes"
      : answer === "y" || answer === "yes";
  } catch {
    out("\n");
    return false;
  } finally {
    rl.close();
  }
}

/** Render ONLY the planned `browxai` entry with all env values redacted, never
 *  printing other MCP servers or raw config lines. */
export function formatRedactedClientPreview(
  plan: Extract<ClientRewritePlan, { kind: "update" }>,
): string {
  const redactedEnv: Record<string, string> = {};
  for (const key of Object.keys(plan.entry.env)) {
    redactedEnv[key] = "[redacted]";
  }
  const preview = {
    command: plan.entry.command,
    args: plan.entry.args,
    ...(Object.keys(redactedEnv).length > 0 ? { env: redactedEnv } : {}),
  };
  return `${CLIENT_LABELS[plan.id]} (${plan.path}):\n${JSON.stringify({ browxai: preview }, null, 2)}`;
}
