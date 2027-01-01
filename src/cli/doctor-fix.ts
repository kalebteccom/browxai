// `browxai doctor --fix` (RFC 0024 sections 5.4 and 10, Q8).
//
// Maps finding codes to a closed set of local, reversible handlers in code.
// The registry carries action ids and display copy only; nothing here ever
// runs a shell string from the registry, invokes `sudo`, or touches the
// network.
//
// Consent model:
// - An explicit `--fix <code>` counts as consent for local reversible
//   non-destructive actions (creating a new command link, starting or
//   restarting the service or helper, opening System Settings).
// - Client config rewrites (`client.entry-stale`, `client.entry-own-server`)
//   and replacing an existing command link ALWAYS require a TTY plus explicit
//   interactive confirmation and use the atomic safe writers.
// - `--fix` with no code requires a TTY and confirms each fixable finding.

import { homedir } from "node:os";
import type { FindingsRegistry } from "../doctor/findings-registry.js";
import { DEFAULT_LANG } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { writeCommandLink } from "../setup/command-link-write.js";
import { promptYesNo } from "./doctor-args.js";
export { formatRedactedClientPreview, promptYesNo } from "./doctor-args.js";
import { applyClientEntryUpdate, planClientEntryUpdate } from "./doctor-clients.js";
import { evaluateCommandLink, writeFallbackCommandLink } from "./doctor-command-link.js";
import type { ResolvedFinding } from "./doctor-findings.js";
import {
  applyConfirmedClientUpdates,
  handleCommandLink,
  MACOS_SETTINGS_URLS,
  OFFICIAL_DOWNLOAD_URL,
  openMacosUrl,
  restartMacosService,
  runHelperLaunch,
  runLauncherAction,
  type CliFixActionId,
  type FixContext,
  type FixHandler,
  type FixOutcome,
} from "./doctor-fix-helpers.js";
import { realSystem, type ClientId, type ServerEntry } from "./init-clients.js";
import { bridgeEntry, DESKTOP_CLIENTS, initEntries } from "./init-entries.js";
import { runCommand } from "./macos-app.js";
import { SHORT_COMMAND } from "./short-command.js";

export {
  MACOS_SETTINGS_URLS,
  OFFICIAL_DOWNLOAD_URL,
  type CliFixActionId,
  type FixContext,
  type FixOutcome,
};

/** Closed action dispatch table: 1:1 with `cliFixActions` in `src/doctor/findings.json`. */
export const CLI_FIX_HANDLERS: Readonly<Record<CliFixActionId, FixHandler>> = {
  "open-download-page": (ctx) => {
    if (ctx.platform === "darwin") return openMacosUrl(ctx, OFFICIAL_DOWNLOAD_URL);
    if (ctx.platform === "linux") {
      const r = ctx.run("xdg-open", [OFFICIAL_DOWNLOAD_URL]);
      return r.status === 0
        ? { ok: true }
        : {
            ok: false,
            reason: r.stderr.trim() || `xdg-open exited ${r.status ?? "null"}`,
            friendly: true,
          };
    }
    return { ok: false, reason: `download at ${OFFICIAL_DOWNLOAD_URL}`, friendly: true };
  },
  "command-link": handleCommandLink,
  "service-register": (ctx) => runLauncherAction(ctx, "register"),
  "open-login-items": (ctx) => openMacosUrl(ctx, MACOS_SETTINGS_URLS.loginItems),
  "service-start": (ctx) => runLauncherAction(ctx, "start"),
  "service-restart": restartMacosService,
  "helper-start": (ctx) => runHelperLaunch(ctx, false),
  "helper-restart": (ctx) => runHelperLaunch(ctx, true),
  "open-accessibility-settings": (ctx) => openMacosUrl(ctx, MACOS_SETTINGS_URLS.accessibility),
  "open-screen-recording-settings": (ctx) => openMacosUrl(ctx, MACOS_SETTINGS_URLS.screenRecording),
  "client-repair": (ctx) => {
    const entries = initEntries({
      distCli: ctx.distCli,
      launcher: ctx.launcher,
      app: ctx.appBundle,
      execPath: ctx.execPath,
      onPath: ctx.commandOnPath,
      env: {},
    });
    return applyConfirmedClientUpdates(ctx, ctx.clients.stale, entries.forClient);
  },
  "client-use-bridge": (ctx) => {
    if (ctx.platform !== "darwin" || !ctx.appBundle) {
      return { ok: false, reason: "requires the Browxai macOS app", friendly: true };
    }
    const app = ctx.appBundle;
    const entryFor = (id: ClientId): ServerEntry =>
      ctx.commandOnPath && !DESKTOP_CLIENTS.includes(id)
        ? { command: SHORT_COMMAND, args: ["bridge"], env: {} }
        : bridgeEntry(app);
    return applyConfirmedClientUpdates(ctx, ctx.clients.ownServer, entryFor);
  },
};

