// Assemble `DoctorFacts` (RFC 0024 sections 2.1 and 5.1) for `browxai doctor`
// from the checks already collected plus lightweight local probes (PATH,
// client configs, setup record, credentials provider binary, launchctl state).
//
// Nothing here writes to disk or makes network calls. All probes are injectable
// so unit tests can exercise every finding and first-run state deterministically.

import { delimiter, isAbsolute, join, posix } from "node:path";
import type { DoctorFacts } from "../doctor/findings-from.js";
import type { Platform } from "../doctor/findings-registry.js";
import { desktopAppsFrom, desktopPlatformOf } from "../engine/index.js";
import {
  readSetupRecord,
  setupRecordPath,
  type SetupRecordRead,
} from "../setup/setup-record-file.js";
import type { Capability } from "../util/capabilities.js";
import { resolveCredentialsProvider } from "../util/credentials-providers.js";
import type { Check } from "./doctor.js";
import { inspectClientConfigs, type ClientConfigSnapshot } from "./doctor-clients.js";
import {
  CURRENT_CONSENT_VERSION,
  FINDING_CHECK_NAMES,
  type ResolvedFinding,
} from "./doctor-findings.js";
import type { MacosAppCheckDetail } from "./doctor-macos-daemon.js";
import type { WindowsEnvProbe } from "./doctor-windows-env.js";
import { realSystem, type ClientSystem } from "./init-clients.js";
import { MACOS_APP_BUNDLE_ID, runCommand, type CommandRunner } from "./macos-app.js";
import {
  isTransientPathEntry,
  realExecutable,
  SHORT_COMMAND,
  type ExecutableLookup,
} from "./short-command.js";

const LAUNCHCTL = "/bin/launchctl";
const PINNED_AGENT_LABEL = `${MACOS_APP_BUNDLE_ID}.agent`;

/** Map Node's `process.platform` to the findings registry's `Platform`. */
export function doctorPlatform(platform: NodeJS.Platform = process.platform): Platform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

export interface CommandPathProbe {
  /** Undefined when PATH lookup does not apply (Windows). */
  readonly onPath?: boolean;
  readonly shadowed?: boolean;
  /** Real path of the first `browxai` on PATH, when one was found. */
  readonly winningPath?: string;
}

/** Walk `PATH` once to determine `command.onPath` and `command.shadowed`. */
export function probeCommandPath(input: {
  readonly pathValue: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly own: readonly string[];
  readonly lookup?: ExecutableLookup;
}): CommandPathProbe {
  if (input.platform === "win32" || input.own.length === 0) return {};
  const lookup = input.lookup ?? realExecutable;
  for (const dir of (input.pathValue ?? "").split(":")) {
    if (dir === "" || !isAbsolute(dir) || isTransientPathEntry(dir)) continue;
    const found = lookup(posix.join(dir, SHORT_COMMAND));
    if (found !== undefined) {
      if (input.own.includes(found)) {
        return { onPath: true, shadowed: false, winningPath: found };
      }
      return { onPath: false, shadowed: true, winningPath: found };
    }
  }
  return { onPath: false, shadowed: false };
}

/** Conservatively parse `launchctl print gui/<uid>/<label>` output. Only
 *  top-level lines (single leading tab) count, matching `status-model.swift`. */
export function parseLaunchctlRunning(status: number | null, stdout: string): boolean | undefined {
  if (status === null) return undefined;
  if (status !== 0) return false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("\t") || line.startsWith("\t\t")) continue;
    const trimmed = line.trim();
    if (!trimmed.startsWith("state = ")) continue;
    const value = trimmed.slice("state = ".length).trim().toLowerCase();
    if (value === "running") return true;
    if (
      value === "not running" ||
      value === "waiting" ||
      value === "exited" ||
      value === "stopped"
    ) {
      return false;
    }
    return undefined;
  }
  return undefined;
}

function probeServiceRunning(run: CommandRunner): boolean | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const r = run(LAUNCHCTL, ["print", `gui/${uid}/${PINNED_AGENT_LABEL}`]);
  return parseLaunchctlRunning(r.status, r.stdout);
}

function binaryOnPath(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  lookup: ExecutableLookup,
): boolean {
  if (isAbsolute(binary)) return lookup(binary) !== undefined;
  const rawPath = env.PATH ?? env.Path ?? "";
  const exts = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of rawPath.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      if (lookup(join(dir, binary + ext)) !== undefined) return true;
    }
  }
  return false;
}

