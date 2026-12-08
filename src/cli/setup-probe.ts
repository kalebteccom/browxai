// Live machine state probing for `browxai setup`: collects doctor facts,
// installed macOS app bundle, client configs, workspace writability, and
// default device kind without writing to disk.

import { existsSync } from "node:fs";
import type { DoctorFacts } from "../doctor/findings-from.js";
import type { Lang } from "../i18n/locale.js";
import { isBundledChannel } from "../session/chromium-launch-posture.js";
import type { SetupRecordRead } from "../setup/setup-record-file.js";
import type { DeviceKind, SetupRecord } from "../setup/setup-record-schema.js";
import { resolveWorkspace } from "../util/workspace.js";
import { findInstalledChrome } from "./chrome-launch.js";
import { capabilitiesRow } from "./doctor-capabilities.js";
import type { ClientConfigSnapshot } from "./doctor-clients.js";
import { desktopChecks } from "./doctor-desktop.js";
import { chromiumCheck, configuredChannel } from "./doctor-engines.js";
import { collectDoctorState, probeCommandPath } from "./doctor-facts.js";
import { macosAppCheckDetailed } from "./doctor-macos-daemon.js";
import type { ClientSystem } from "./init-clients.js";
import { appWrapperOf, type CommandRunner } from "./macos-app.js";
import { detectDeviceKind, findInstalledMacosApp } from "./setup-detect.js";
import { realPaths, type ExecutableLookup } from "./short-command.js";

export interface LiveProbeInput {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly distCli: string;
  readonly launcher: string | undefined;
  readonly lang: Lang;
  readonly verbose: boolean;
  readonly clientSystem: ClientSystem;
  readonly readRecord: () => SetupRecordRead;
  readonly run: CommandRunner;
  readonly lookupBinary: ExecutableLookup;
}

export interface LiveProbeResult {
  readonly facts: DoctorFacts;
  readonly record: SetupRecord | null;
  readonly detectedDevice: DeviceKind;
  readonly appBundle?: string;
  readonly appLauncher?: string;
  readonly clients: ClientConfigSnapshot;
  readonly workspace?: string;
}

/** Collect current system facts for `browxai setup` (read-only). */
export async function probeLiveSetupState(opts: LiveProbeInput): Promise<LiveProbeResult> {
  const macosApp = await macosAppCheckDetailed({
    platform: opts.platform,
    env: opts.env,
    home: opts.home,
    verbose: opts.verbose,
    lang: opts.lang,
    run: opts.run,
  });
  const installedApp =
    (macosApp?.signatureValid === true ? macosApp.app : undefined) ??
    findInstalledMacosApp({
      platform: opts.platform,
      home: opts.home,
      env: opts.env,
      run: opts.run,
    });

  let workspaceWritable = false;
  let workspaceRoot: string | undefined;
  try {
    const ws = resolveWorkspace();
    workspaceRoot = ws.root;
    workspaceWritable = existsSync(ws.sub("setup-probe"));
  } catch {
    workspaceWritable = false;
  }

  const enabledCapabilities = capabilitiesRow().enabled;
  const channel = configuredChannel();
  const installedChrome = findInstalledChrome();
  const bundled = await chromiumCheck(isBundledChannel(channel));
  const browserAvailable =
    installedChrome !== undefined || (bundled.ok && bundled.enable === undefined);
  const desktopRows = await desktopChecks({
    capabilityOn: enabledCapabilities.has("native-desktop"),
    selectedEngine: "chromium",
  });

  const own = realPaths([
    opts.distCli,
    opts.launcher,
    installedApp ? appWrapperOf(installedApp) : undefined,
  ]);
  const commandPath = probeCommandPath({
    pathValue: opts.env.PATH,
    platform: opts.platform,
    own,
    lookup: opts.lookupBinary,
  });
  const installKind = installedApp ? "app" : opts.launcher ? "runtime" : "npm";
  const collected = collectDoctorState({
    platform: opts.platform,
    nodeMajor: Number(process.versions.node.split(".")[0]),
    distCliExists: existsSync(opts.distCli),
    installKind,
    macosApp,
    workspaceWritable,
    browserAvailable,
    enabledCapabilities,
    savedListNarrows: false,
    desktopRows,
    commandPath,
    env: opts.env,
    clientSystem: opts.clientSystem,
    readRecord: opts.readRecord,
    run: opts.run,
    lookupBinary: opts.lookupBinary,
  });
  if (installedApp) collected.facts["app.installed"] = true;

  const recRead = opts.readRecord();
  const record = recRead.state === "ok" ? recRead.record : null;
  const detectedDevice = detectDeviceKind({
    platform: opts.platform,
    env: opts.env,
    run: opts.run,
  });

  return {
    facts: collected.facts,
    record,
    detectedDevice,
    appBundle: installedApp,
    appLauncher: macosApp?.launcher,
    clients: collected.clients,
    workspace: workspaceRoot,
  };
}
