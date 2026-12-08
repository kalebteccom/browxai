// `browxai setup` (RFC 0024 sections 2, 4, 6, 9, and 10).
//
// Interactive and non-interactive first-run wizard over the shared setup record
// and the doctor's fact model. Supports Back (keeping unapplied draft choices),
// Leave (saving position and printing how to continue), Resume (picking up at
// the first pending step from reality), `--yes`, `--json` (one JSON event per
// line, zero interactive prompts), `--lang`, personal vs server detection, and
// macOS app offer + handoff.

import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DoctorFacts } from "../doctor/findings-from.js";
import { loadFindingsRegistry } from "../doctor/findings-registry.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { writeCommandLink } from "../setup/command-link-write.js";
import {
  readSetupRecord,
  setupRecordPath,
  writeSetupRecord,
  type SetupRecordRead,
} from "../setup/setup-record-file.js";
import {
  draftChoices,
  mergeSetupRecord,
  type SetupRecordUpdate,
} from "../setup/setup-record-merge.js";
import { setupStamp, type DeviceKind, type SetupRecord } from "../setup/setup-record-schema.js";
import { setLogThreshold } from "../util/logging.js";
import { PACKAGE_VERSION } from "../util/version.js";
import { findInstalledChrome } from "./chrome-launch.js";
import { resolveCliLang } from "./cli-lang.js";
import type { ClientConfigSnapshot } from "./doctor-clients.js";
import { evaluateCommandLink, writeFallbackCommandLink } from "./doctor-command-link.js";
import { doctorPlatform } from "./doctor-facts.js";
import { CURRENT_CONSENT_VERSION } from "./doctor-findings.js";
import { macosAppCheckDetailed } from "./doctor-macos-daemon.js";
import { realSystem, type ClientId, type ClientSystem } from "./init-clients.js";
import { runSmoke, smokeChannel, type SmokeResult } from "./init-smoke.js";
import { applyUserConfig, planUserConfig } from "./init-user-config.js";
import { appWrapperOf, runCommand, type CommandRunner } from "./macos-app.js";
import { runtimeLauncherFor } from "./runtime-layout.js";
import { parseSetupArgs, SETUP_USAGE } from "./setup-args.js";
import { detectDeviceKind, findInstalledMacosApp } from "./setup-detect.js";
import {
  applicableSteps,
  buildCliDraft,
  computeResumePoint,
  openRequiredSteps,
  stepTitleKey,
  type WizardStepId,
} from "./setup-model.js";
import { probeLiveSetupState } from "./setup-probe.js";
import { appendToShellProfile } from "./setup-profile.js";
import { createReadlinePrompter, type SetupPrompter } from "./setup-prompt.js";
import {
  runInteractiveCommand,
  stepAppOffer,
  stepCommand,
  stepDevice,
  stepService,
  toWizardContext,
  type InteractiveCommandRunner,
  type MutableSetupState,
  type PermissionsProbeResult,
  type ServiceProbeResult,
  type SetupRuntime,
  type StepOutcome,
} from "./setup-steps.js";
import {
  stepBrowser,
  stepCheck,
  stepClients,
  stepConsent,
  stepPermissions,
} from "./setup-steps-extra.js";
import {
  realExecutable,
  realPaths,
  SHORT_COMMAND,
  type ExecutableLookup,
} from "./short-command.js";
import { createOutput, logThresholdFor, type OutputStream } from "./ui/output.js";

export { parseSetupArgs, SETUP_USAGE, type SetupOpts } from "./setup-args.js";

export interface SetupSnapshot {
  readonly facts: DoctorFacts;
  readonly record?: SetupRecord | null;
  readonly detectedDevice?: DeviceKind;
  readonly appBundle?: string;
  readonly appLauncher?: string;
  readonly clients?: ClientConfigSnapshot;
  readonly workspace?: string;
  readonly distCli?: string;
  readonly launcher?: string;
}

