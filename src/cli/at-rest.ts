// `browxai at-rest seal`: the one-shot migration that encrypts the workspace's
// existing plaintext saved logins and profile snapshots with the key in
// BROWX_AT_REST_KEY_FILE (see session/at-rest-seal.ts). Exit 0 when every file
// is sealed or already encrypted, 1 when a file failed or no key is usable,
// 2 usage.

import { resolveWorkspace } from "../util/workspace.js";
import { sealWorkspace, type SealCounts, type SealReport } from "../session/at-rest-seal.js";

export const AT_REST_USAGE =
  "usage: browxai at-rest seal [--json]\n" +
  "  seal [--json]\n" +
  "    Encrypt every plaintext auth_save slot and profile snapshot in the workspace\n" +
  "    with the key in BROWX_AT_REST_KEY_FILE. Run it once, right after setting the\n" +
  "    key: it trusts the plaintext slots present. Safe to run again. Prints counts\n" +
  "    and names, never contents.\n";

export interface AtRestCliDeps {
  env?: NodeJS.ProcessEnv;
  seal?: (workspaceRoot: string) => SealReport;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

function countsLine(kind: string, c: SealCounts): string {
  return (
    `${kind}: ${c.sealed} sealed, ${c.already} already encrypted, ` +
    `${c.otherKey} under an old key, ${c.failed} failed\n`
  );
}

export function runAtRest(rest: string[], deps: AtRestCliDeps = {}): Promise<number> {
  return Promise.resolve(runAtRestSync(rest, deps));
}

function runAtRestSync(rest: string[], deps: AtRestCliDeps): number {
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));
  const [verb, ...flags] = rest;
  const json = flags.includes("--json");
  if (verb !== "seal" || flags.some((f) => f !== "--json")) {
    stderr(AT_REST_USAGE);
    return 2;
  }
  let report: SealReport;
  try {
    const root = resolveWorkspace(deps.env ?? process.env).root;
    report = (deps.seal ?? ((r: string) => sealWorkspace(r)))(root);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (json) stdout(JSON.stringify({ ok: false, error: msg }, null, 2) + "\n");
    else stderr(`browxai at-rest seal: ${msg}\n`);
    return 1;
  }
  const ok = report.slots.failed === 0 && report.snapshots.failed === 0;
  if (json) {
    stdout(JSON.stringify({ ok, ...report }, null, 2) + "\n");
  } else {
    stdout(
      countsLine("auth slots", report.slots) + countsLine("profile snapshots", report.snapshots),
    );
    for (const r of report.recovered) stdout(`  ${r}\n`);
    for (const f of report.failures) stderr(`  ${f}\n`);
  }
  return ok ? 0 : 1;
}
