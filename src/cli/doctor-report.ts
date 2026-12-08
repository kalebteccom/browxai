// Final step of `browxai doctor`: evaluate findings from facts against the
// shared registry, attach finding codes to matching check rows, and either
// run `--fix` or write the formatted summary / `--json` report to stdout.

import { homedir } from "node:os";
import { findingsFrom, type DoctorFacts } from "../doctor/findings-from.js";
import type { FindingsRegistry } from "../doctor/findings-registry.js";
import type { Lang } from "../i18n/locale.js";
import { PACKAGE_VERSION } from "../util/version.js";
import type { Check } from "./doctor.js";
import type { DoctorOpts } from "./doctor-args.js";
import type { ClientConfigSnapshot } from "./doctor-clients.js";
import { attachFindingCodes } from "./doctor-facts.js";
import { findingsToJson, resolveFindings } from "./doctor-findings.js";
import { runDoctorFix, type RunDoctorFixOptions } from "./doctor-fix.js";
import { formatDoctor } from "./doctor-summary.js";
import { decideColor, decideMode } from "./ui/terminal.js";

export interface FinishDoctorInput {
  readonly opts: DoctorOpts;
  readonly lang: Lang;
  readonly distCli: string;
  readonly launcher?: string;
  readonly registry: FindingsRegistry;
  readonly checks: Check[];
  readonly facts: DoctorFacts;
  readonly completedOnce: boolean;
  readonly clients: ClientConfigSnapshot;
  readonly providerName?: string;
  readonly detailsByCode?: Record<string, string[]>;
  readonly appBundle?: string;
  readonly appLauncher?: string;
  readonly workspace?: string;
  readonly own: readonly string[];
  readonly commandOnPath: boolean;
  readonly command: string;
  readonly stdinIsTTY?: boolean;
  readonly colour?: boolean;
  readonly fixDeps?: Partial<RunDoctorFixOptions["context"]>;
}

/** Resolve findings, then run `--fix` or print the human / `--json` output. */
export async function finishDoctor(i: FinishDoctorInput): Promise<number> {
  const specs = findingsFrom(i.registry, i.facts, "cli");
  const resolved = resolveFindings(specs, i.lang, {
    provider: i.providerName,
    detailsByCode: i.detailsByCode,
  });
  attachFindingCodes(i.checks, resolved);

  if (i.opts.fix) {
    return runDoctorFix({
      code: i.opts.fixCode,
      registry: i.registry,
      findings: resolved,
      context: {
        platform: process.platform,
        env: process.env,
        home: homedir(),
        distCli: i.distCli,
        execPath: process.execPath,
        launcher: i.launcher,
        appBundle: i.appBundle,
        appLauncher: i.appLauncher,
        workspace: i.workspace,
        ownRealPaths: i.own,
        commandOnPath: i.commandOnPath,
        clients: i.clients,
        verbose: i.opts.verbose,
        stdinIsTTY: i.stdinIsTTY ?? process.stdin.isTTY === true,
        lang: i.lang,
        ...i.fixDeps,
      },
    });
  }

  const mode = decideMode(i.opts.json, {
    env: process.env,
    stdoutIsTTY: process.stdout.isTTY === true,
    columns: process.stdout.columns,
  });
  const colour = i.colour ?? decideColor(mode, process.env);
  const { text, allOk } = formatDoctor(i.checks, {
    verbose: i.opts.verbose,
    version: PACKAGE_VERSION,
    command: i.command,
    lang: i.lang,
    findings: resolved,
    completedOnce: i.completedOnce,
    colour,
  });
  // `--json` keeps `version`, `ok`, and `checks` for `browxai runtime` and adds `findings`.
  process.stdout.write(
    i.opts.json
      ? JSON.stringify(
          {
            version: PACKAGE_VERSION,
            ok: allOk,
            checks: i.checks,
            findings: findingsToJson(resolved),
          },
          null,
          2,
        ) + "\n"
      : text,
  );
  return allOk ? 0 : 1;
}