export interface SetupDeps {
  readonly lang?: Lang;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly version?: string;
  readonly stdinIsTTY?: boolean;
  readonly stderrIsTTY?: boolean;
  readonly stdout?: OutputStream;
  readonly stderr?: OutputStream;
  readonly prompter?: SetupPrompter;
  readonly now?: () => Date;
  readonly readRecord?: () => SetupRecordRead;
  readonly writeRecord?: (update: SetupRecordUpdate) => SetupRecord;
  readonly clientSystem?: ClientSystem;
  readonly runCommand?: CommandRunner;
  readonly runInteractive?: InteractiveCommandRunner;
  readonly lookupBinary?: ExecutableLookup;
  readonly evaluateLink?: SetupRuntime["evaluateLink"];
  readonly writeLink?: typeof writeCommandLink;
  readonly writeFallbackLink?: typeof writeFallbackCommandLink;
  readonly appendProfile?: SetupRuntime["appendProfile"];
  readonly runSmokeCheck?: () => Promise<SmokeResult>;
  readonly probeBrowser?: () => boolean;
  readonly probeMacosApp?: () => string | undefined;
  readonly probeService?: (appBundle: string) => Promise<ServiceProbeResult>;
  readonly probePermissions?: () => Promise<PermissionsProbeResult>;
  readonly planUser?: typeof planUserConfig;
  readonly applyUser?: SetupRuntime["applyUser"];
  readonly snapshot?: SetupSnapshot;
}

async function runStep(
  step: WizardStepId,
  rt: SetupRuntime,
  state: MutableSetupState,
  canBack: boolean,
): Promise<StepOutcome> {
  switch (step) {
    case "device":
      return stepDevice(rt, state, canBack);
    case "app-offer":
      return stepAppOffer(rt, state, canBack);
    case "service":
      return stepService(rt, state, canBack);
    case "command":
      return stepCommand(rt, state, canBack);
    case "browser":
      return stepBrowser(rt, state, canBack);
    case "clients":
      return stepClients(rt, state, canBack);
    case "consent":
      return stepConsent(rt, state, canBack);
    case "permissions":
      return stepPermissions(rt, state, canBack);
    case "check":
      return stepCheck(rt, state);
  }
}