function credentialsProviderBinary(
  env: NodeJS.ProcessEnv,
): { provider: string; binary: string } | undefined {
  const { config } = resolveCredentialsProvider(env);
  switch (config.provider) {
    case "oathtool":
      return { provider: "oathtool", binary: env.BROWX_OATHTOOL_BIN?.trim() || "oathtool" };
    case "1password":
      return { provider: "1password", binary: env.BROWX_1PASSWORD_BIN?.trim() || "op" };
    case "bitwarden":
      return { provider: "bitwarden", binary: env.BROWX_BITWARDEN_BIN?.trim() || "bw" };
    case "lastpass":
      return { provider: "lastpass", binary: env.BROWX_LASTPASS_BIN?.trim() || "lpass" };
    case "none":
      return undefined;
  }
}

export interface CollectFactsInputs {
  readonly platform: NodeJS.Platform;
  readonly nodeMajor: number;
  readonly distCliExists: boolean;
  readonly installKind: "app" | "runtime" | "npm";
  readonly macosApp?: MacosAppCheckDetail;
  readonly workspaceWritable: boolean;
  readonly browserAvailable: boolean;
  readonly enabledCapabilities: ReadonlySet<Capability>;
  readonly savedListNarrows: boolean;
  readonly desktopRows: readonly Check[];
  readonly commandPath: CommandPathProbe;
  readonly env: NodeJS.ProcessEnv;
  readonly clientSystem?: ClientSystem;
  readonly readRecord?: () => SetupRecordRead;
  readonly run?: CommandRunner;
  readonly lookupBinary?: ExecutableLookup;
  /** Windows host facts and detail lines from `probeWindowsEnv`; absent off win32. */
  readonly windowsEnv?: WindowsEnvProbe;
}

export interface CollectedDoctorState {
  readonly facts: DoctorFacts;
  readonly completedOnce: boolean;
  readonly clients: ClientConfigSnapshot;
  readonly providerName?: string;
  readonly detailsByCode: Record<string, string[]>;
}

function applyServiceFacts(
  facts: DoctorFacts,
  macosApp: MacosAppCheckDetail | undefined,
  run: CommandRunner,
): void {
  if (!macosApp?.app) return;
  facts["app.installed"] = true;
  if (macosApp.signatureValid !== undefined) facts["app.signatureValid"] = macosApp.signatureValid;
  if (macosApp.loginAgent === "not-registered" || macosApp.loginAgent === "not-found") {
    facts["service.registered"] = false;
    facts["service.needsApproval"] = false;
  } else if (macosApp.loginAgent === "needs-approval") {
    facts["service.registered"] = false;
    facts["service.needsApproval"] = true;
  } else if (macosApp.loginAgent === "registered") {
    facts["service.registered"] = true;
    facts["service.needsApproval"] = false;
    if (macosApp.daemonReachable === true) {
      facts["service.running"] = true;
      facts["service.answering"] = true;
    } else if (macosApp.daemonReachable === false) {
      const running = probeServiceRunning(run);
      if (running !== undefined) facts["service.running"] = running;
      facts["service.answering"] = false;
    }
  }
}

function applyDesktopFacts(
  facts: DoctorFacts,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  desktopRows: readonly Check[],
): void {
  const dp = desktopPlatformOf(platform);
  if (dp) {
    try {
      facts["desktop.appsListed"] = desktopAppsFrom(env, dp).length;
    } catch {
      /* invalid env is reported by the desktop check row */
    }
  }
  for (const r of desktopRows) {
    if (r.name !== "desktop") continue;
    if (
      r.detail.includes("desktop helper is not answering") ||
      r.detail.includes("stopped by operator")
    ) {
      facts["helper.running"] = false;
    } else if (/desktop helper v\S+ answering/.test(r.detail)) {
      facts["helper.running"] = true;
    }
    if (r.detail.includes("macOS Accessibility permission granted")) {
      facts["permission.accessibility"] = true;
    } else if (r.detail.includes("macOS Accessibility permission is not granted")) {
      facts["permission.accessibility"] = false;
    }
    if (r.detail.includes("macOS Screen Recording permission granted")) {
      facts["permission.screenRecording"] = "held";
    } else if (r.detail.includes("macOS Screen Recording permission is not granted")) {
      facts["permission.screenRecording"] = "missing";
    }
    if (r.detail.includes("accessibility bus: reachable via org.a11y.Bus")) {
      facts["desktop.atspiReachable"] = true;
    } else if (r.detail.startsWith("accessibility bus:") && r.warn) {
      facts["desktop.atspiReachable"] = false;
    }
  }
}

