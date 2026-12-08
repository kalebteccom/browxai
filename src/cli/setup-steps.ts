// Step handlers for `browxai setup` (part 1: device, app-offer, service, command).
// See RFC 0024 sections 2.2, 4, and 9.

import { spawnSync } from "node:child_process";
import type { DoctorFacts } from "../doctor/findings-from.js";
import type { FindingsRegistry, Platform } from "../doctor/findings-registry.js";
import type { Lang } from "../i18n/locale.js";
import type { Translator } from "../i18n/translate.js";
import type { CommandLinkOutcome } from "../setup/command-link.js";
import type { writeCommandLink } from "../setup/command-link-write.js";
import type { SetupRecordUpdate } from "../setup/setup-record-merge.js";
import type { DeviceKind, SetupRecord } from "../setup/setup-record-schema.js";
import { docsUrl, REPO_URL } from "../util/docs-links.js";
import type { ClientConfigSnapshot } from "./doctor-clients.js";
import type { CommandLinkProbeParams, writeFallbackCommandLink } from "./doctor-command-link.js";
import { CURRENT_CONSENT_VERSION } from "./doctor-findings.js";
import { MACOS_SETTINGS_URLS, OFFICIAL_DOWNLOAD_URL } from "./doctor-fix.js";
import type { ClientId, ClientSystem } from "./init-clients.js";
import type { SmokeResult } from "./init-smoke.js";
import type { planUserConfig, UserConfigPlan } from "./init-user-config.js";
import { appWrapperOf, type CommandRunner } from "./macos-app.js";
import type { SetupOpts } from "./setup-args.js";
import { isBrewAvailable, isTemporaryRun, verifySignedMacosApp } from "./setup-detect.js";
import { evaluateStep, formatDoneLabel, type WizardContext } from "./setup-model.js";
import { shellProfilePath, type ProfileAppendResult } from "./setup-profile.js";
import type { SetupPrompter } from "./setup-prompt.js";
import type { ExecutableLookup } from "./short-command.js";
import type { Output } from "./ui/output.js";

const OPEN_BIN = "/usr/bin/open";
const BREW_CASK = "kalebteccom/tap/browxai";
export const LINUX_INSTALLER_URL = `${REPO_URL}/releases/latest/download/install.sh`;

export type StepOutcome = "next" | "back" | "leave" | "handoff";

/** Runs a long-running interactive command directly (no shell, no timeout, inherited stdio). */
export type InteractiveCommandRunner = (
  file: string,
  args: readonly string[],
) => { readonly status: number | null };

export const runInteractiveCommand: InteractiveCommandRunner = (file, args) => {
  const r = spawnSync(file, [...args], { stdio: "inherit" });
  return { status: r.status };
};

export interface MutableSetupState {
  record: SetupRecord | null;
  facts: DoctorFacts;
  deviceKind: DeviceKind;
  appBundle: string | undefined;
  appLauncher: string | undefined;
  choseCliOverApp: boolean;
  desktopEnabled: boolean;
  clients: ClientConfigSnapshot;
  selectedClients: ClientId[];
}

export interface ServiceProbeResult {
  readonly registered: boolean;
  readonly needsApproval: boolean;
  readonly running: boolean;
  readonly answering: boolean;
  readonly launcher?: string;
}

export interface PermissionsProbeResult {
  readonly accessibility?: boolean;
  readonly screenRecording?: "held" | "missing" | "needs-relaunch";
  readonly atspiReachable?: boolean;
}

export interface SetupRuntime {
  readonly opts: SetupOpts;
  readonly nonInteractive: boolean;
  /** True for `--json` without `--yes`: emit structured plan with zero writes. */
  readonly dryRun: boolean;
  readonly lang: Lang;
  readonly i18n: Translator;
  readonly out: Output;
  readonly prompter: SetupPrompter;
  readonly platform: NodeJS.Platform;
  readonly doctorPlatform: Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly distCli: string;
  readonly execPath: string;
  readonly launcher: string | undefined;
  readonly workspace: string | undefined;
  readonly ownRealPaths: readonly string[];
  readonly registry: FindingsRegistry;
  readonly clientSystem: ClientSystem;
  readonly run: CommandRunner;
  readonly runInteractive: InteractiveCommandRunner;
  readonly lookupBinary: ExecutableLookup;
  readonly evaluateLink: (params: CommandLinkProbeParams) => CommandLinkOutcome;
  readonly writeLink: typeof writeCommandLink;
  readonly writeFallbackLink: typeof writeFallbackCommandLink;
  readonly appendProfile: (profilePath: string, exportLine: string) => ProfileAppendResult;
  readonly runSmokeCheck: () => Promise<SmokeResult>;
  readonly probeBrowser: () => boolean;
  readonly probeMacosApp: () => string | undefined;
  readonly probeService: (appBundle: string) => Promise<ServiceProbeResult>;
  readonly probePermissions: () => Promise<PermissionsProbeResult>;
  readonly saveRecord: (patch: Omit<SetupRecordUpdate, "by" | "at">) => void;
  readonly planUser: typeof planUserConfig;
  readonly applyUser: (plan: Extract<UserConfigPlan, { kind: "add" }>) => void;
}