/** Run the `browxai setup` CLI wizard. */
export async function runSetup(
  args: readonly string[] = [],
  deps: SetupDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const opts = parseSetupArgs(args);
  if (!opts) {
    stderr.write(SETUP_USAGE);
    return 2;
  }

  const platform = deps.platform ?? process.platform;
  const env: NodeJS.ProcessEnv = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const recordPath = setupRecordPath({ platform, env, home });
  const readRec = deps.readRecord ?? (() => readSetupRecord(recordPath));
  const lang =
    opts.lang !== undefined
      ? resolveCliLang({ flag: opts.lang, env, readRecord: readRec }).lang
      : (deps.lang ?? DEFAULT_LANG);
  const i18n = createTranslator(lang);
  const stdinIsTTY = deps.stdinIsTTY ?? process.stdin.isTTY === true;
  const nonInteractive = opts.yes || opts.json;
  const dryRun = opts.json && !opts.yes;

  if (!nonInteractive && !stdinIsTTY) {
    stderr.write(`${i18n.t("setup.no-terminal", { command: `${SHORT_COMMAND} setup` })}\n`);
    return 2;
  }

  setLogThreshold(
    logThresholdFor({
      interactive: !opts.json,
      stderrIsTTY: deps.stderrIsTTY ?? process.stderr.isTTY === true,
      verbose: opts.verbose,
    }),
  );

  const out = createOutput({ stdout, env, json: opts.json, verbose: opts.verbose, lang });
  out.banner(deps.version ?? PACKAGE_VERSION);
  out.emit({ kind: "note", text: i18n.t("setup.welcome.language") });
  if (!nonInteractive) out.emit({ kind: "note", text: i18n.t("setup.nav.hint") });

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const distCli = deps.snapshot?.distCli ?? resolve(__dirname, "../cli.js");
  const launcher = deps.snapshot?.launcher ?? runtimeLauncherFor(distCli, env);
  const clientSystem = deps.clientSystem ?? realSystem();
  const run = deps.runCommand ?? runCommand;
  const lookupBinary = deps.lookupBinary ?? realExecutable;
  const now = deps.now ?? (() => new Date());

  const initial = deps.snapshot
    ? {
        facts: { ...deps.snapshot.facts },
        record:
          deps.snapshot.record !== undefined
            ? deps.snapshot.record
            : (() => {
                const r = readRec();
                return r.state === "ok" ? r.record : null;
              })(),
        detectedDevice: deps.snapshot.detectedDevice ?? detectDeviceKind({ platform, env, run }),
        appBundle: deps.snapshot.appBundle,
        appLauncher: deps.snapshot.appLauncher,
        clients: deps.snapshot.clients ?? { connected: [], stale: [], ownServer: [], entries: [] },
        workspace: deps.snapshot.workspace,
      }
    : await probeLiveSetupState({
        platform,
        env,
        home,
        distCli,
        launcher,
        lang,
        verbose: opts.verbose,
        dryRun,
        clientSystem,
        readRecord: readRec,
        run,
        lookupBinary,
      });

  const existingDraft = draftChoices(initial.record, "cli", CURRENT_CONSENT_VERSION);
  const desktopEnabled =
    initial.facts["capabilities.effective"]?.includes("native-desktop") ?? false;
  const state: MutableSetupState = {
    record: initial.record,
    facts: initial.facts,
    deviceKind:
      opts.device ??
      initial.record?.deviceKind?.value ??
      existingDraft?.deviceKind ??
      initial.detectedDevice,
    appBundle: initial.appBundle,
    appLauncher: initial.appLauncher,
    choseCliOverApp: false,
    desktopEnabled,
    clients: initial.clients,
    selectedClients: [...((existingDraft?.selectedClients ?? []) as ClientId[])],
  };

  let writeWarned = false;
  const writeRec =
    deps.writeRecord ??
    ((update: SetupRecordUpdate) => writeSetupRecord(recordPath, update, now()));
  const saveRecord = (patch: Omit<SetupRecordUpdate, "by" | "at">): void => {
    const update: SetupRecordUpdate = { by: "cli", at: setupStamp(now()), ...patch };
    if (dryRun) {
      state.record = mergeSetupRecord(state.record, update);
      return;
    }
    try {
      state.record = writeRec(update);
    } catch (e) {
      state.record = mergeSetupRecord(state.record, update);
      if (!writeWarned) {
        writeWarned = true;
        out.emit({ kind: "warn", text: i18n.t("setup.record.write-failed") });
        out.emit({ kind: "detail", text: e instanceof Error ? e.message : String(e) });
      }
    }
  };

  if (opts.lang !== undefined) {
    saveRecord({ language: lang });
  }

  const prompter =
    deps.prompter ?? createReadlinePrompter({ input: process.stdin, output: process.stdout, i18n });
  const ownRealPaths = realPaths([
    distCli,
    launcher,
    state.appBundle ? appWrapperOf(state.appBundle) : undefined,
  ]);
  const rt: SetupRuntime = {
    opts,
    nonInteractive,
    dryRun,
    lang,
    i18n,
    out,
    prompter,
    platform,
    doctorPlatform: doctorPlatform(platform),
    env,
    home,
    distCli,
    execPath: process.execPath,
    launcher,
    workspace: initial.workspace,
    ownRealPaths,
    registry: loadFindingsRegistry(),
    clientSystem,
    run,
    runInteractive: deps.runInteractive ?? runInteractiveCommand,
    lookupBinary,
    evaluateLink: deps.evaluateLink ?? evaluateCommandLink,
    writeLink: deps.writeLink ?? writeCommandLink,
    writeFallbackLink: deps.writeFallbackLink ?? writeFallbackCommandLink,
    appendProfile: deps.appendProfile ?? appendToShellProfile,
    runSmokeCheck:
      deps.runSmokeCheck ??
      (() => {
        const ch = smokeChannel(env, findInstalledChrome);
        return runSmoke({ distCli, channel: ch.channel, lang, verbose: opts.verbose });
      }),
    probeBrowser: deps.probeBrowser ?? (() => findInstalledChrome() !== undefined),
    probeMacosApp:
      deps.probeMacosApp ?? (() => findInstalledMacosApp({ platform, home, env, run })),
    probeService:
      deps.probeService ??
      (async (bundle) => {
        const detail = await macosAppCheckDetailed({ platform, env, home, lang, run });
        return {
          registered: detail?.loginAgent === "registered",
          needsApproval: detail?.loginAgent === "needs-approval",
          running: detail?.daemonReachable === true,
          answering: detail?.daemonReachable === true,
          launcher: detail?.launcher ?? (bundle ? state.appLauncher : undefined),
        };
      }),
    probePermissions:
      deps.probePermissions ??
      (() =>
        Promise.resolve({
          accessibility: state.facts["permission.accessibility"],
          screenRecording: state.facts["permission.screenRecording"],
          atspiReachable: state.facts["desktop.atspiReachable"],
        })),
    saveRecord,
    planUser: deps.planUser ?? planUserConfig,
    applyUser: deps.applyUser ?? applyUserConfig,
  };

  let steps = applicableSteps(toWizardContext(rt, state));
  const resume = computeResumePoint(steps, toWizardContext(rt, state));
  let index = resume.startIndex;
  if (resume.resumedFromDone > 0) {
    out.emit({
      kind: "note",
      text: i18n.t("setup.resumed", { step: index + 1, last: resume.resumedFromDone }),
    });
  }

  while (index < steps.length) {
    const step = steps[index]!;
    out.emit({
      kind: "step",
      index: index + 1,
      total: steps.length,
      title: i18n.t(stepTitleKey(step)),
    });
    const outcome = await runStep(step, rt, state, index > 0);
    if (outcome === "handoff") return 0;
    if (outcome === "leave") {
      saveRecord({
        draft: buildCliDraft(step, {
          deviceKind: state.deviceKind,
          selectedClients: state.selectedClients,
          desktopApps: state.desktopEnabled,
        }),
      });
      out.emit({
        kind: "note",
        text: i18n.t("setup.paused", { command: `${SHORT_COMMAND} setup` }),
      });
      return 0;
    }
    if (outcome === "back") {
      if (index > 0) {
        const prev = steps[index - 1]!;
        saveRecord({
          draft: buildCliDraft(prev, {
            deviceKind: state.deviceKind,
            selectedClients: state.selectedClients,
            desktopApps: state.desktopEnabled,
          }),
        });
        index--;
      }
      continue;
    }
    const updated = applicableSteps(toWizardContext(rt, state));
    const currentPos = updated.indexOf(step);
    steps = updated;
    index = currentPos >= 0 ? currentPos + 1 : index + 1;
  }

  const open = openRequiredSteps(steps, toWizardContext(rt, state));
  out.emit({ kind: "note", text: i18n.t("setup.done.title") });
  if (open.length === 0) {
    saveRecord({ completedOnce: true, draft: null });
    out.emit({ kind: "ok", text: i18n.t("setup.done.all-set") });
  } else {
    saveRecord({
      draft: buildCliDraft(open[0]!, {
        deviceKind: state.deviceKind,
        selectedClients: state.selectedClients,
        desktopApps: state.desktopEnabled,
      }),
    });
    out.emit({ kind: "warn", text: i18n.t("setup.done.almost") });
    for (const missing of open) {
      out.emit({ kind: "note", text: i18n.t(stepTitleKey(missing)) });
    }
  }

  out.emit({ kind: "note", text: i18n.t("setup.done.next") });
  const nextCommands = [
    `${SHORT_COMMAND} doctor`,
    `${SHORT_COMMAND} init <dir>`,
    `${SHORT_COMMAND} chrome start`,
  ];
  for (const cmd of nextCommands) out.emit({ kind: "note", text: cmd });
  if (dryRun) return 0;
  return open.length === 0 ? 0 : 1;
}
