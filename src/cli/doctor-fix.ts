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

import { lstatSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import type { FindingsRegistry } from "../doctor/findings-registry.js";
import {
  MACOS_DESKTOP_HELPER_APP_REL,
  macosHelperSocketPath,
  macosHelperStopMarkerPath,
} from "../engine/index.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator, type Translator } from "../i18n/translate.js";
import { writeCommandLink, type CommandLinkWriteResult } from "../setup/command-link-write.js";
import type { CommandLinkOutcome } from "../setup/command-link.js";
import { REPO_URL } from "../util/docs-links.js";
import { formatRedactedClientPreview, promptYesNo } from "./doctor-args.js";
import {
  applyClientEntryUpdate,
  ClientConfigChangedError,
  planClientEntryUpdate,
  type ClientConfigSnapshot,
  type ClientRewritePlan,
} from "./doctor-clients.js";
export { formatRedactedClientPreview, promptYesNo } from "./doctor-args.js";
import {
  evaluateCommandLink,
  writeFallbackCommandLink,
  type CommandLinkProbeParams,
} from "./doctor-command-link.js";
import type { ResolvedFinding } from "./doctor-findings.js";
import {
  CLIENT_LABELS,
  realSystem,
  type ClientId,
  type ClientSystem,
  type ServerEntry,
} from "./init-clients.js";
import { bridgeEntry, DESKTOP_CLIENTS, initEntries } from "./init-entries.js";
import type { UserConfigIo } from "./init-user-config.js";
import { appWrapperOf, MACOS_APP_BUNDLE_ID, runCommand, type CommandRunner } from "./macos-app.js";
import { SHORT_COMMAND } from "./short-command.js";

const OPEN_BIN = "/usr/bin/open";
const LAUNCHCTL_BIN = "/bin/launchctl";
const PINNED_AGENT_LABEL = `${MACOS_APP_BUNDLE_ID}.agent`;

/** Pinned official release page opened by `open-download-page`. */
export const OFFICIAL_DOWNLOAD_URL = `${REPO_URL}/releases/latest`;

/** Pinned macOS System Settings pane URLs (never built from external input). */
export const MACOS_SETTINGS_URLS = {
  loginItems: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
} as const;

/** Closed set of CLI fix action ids from `src/doctor/findings.json`. */
export type CliFixActionId =
  | "open-download-page"
  | "command-link"
  | "service-register"
  | "open-login-items"
  | "service-start"
  | "service-restart"
  | "helper-start"
  | "helper-restart"
  | "open-accessibility-settings"
  | "open-screen-recording-settings"
  | "client-repair"
  | "client-use-bridge";

export type FixOutcome =
  | { readonly ok: true; readonly notes?: readonly string[] }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly skipped?: boolean;
      readonly friendly?: boolean;
    };

export interface FixContext {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly distCli: string;
  readonly execPath: string;
  readonly launcher?: string;
  readonly appBundle?: string;
  readonly appLauncher?: string;
  readonly workspace?: string;
  readonly ownRealPaths: readonly string[];
  readonly commandOnPath: boolean;
  readonly clients: ClientConfigSnapshot;
  readonly verbose: boolean;
  readonly stdinIsTTY: boolean;
  readonly lang: Lang;
  readonly i18n: Translator;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly run: CommandRunner;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly evaluateLink: (params: CommandLinkProbeParams) => CommandLinkOutcome;
  readonly writeLink: typeof writeCommandLink;
  readonly writeFallbackLink: typeof writeFallbackCommandLink;
  readonly clientSystem: ClientSystem;
  readonly planClient: typeof planClientEntryUpdate;
  readonly applyClient: (
    plan: Extract<ClientRewritePlan, { kind: "update" }>,
    io?: UserConfigIo,
  ) => void;
  readonly uid: () => number | undefined;
}

type FixHandler = (ctx: FixContext) => Promise<FixOutcome> | FixOutcome;

/** Verify `childPath` resolves strictly inside `basePath` (symlink-safe boundary check). */
function resolveNestedHelper(appBundle: string): string | undefined {
  let realApp: string;
  let realHelper: string;
  try {
    realApp = realpathSync(appBundle);
    realHelper = realpathSync(`${realApp}/${MACOS_DESKTOP_HELPER_APP_REL}`);
  } catch {
    return undefined;
  }
  const prefix = realApp.endsWith("/") ? realApp : `${realApp}/`;
  return realHelper.startsWith(prefix) ? realHelper : undefined;
}

