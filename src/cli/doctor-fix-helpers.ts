// Low-level local action helpers for `browxai doctor --fix` (RFC 0024 sections
// 5.4 and 10, Q8). Handles nested helper containment, stop-marker IO, pinned
// macOS URL opens, command-link evaluation/writes, launchctl service restarts,
// and interactively confirmed client config updates.

import { lstatSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
  MACOS_DESKTOP_HELPER_APP_REL,
  macosHelperSocketPath,
  macosHelperStopMarkerPath,
} from "../engine/index.js";
import type { Lang } from "../i18n/locale.js";
import type { Translator } from "../i18n/translate.js";
import type { CommandLinkOutcome } from "../setup/command-link.js";
import type { CommandLinkWriteResult, writeCommandLink } from "../setup/command-link-write.js";
import { REPO_URL } from "../util/docs-links.js";
import { formatRedactedClientPreview } from "./doctor-args.js";
import {
  ClientConfigChangedError,
  type ClientConfigSnapshot,
  type ClientRewritePlan,
  type planClientEntryUpdate,
} from "./doctor-clients.js";
import type { CommandLinkProbeParams, writeFallbackCommandLink } from "./doctor-command-link.js";
import {
  CLIENT_LABELS,
  type ClientId,
  type ClientSystem,
  type ServerEntry,
} from "./init-clients.js";
import type { UserConfigIo } from "./init-user-config.js";
import { appWrapperOf, MACOS_APP_BUNDLE_ID, type CommandRunner } from "./macos-app.js";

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

export type FixHandler = (ctx: FixContext) => Promise<FixOutcome> | FixOutcome;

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

export function openMacosUrl(ctx: FixContext, url: string): FixOutcome {
  if (ctx.platform !== "darwin") {
    return { ok: false, reason: "only available on macOS", friendly: true };
  }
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

export async function handleCommandLink(ctx: FixContext): Promise<FixOutcome> {
  if (ctx.platform === "win32") {
    return { ok: false, reason: "command linking is not supported on Windows", friendly: true };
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
    return { ok: false, reason: ctx.i18n.t("doctor.fix.command-shadowed"), friendly: true };
  }
  if (decision.result === "replace") {
    if (!ctx.stdinIsTTY) {
      return { ok: false, reason: ctx.i18n.t("doctor.fix-run.confirm-required"), friendly: true };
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

export async function applyConfirmedClientUpdates(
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

export function runHelperLaunch(ctx: FixContext, writeStopFirst: boolean): FixOutcome {
  if (ctx.platform !== "darwin" || !ctx.appBundle) {
    return { ok: false, reason: "requires the Browxai macOS app", friendly: true };
  }
  const helperPath = resolveNestedHelper(ctx.appBundle);
  if (!helperPath) {
    return { ok: false, reason: "desktop helper bundle not found inside app", friendly: true };
  }
  const socket = macosHelperSocketPath(ctx.env, ctx.home);
  if (writeStopFirst && !writeStopMarkerSafe(socket)) {
    return { ok: false, reason: "refused to update helper stop marker", friendly: true };
  }
  if (!clearStopMarkerSafe(socket)) {
    return { ok: false, reason: "refused to clear unexpected stop marker", friendly: true };
  }
  const r = ctx.run(OPEN_BIN, ["-g", "-a", helperPath, "--args", "serve", "--managed"]);
  return r.status === 0
    ? { ok: true }
    : { ok: false, reason: r.stderr.trim() || `helper launch exited ${r.status ?? "null"}` };
}

export function runLauncherAction(ctx: FixContext, verb: "register" | "start"): FixOutcome {
  if (ctx.platform !== "darwin" || !ctx.appLauncher) {
    return { ok: false, reason: "requires the Browxai macOS app", friendly: true };
  }
  const r = ctx.run(ctx.appLauncher, ["login-item", verb]);
  return r.status === 0
    ? { ok: true }
    : { ok: false, reason: r.stderr.trim() || `login-item ${verb} exited ${r.status ?? "null"}` };
}

export function restartMacosService(ctx: FixContext): FixOutcome {
  if (ctx.platform !== "darwin" || !ctx.appLauncher) {
    return { ok: false, reason: "requires the Browxai macOS app", friendly: true };
  }
  const uid = ctx.uid();
  if (uid === undefined) {
    return { ok: false, reason: "cannot determine user id", friendly: true };
  }
  ctx.run(LAUNCHCTL_BIN, ["kill", "SIGTERM", `gui/${uid}/${PINNED_AGENT_LABEL}`]);
  return runLauncherAction(ctx, "start");
}