export function toWizardContext(rt: SetupRuntime, state: MutableSetupState): WizardContext {
  return {
    platform: rt.doctorPlatform,
    deviceKind: state.deviceKind,
    appInstalled: state.appBundle !== undefined,
    desktopEnabled: state.desktopEnabled,
    facts: state.facts,
    record: state.record,
    defaultsVersion: CURRENT_CONSENT_VERSION,
    choseCliOverApp: state.choseCliOverApp,
  };
}

/** Step: Personal computer or server (`device`). */
export async function stepDevice(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  const ctx = toWizardContext(rt, state);
  const stepState = evaluateStep("device", ctx);
  const labelFor = (kind: DeviceKind): string =>
    i18n.t(kind === "personal" ? "setup.device.personal" : "setup.device.server");

  if (rt.opts.device) {
    state.deviceKind = rt.opts.device;
    rt.saveRecord({ deviceKind: state.deviceKind });
    out.emit({ kind: "ok", text: labelFor(state.deviceKind) });
    return "next";
  }

  if (rt.nonInteractive) {
    rt.saveRecord({ deviceKind: state.deviceKind });
    out.emit({ kind: "ok", text: labelFor(state.deviceKind) });
    return "next";
  }

  if (stepState.done && state.record?.deviceKind) {
    const stamp = formatDoneLabel("device", stepState, state.record, rt.lang, i18n);
    out.emit({ kind: "ok", text: `${labelFor(state.record.deviceKind.value)} (${stamp})` });
  }

  const defaultIdx = state.deviceKind === "personal" ? 0 : 1;
  const answer = await rt.prompter.choose(
    i18n.t("setup.device.question"),
    [i18n.t("setup.device.personal"), i18n.t("setup.device.server")],
    defaultIdx,
    canBack,
  );
  if (answer.kind === "back") return "back";
  if (answer.kind === "leave") return "leave";

  state.deviceKind = answer.value === 0 ? "personal" : "server";
  rt.saveRecord({ deviceKind: state.deviceKind });
  out.emit({ kind: "ok", text: labelFor(state.deviceKind) });
  return "next";
}

/** Step: Install the Mac app (`app-offer`, macOS personal only). */
export async function stepAppOffer(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  out.emit({ kind: "note", text: i18n.t("setup.app-offer.why") });

  if (rt.nonInteractive) {
    state.choseCliOverApp = true;
    out.emit({ kind: "note", text: i18n.t("setup.app-offer.continue-cli") });
    return "next";
  }

  if (state.appBundle) {
    const choice = await rt.prompter.choose(
      i18n.t("setup.app-offer.title"),
      [i18n.t("setup.app-offer.open"), i18n.t("setup.app-offer.continue-cli")],
      0,
      canBack,
    );
    if (choice.kind === "back") return "back";
    if (choice.kind === "leave") return "leave";
    if (choice.value === 0) {
      const expectedTeam = rt.env.BROWXAI_EXPECT_TEAM_ID?.trim() || undefined;
      if (!verifySignedMacosApp(state.appBundle, { run: rt.run, expectedTeam })) {
        out.emit({ kind: "warn", text: i18n.t("doctor.install.app-signature-invalid.body") });
        state.choseCliOverApp = true;
        return "next";
      }
      rt.run(OPEN_BIN, [state.appBundle]);
      out.emit({ kind: "ok", text: i18n.t("setup.app-offer.open") });
      return "handoff";
    }
    state.choseCliOverApp = true;
    return "next";
  }

  if (isBrewAvailable({ platform: rt.platform, env: rt.env, lookup: rt.lookupBinary })) {
    const install = await rt.prompter.yesNo(
      i18n.t("setup.app-offer.install-confirm"),
      false,
      canBack,
    );
    if (install.kind === "back") return "back";
    if (install.kind === "leave") return "leave";
    if (install.value) {
      const res = rt.runInteractive("brew", ["install", "--cask", BREW_CASK]);
      if (res.status !== 0) {
        out.emit({ kind: "warn", text: i18n.t("setup.app-offer.install-failed") });
        state.choseCliOverApp = true;
        return "next";
      }
      const installed = rt.probeMacosApp();
      const expectedTeam = rt.env.BROWXAI_EXPECT_TEAM_ID?.trim() || undefined;
      if (installed && verifySignedMacosApp(installed, { run: rt.run, expectedTeam })) {
        state.appBundle = installed;
        state.facts["app.installed"] = true;
        rt.run(OPEN_BIN, [installed]);
        out.emit({ kind: "ok", text: i18n.t("setup.app-offer.open") });
        return "handoff";
      }
    }
    state.choseCliOverApp = true;
    out.emit({ kind: "note", text: i18n.t("setup.app-offer.continue-cli") });
    return "next";
  }

  const dl = await rt.prompter.yesNo(i18n.t("setup.app-offer.download-confirm"), false, canBack);
  if (dl.kind === "back") return "back";
  if (dl.kind === "leave") return "leave";
  if (dl.value) {
    out.emit({ kind: "note", text: i18n.t("setup.app-offer.download") });
    rt.run(OPEN_BIN, [OFFICIAL_DOWNLOAD_URL]);
  }
  state.choseCliOverApp = true;
  out.emit({ kind: "note", text: i18n.t("setup.app-offer.continue-cli") });
  return "next";
}

