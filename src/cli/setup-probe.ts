// Live machine state probing for `browxai setup`: collects doctor facts,
// verified macOS app bundle, client configs, workspace writability, and
// default device kind. Under `dryRun` (`--json` without `--yes`), performs
// zero directory creation or filesystem writes.

import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import { detectDeviceKind, findInstalledMacosApp, verifySignedMacosApp } from "./setup-detect.js";
import { realPaths, type ExecutableLookup } from "./short-command.js";

export interface LiveProbeInput {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly distCli: string;
  readonly launcher: string | undefined;
  readonly lang: Lang;
  readonly verbose: boolean;
  /** When true (`--json` without `--yes`), never calls `mkdirSync` or creates dirs. */
  readonly dryRun?: boolean;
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

/**
 * Strictly read-only workspace writability probe (zero `mkdirSync`): resolves
 * the workspace path and walks up to the nearest existing ancestor directory,
 * checking `W_OK` on it.
 */
export function probeWorkspaceReadOnly(
  env: NodeJS.ProcessEnv,
  home: string,
): { readonly root: string; readonly writable: boolean } {
  const raw = env.BROWX_WORKSPACE?.trim();
  const root = raw ? resolve(raw.replace(/^~(?=$|\/)/, home)) : join(home, ".browxai");
  let current = root;
  // cap: walks up path segments until an existing directory or filesystem root.
  for (;;) {
    try {
      const st = statSync(current);
      if (!st.isDirectory()) return { root, writable: false };
      accessSync(current, fsConstants.W_OK);
      return { root, writable: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        return { root, writable: false };
      }
      const parent = dirname(current);
      if (parent === current) return { root, writable: false };
      current = parent;
    }
  }
}

/** Collect current system facts for `browxai setup`. */
export async function probeLiveSetupState(opts: LiveProbeInput): Promise<LiveProbeResult> {
  const macosApp = await macosAppCheckDetailed({
    platform: opts.platform,
    env: opts.env,
    home: opts.home,
    verbose: opts.verbose,
    lang: opts.lang,
    run: opts.run,
  });
  const expectedTeam = opts.env.BROWXAI_EXPECT_TEAM_ID?.trim() || undefined;
  const verifiedRunning =
    macosApp?.app && verifySignedMacosApp(macosApp.app, { run: opts.run, expectedTeam })
      ? macosApp.app
      : undefined;
  const installedApp =
    verifiedRunning ??
    findInstalledMacosApp({
      platform: opts.platform,
      home: opts.home,
      env: opts.env,
      run: opts.run,
    });

  let workspaceWritable = false;
  let workspaceRoot: string | undefined;
  if (opts.dryRun) {
    const probed = probeWorkspaceReadOnly(opts.env, opts.home);
    workspaceRoot = probed.root;
    workspaceWritable = probed.writable;
  } else {
    try {
      const ws = resolveWorkspace(opts.env);
      workspaceRoot = ws.root;
      workspaceWritable = existsSync(ws.sub("setup-probe"));
    } catch {
      workspaceWritable = false;
    }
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
    macosApp: verifiedRunning ? macosApp : undefined,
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
    appLauncher: verifiedRunning ? macosApp?.launcher : undefined,
    clients: collected.clients,
    workspace: workspaceRoot,
  };
}