export type FixContextOverrides = Partial<
  Pick<
    FixContext,
    | "out"
    | "err"
    | "run"
    | "helperRun"
    | "confirm"
    | "evaluateLink"
    | "writeLink"
    | "writeFallbackLink"
    | "clientSystem"
    | "planClient"
    | "applyClient"
    | "uid"
  >
>;

export interface RunDoctorFixOptions {
  readonly code?: string;
  readonly registry: FindingsRegistry;
  readonly findings: readonly ResolvedFinding[];
  readonly context: Omit<FixContext, keyof FixContextOverrides | "i18n"> & FixContextOverrides;
}

/** Execute `browxai doctor --fix` (interactive walk) or `browxai doctor --fix <code>`. */
export async function runDoctorFix(opts: RunDoctorFixOptions): Promise<number> {
  const { context } = opts;
  const lang = context.lang ?? DEFAULT_LANG;
  const i18n = createTranslator(lang);
  const out = context.out ?? ((s: string) => process.stdout.write(s));
  const err = context.err ?? ((s: string) => process.stderr.write(s));
  const ctx: FixContext = {
    ...context,
    home: context.home || homedir(),
    lang,
    i18n,
    out,
    err,
    run: context.run ?? runCommand,
    confirm: context.confirm ?? ((q) => promptYesNo(q, lang, out)),
    evaluateLink: context.evaluateLink ?? evaluateCommandLink,
    writeLink: context.writeLink ?? writeCommandLink,
    writeFallbackLink: context.writeFallbackLink ?? writeFallbackCommandLink,
    clientSystem: context.clientSystem ?? realSystem(),
    planClient: context.planClient ?? planClientEntryUpdate,
    applyClient: context.applyClient ?? applyClientEntryUpdate,
    uid: context.uid ?? (() => process.getuid?.()),
  };
  return opts.code !== undefined
    ? runSingleFix(opts.code, opts.registry, opts.findings, ctx)
    : runInteractiveFix(opts.findings, ctx);
}

async function executeAction(finding: ResolvedFinding, ctx: FixContext): Promise<boolean> {
  const actionId = finding.fixAction as CliFixActionId | null;
  if (actionId === null || !Object.hasOwn(CLI_FIX_HANDLERS, actionId)) {
    ctx.out(`${ctx.i18n.t("doctor.fix-run.not-auto", { fix: finding.fix })}\n`);
    return false;
  }
  const outcome = await CLI_FIX_HANDLERS[actionId](ctx);
  if (outcome.ok) {
    ctx.out(`✓ ${ctx.i18n.t("doctor.fix-run.done")} (${finding.code})\n`);
    for (const note of outcome.notes ?? []) ctx.out(`  ${note}\n`);
    return true;
  }
  if (outcome.skipped) {
    ctx.out(`  ${ctx.i18n.t("doctor.fix-run.skipped")}\n`);
    return true;
  }
  ctx.err(`✗ ${ctx.i18n.t("doctor.fix-run.failed")}\n`);
  if ((ctx.verbose || outcome.friendly) && outcome.reason) ctx.err(`  ${outcome.reason}\n`);
  return false;
}

async function runSingleFix(
  code: string,
  registry: FindingsRegistry,
  findings: readonly ResolvedFinding[],
  ctx: FixContext,
): Promise<number> {
  const known = registry.findings.find((f) => f.code === code);
  if (!known) {
    ctx.err(`${ctx.i18n.t("doctor.fix-run.unknown-code", { code })}\n`);
    return 2;
  }
  const active = findings.find((f) => f.code === code);
  if (!active) {
    ctx.out(`${ctx.i18n.t("doctor.fix-run.not-needed", { code })}\n`);
    return 0;
  }
  if (active.fixAction === null) {
    ctx.out(`${ctx.i18n.t("doctor.fix-run.not-auto", { fix: active.fix })}\n`);
    return 1;
  }
  return (await executeAction(active, ctx)) ? 0 : 1;
}

async function runInteractiveFix(
  findings: readonly ResolvedFinding[],
  ctx: FixContext,
): Promise<number> {
  if (!ctx.stdinIsTTY) {
    ctx.err(`${ctx.i18n.t("doctor.fix-run.no-terminal")}\n`);
    return 1;
  }
  const fixable = findings.filter((f) => f.fixAction !== null);
  if (fixable.length === 0) {
    ctx.out(`${ctx.i18n.t("doctor.fix-run.nothing")}\n`);
    return 0;
  }
  let allSucceeded = true;
  for (const finding of fixable) {
    ctx.out(`\n${finding.title} (${finding.code})\n`);
    ctx.out(`  ${finding.body}\n`);
    const yes = await ctx.confirm(ctx.i18n.t("doctor.fix-run.confirm"));
    if (!yes) {
      ctx.out(`  ${ctx.i18n.t("doctor.fix-run.skipped")}\n`);
      continue;
    }
    const ok = await executeAction(finding, ctx);
    if (!ok) allSucceeded = false;
  }
  return allSucceeded ? 0 : 1;
}