function applyServiceProbe(state: MutableSetupState, probed: ServiceProbeResult): void {
  state.facts["service.registered"] = probed.registered;
  state.facts["service.needsApproval"] = probed.needsApproval;
  state.facts["service.running"] = probed.running;
  state.facts["service.answering"] = probed.answering;
  if (probed.launcher) state.appLauncher = probed.launcher;
}

/** Step: Background server (`service`, macOS with app installed only). */
export async function stepService(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  const appBundle = state.appBundle;
  if (!appBundle) return "next";

  const isReady = (): boolean =>
    state.facts["service.registered"] === true &&
    state.facts["service.running"] === true &&
    state.facts["service.answering"] === true;

  if (isReady()) {
    out.emit({ kind: "ok", text: i18n.t("setup.service.started") });
    return "next";
  }

  if (rt.dryRun) {
    out.emit({ kind: "warn", text: i18n.t("doctor.service.not-running.body") });
    return "next";
  }

  if (!rt.nonInteractive) {
    const go = await rt.prompter.yesNo(i18n.t("setup.service.start-confirm"), true, canBack);
    if (go.kind === "back") return "back";
    if (go.kind === "leave") return "leave";
    if (!go.value) {
      rt.saveRecord({ skip: ["service"] });
      out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
      return "next";
    }
  }

  if (state.appLauncher) {
    const expectedTeam = rt.env.BROWXAI_EXPECT_TEAM_ID?.trim() || undefined;
    if (!verifySignedMacosApp(appBundle, { run: rt.run, expectedTeam })) {
      out.emit({ kind: "warn", text: i18n.t("doctor.install.app-signature-invalid.body") });
      return "next";
    }
    if (state.facts["service.registered"] !== true) {
      rt.run(state.appLauncher, ["login-item", "register"]);
    }
    rt.run(state.appLauncher, ["login-item", "start"]);
  }
  applyServiceProbe(state, await rt.probeService(appBundle));
  if (isReady()) {
    out.emit({ kind: "ok", text: i18n.t("setup.service.started") });
    return "next";
  }

  if (state.facts["service.needsApproval"] === true) {
    out.emit({ kind: "warn", text: i18n.t("setup.service.needs-approval") });
    if (!rt.nonInteractive) {
      rt.run(OPEN_BIN, [MACOS_SETTINGS_URLS.loginItems]);
      const retry = await rt.prompter.retryOrSkip(i18n.t("setup.step.retry-or-skip"), canBack);
      if (retry.kind === "back") return "back";
      if (retry.kind === "leave") return "leave";
      if (retry.value === "retry") {
        applyServiceProbe(state, await rt.probeService(appBundle));
        if (isReady()) {
          out.emit({ kind: "ok", text: i18n.t("setup.service.started") });
          return "next";
        }
      }
      rt.saveRecord({ skip: ["service"] });
    }
    return "next";
  }

  out.emit({ kind: "warn", text: i18n.t("doctor.service.not-running.body") });
  if (!rt.nonInteractive) rt.saveRecord({ skip: ["service"] });
  return "next";
}

function linkTarget(rt: SetupRuntime, state: MutableSetupState): string {
  if (state.appBundle) return appWrapperOf(state.appBundle);
  if (rt.launcher) return rt.launcher;
  return rt.distCli;
}