/** Build `DoctorFacts` and supporting state for `findingsFrom(registry, facts, "cli")`. */
export function collectDoctorState(input: CollectFactsInputs): CollectedDoctorState {
  const detailsByCode: Record<string, string[]> = {};
  const readRec = input.readRecord ?? (() => readSetupRecord(setupRecordPath()));
  let recordRead: SetupRecordRead;
  try {
    recordRead = readRec();
  } catch {
    recordRead = { state: "absent" };
  }
  const completedOnce = recordRead.state === "ok" && recordRead.record.completedOnce !== undefined;
  const recordedConsent =
    recordRead.state === "ok" ? (recordRead.record.consent?.defaultsVersion ?? null) : null;

  const clientSys = input.clientSystem ?? realSystem();
  const clients = inspectClientConfigs(clientSys);

  const facts: DoctorFacts = {
    platform: doctorPlatform(input.platform),
    "install.kind": input.installKind,
    "node.major": input.nodeMajor,
    "install.cliBuilt": input.distCliExists,
    "capabilities.effective": [...input.enabledCapabilities],
    "settings.savedListNarrows": input.savedListNarrows,
    "browser.available": input.browserAvailable,
    "workspace.writable": input.workspaceWritable,
    "clients.connected": clients.connected,
    "clients.stale": clients.stale,
    "clients.ownServer": clients.ownServer,
    "consent.recordedVersion": recordedConsent,
    "consent.currentVersion": CURRENT_CONSENT_VERSION,
  };

  if (input.commandPath.onPath !== undefined) facts["command.onPath"] = input.commandPath.onPath;
  if (input.commandPath.shadowed !== undefined) {
    facts["command.shadowed"] = input.commandPath.shadowed;
  }
  if (input.commandPath.shadowed && input.commandPath.winningPath) {
    detailsByCode["command.shadowed"] = [input.commandPath.winningPath];
  }

  applyServiceFacts(facts, input.macosApp, input.run ?? runCommand);

  if (input.enabledCapabilities.has("native-desktop")) {
    applyDesktopFacts(facts, input.platform, input.env, input.desktopRows);
  }

  let providerName: string | undefined;
  if (input.enabledCapabilities.has("credentials")) {
    const spec = credentialsProviderBinary(input.env);
    if (spec) {
      providerName = spec.provider;
      facts["credentials.providerFound"] = binaryOnPath(
        spec.binary,
        input.env,
        input.platform,
        input.lookupBinary ?? realExecutable,
      );
      if (facts["credentials.providerFound"] === false) {
        detailsByCode["credentials.provider-missing"] = [`provider=${spec.provider}`];
      }
    }
  }

  if (input.windowsEnv) {
    Object.assign(facts, input.windowsEnv.facts);
    Object.assign(detailsByCode, input.windowsEnv.detailsByCode);
  }

  if (clients.stale.length > 0) {
    detailsByCode["client.entry-stale"] = clients.entries
      .filter((e) => clients.stale.includes(e.id))
      .map((e) => `${e.id}: ${e.path}`);
  }
  if (clients.ownServer.length > 0) {
    detailsByCode["client.entry-own-server"] = clients.entries
      .filter((e) => clients.ownServer.includes(e.id))
      .map((e) => `${e.id}: ${e.path}`);
  }

  return { facts, completedOnce, clients, providerName, detailsByCode };
}

/** Attach finding codes to matching failing/warning `Check` rows so each row
 *  displays its finding code at the end of its `next:` line. Returns the set of
 *  finding codes attached to existing rows. */
export function attachFindingCodes(
  checks: Check[],
  findings: readonly ResolvedFinding[],
): Set<string> {
  const attached = new Set<string>();
  for (const finding of findings) {
    const names = FINDING_CHECK_NAMES[finding.code];
    if (!names) continue;
    const match = checks.find(
      (c) => names.includes(c.name) && (!c.ok || c.warn) && c.findingCode === undefined,
    );
    if (match) {
      match.findingCode = finding.code;
      attached.add(finding.code);
    }
  }
  return attached;
}