function clearStopMarkerSafe(socketPath: string): boolean {
  const marker = macosHelperStopMarkerPath(socketPath);
  try {
    const st = lstatSync(marker);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    rmSync(marker, { force: true });
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function writeStopMarkerSafe(socketPath: string): boolean {
  const marker = macosHelperStopMarkerPath(socketPath);
  try {
    const st = lstatSync(marker);
    if (st.isSymbolicLink() || !st.isFile()) return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  try {
    writeFileSync(marker, "stopped\n", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function openMacosUrl(ctx: FixContext, url: string): FixOutcome {
  if (ctx.platform !== "darwin") return { ok: false, reason: "only available on macOS" };
  const r = ctx.run(OPEN_BIN, [url]);
  return r.status === 0
    ? { ok: true }
    : { ok: false, reason: r.stderr.trim() || `open exited ${r.status ?? "null"}` };
}

function linkTargetFor(ctx: FixContext): string {
  if (ctx.appBundle) return appWrapperOf(ctx.appBundle);
  if (ctx.launcher) return ctx.launcher;
  return ctx.distCli;
}

async function handleCommandLink(ctx: FixContext): Promise<FixOutcome> {
  if (ctx.platform === "win32") {
    return { ok: false, reason: "command linking is not supported on Windows" };
  }
  const target = linkTargetFor(ctx);
  const { decision } = ctx.evaluateLink({
    pathValue: ctx.env.PATH,
    home: ctx.home,
    ownRealPaths: ctx.ownRealPaths,
    workspace: ctx.workspace,
    bundle: ctx.appBundle,
  });

  if (decision.result === "alreadyLinked" || decision.result === "caskManaged") {
    return { ok: true };
  }
  if (decision.result === "shadowed") {
    return { ok: false, reason: ctx.i18n.t("doctor.fix.command-shadowed") };
  }
  if (decision.result === "replace") {
    if (!ctx.stdinIsTTY) {
      return { ok: false, reason: ctx.i18n.t("doctor.fix-run.confirm-required") };
    }
    const ok = await ctx.confirm(ctx.i18n.t("doctor.fix-run.confirm-replace"));
    if (!ok) return { ok: false, reason: ctx.i18n.t("doctor.fix-run.skipped"), skipped: true };
    const written: CommandLinkWriteResult = ctx.writeLink({
      dir: decision.dir,
      target,
      replaceTarget: decision.oldTarget,
    });
    if (!written.ok) return { ok: false, reason: `link refused (${written.refusal})` };
    return { ok: true, notes: [ctx.i18n.t("doctor.fix-run.hash-refresh")] };
  }
  if (decision.result === "noSafeDirectory") {
    const written = ctx.writeFallbackLink(decision.fallback, target);
    if (!written.ok) return { ok: false, reason: `link refused (${written.refusal})` };
    return {
      ok: true,
      notes: [ctx.i18n.t("doctor.fix-run.export-path", { line: decision.exportLine })],
    };
  }
  const written = ctx.writeLink({ dir: decision.dir, target });
  if (!written.ok) return { ok: false, reason: `link refused (${written.refusal})` };
  return { ok: true };
}

async function applyConfirmedClientUpdates(
  ctx: FixContext,
  ids: readonly ClientId[],
  entryFor: (id: ClientId) => ServerEntry,
): Promise<FixOutcome> {
  if (ids.length === 0) return { ok: true };
  if (!ctx.stdinIsTTY) {
    return { ok: false, reason: ctx.i18n.t("doctor.fix-run.confirm-required"), friendly: true };
  }
  let changed = 0;
  let refused = 0;
  let sawFileChanged = false;
  const notes: string[] = [];
  for (const id of ids) {
    const plan = ctx.planClient(id, entryFor(id), ctx.clientSystem);
    if (plan.kind === "unchanged") continue;
    if (plan.kind === "refuse") {
      refused++;
      notes.push(plan.message);
      continue;
    }
    if (ctx.verbose) ctx.out(`${formatRedactedClientPreview(plan)}\n`);
    const yes = await ctx.confirm(
      ctx.i18n.t("doctor.fix-run.confirm-write", { client: CLIENT_LABELS[id] }),
    );
    if (!yes) {
      notes.push(`${CLIENT_LABELS[id]}: ${ctx.i18n.t("doctor.fix-run.skipped")}`);
      continue;
    }
    try {
      ctx.applyClient(plan);
      changed++;
    } catch (e) {
      refused++;
      if (e instanceof ClientConfigChangedError) {
        sawFileChanged = true;
        notes.push(ctx.i18n.t("doctor.fix-run.file-changed"));
      } else {
        notes.push(e instanceof Error ? e.message : String(e));
      }
    }
  }
  if (refused > 0) {
    return {
      ok: false,
      reason: notes.join("; ") || "update refused",
      ...(sawFileChanged ? { friendly: true } : {}),
    };
  }
  if (changed === 0 && notes.length > 0) {
    return { ok: false, reason: notes.join("; "), skipped: true };
  }
  return { ok: true, notes };
}

function runHelperLaunch(ctx: FixContext, writeStopFirst: boolean): FixOutcome {
  if (ctx.platform !== "darwin" || !ctx.appBundle) {
    return { ok: false, reason: "requires the Browxai macOS app" };
  }
  const helperPath = resolveNestedHelper(ctx.appBundle);
  if (!helperPath) return { ok: false, reason: "desktop helper bundle not found inside app" };
  const socket = macosHelperSocketPath(ctx.env, ctx.home);
  if (writeStopFirst && !writeStopMarkerSafe(socket)) {
    return { ok: false, reason: "refused to update helper stop marker" };
  }
  if (!clearStopMarkerSafe(socket)) {
    return { ok: false, reason: "refused to clear unexpected stop marker" };
  }
  const r = ctx.run(OPEN_BIN, ["-g", "-a", helperPath, "--args", "serve", "--managed"]);
  return r.status === 0
    ? { ok: true }
    : { ok: false, reason: r.stderr.trim() || `helper launch exited ${r.status ?? "null"}` };
}

function runLauncherAction(ctx: FixContext, verb: "register" | "start"): FixOutcome {
  if (ctx.platform !== "darwin" || !ctx.appLauncher) {
    return { ok: false, reason: "requires the Browxai macOS app" };
  }
  const r = ctx.run(ctx.appLauncher, ["login-item", verb]);
  return r.status === 0
    ? { ok: true }
    : { ok: false, reason: r.stderr.trim() || `login-item ${verb} exited ${r.status ?? "null"}` };
}

/** Closed action dispatch table: 1:1 with `cliFixActions` in `src/doctor/findings.json`. */
export const CLI_FIX_HANDLERS: Readonly<Record<CliFixActionId, FixHandler>> = {
  "open-download-page": (ctx) => {
    if (ctx.platform === "darwin") return openMacosUrl(ctx, OFFICIAL_DOWNLOAD_URL);
    if (ctx.platform === "linux") {
      const r = ctx.run("xdg-open", [OFFICIAL_DOWNLOAD_URL]);
      return r.status === 0
        ? { ok: true }
        : { ok: false, reason: r.stderr.trim() || `xdg-open exited ${r.status ?? "null"}` };
    }
    return { ok: false, reason: `download at ${OFFICIAL_DOWNLOAD_URL}` };
  },
  "command-link": handleCommandLink,
  "service-register": (ctx) => runLauncherAction(ctx, "register"),
  "open-login-items": (ctx) => openMacosUrl(ctx, MACOS_SETTINGS_URLS.loginItems),
  "service-start": (ctx) => runLauncherAction(ctx, "start"),
  "service-restart": (ctx) => {
    if (ctx.platform !== "darwin" || !ctx.appLauncher) {
      return { ok: false, reason: "requires the Browxai macOS app" };
    }
    const uid = ctx.uid();
    if (uid === undefined) return { ok: false, reason: "cannot determine user id" };
    ctx.run(LAUNCHCTL_BIN, ["kill", "SIGTERM", `gui/${uid}/${PINNED_AGENT_LABEL}`]);
    return runLauncherAction(ctx, "start");
  },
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
      return { ok: false, reason: "requires the Browxai macOS app" };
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