/** Print the documented Linux installer URL and docs link; never downloads or runs scripts. */
function printLinuxInstallerHint(rt: SetupRuntime): void {
  if (rt.doctorPlatform !== "linux") return;
  rt.out.emit({
    kind: "note",
    text: rt.i18n.t("setup.command.installer-hint", {
      url: LINUX_INSTALLER_URL,
      docs: docsUrl.gettingStartedConnect,
    }),
  });
}

/** Step: Command on your PATH (`command`). */
export async function stepCommand(
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  const { i18n, out } = rt;
  if (rt.platform === "win32") {
    out.emit({ kind: "ok", text: i18n.t("setup.command.ok") });
    return "next";
  }

  if (state.deviceKind === "server" && isTemporaryRun(rt.distCli)) {
    printLinuxInstallerHint(rt);
  }

  const target = linkTarget(rt, state);
  const { decision } = rt.evaluateLink({
    pathValue: rt.env.PATH,
    home: rt.home,
    ownRealPaths: rt.ownRealPaths,
    workspace: rt.workspace,
    bundle: state.appBundle,
  });

  if (decision.result === "alreadyLinked" || decision.result === "caskManaged") {
    state.facts["command.onPath"] = true;
    state.facts["command.shadowed"] = false;
    out.emit({ kind: "ok", text: i18n.t("setup.command.ok") });
    out.emit({ kind: "detail", text: i18n.t("detail.install", { path: target }) });
    return "next";
  }

  if (decision.result === "shadowed") {
    state.facts["command.onPath"] = false;
    state.facts["command.shadowed"] = true;
    out.emit({
      kind: "warn",
      text: i18n.t("setup.command.shadowed"),
      next: i18n.t("doctor.fix.command-shadowed"),
    });
    out.emit({ kind: "detail", text: i18n.t("detail.location", { path: decision.dir }) });
    return "next";
  }

  if (rt.dryRun) {
    if (decision.result === "noSafeDirectory") {
      out.emit({
        kind: "note",
        text: i18n.t("setup.command.paste", { line: decision.exportLine }),
      });
    } else {
      out.emit({ kind: "warn", text: i18n.t("doctor.command.not-on-path.body") });
    }
    return "next";
  }

  if (decision.result === "replace") {
    if (!rt.nonInteractive) {
      const ok = await rt.prompter.yesNo(i18n.t("setup.command.replace-confirm"), true, canBack);
      if (ok.kind === "back") return "back";
      if (ok.kind === "leave") return "leave";
      if (!ok.value) {
        rt.saveRecord({ skip: ["command"] });
        out.emit({ kind: "note", text: i18n.t("setup.step.skip") });
        return "next";
      }
    }
    const written = rt.writeLink({
      dir: decision.dir,
      target,
      replaceTarget: decision.oldTarget,
    });
    if (written.ok) {
      state.facts["command.onPath"] = true;
      state.facts["command.shadowed"] = false;
      out.emit({ kind: "ok", text: i18n.t("setup.command.ok") });
      out.emit({ kind: "note", text: i18n.t("doctor.fix-run.hash-refresh") });
    } else {
      out.emit({ kind: "warn", text: i18n.t("doctor.command.not-on-path.body") });
    }
    return "next";
  }

  if (decision.result === "link") {
    const written = rt.writeLink({ dir: decision.dir, target });
    if (written.ok) {
      state.facts["command.onPath"] = true;
      state.facts["command.shadowed"] = false;
      out.emit({ kind: "ok", text: i18n.t("setup.command.ok") });
      out.emit({ kind: "detail", text: i18n.t("detail.location", { path: written.path }) });
    } else {
      out.emit({ kind: "warn", text: i18n.t("doctor.command.not-on-path.body") });
    }
    return "next";
  }

  // `noSafeDirectory`: link into ~/.local/bin and print the export line.
  const fallback = rt.writeFallbackLink(decision.fallback, target);
  if (!fallback.ok) {
    out.emit({ kind: "warn", text: i18n.t("doctor.command.not-on-path.body") });
    return "next";
  }
  out.emit({ kind: "note", text: i18n.t("setup.command.paste", { line: decision.exportLine }) });
  if (!rt.nonInteractive && !rt.env.CI) {
    const addProfile = await rt.prompter.yesNo(
      i18n.t("setup.command.profile-offer"),
      false,
      canBack,
    );
    if (addProfile.kind === "back") return "back";
    if (addProfile.kind === "leave") return "leave";
    if (addProfile.value) {
      const profile = shellProfilePath(rt.env, rt.home);
      const appended = rt.appendProfile(profile, decision.exportLine);
      if (appended.ok) {
        out.emit({ kind: "ok", text: i18n.t("setup.command.profile-added") });
        out.emit({ kind: "detail", text: i18n.t("detail.location", { path: appended.path }) });
      }
    }
  }
  return "next";
}
