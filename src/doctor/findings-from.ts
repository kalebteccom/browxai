// Doctor findings from facts (RFC 0024 section 5.1). A fact is something a probe can
// check right now; a finding is a fact set the registry says needs a fix. This module
// is pure: probes fill `DoctorFacts`, `findingsFrom` maps them through the registry's
// detection ids, and nothing here reads the system.
//
// An absent fact means "not probed", never "false", so a surface that cannot see a
// fact (the CLI has no operator channel state, say) raises nothing for it.

import type { FindingSpec, FindingsRegistry, Platform, Surface } from "./findings-registry.js";

/** Operator channel state, as `OperatorHostState` in the app reports it. */
export type ApprovalsChannel =
  "ready" | "waiting" | "off-failed" | "off-another-instance" | "off-unsigned";

/** Every fact a detector reads. Keys follow the fact names of RFC 0024 section 2.1. */
export interface DoctorFacts {
  platform: Platform;
  "install.kind"?: "npm" | "runtime" | "app";
  "node.major"?: number;
  "install.cliBuilt"?: boolean;
  "app.installed"?: boolean;
  "app.signatureValid"?: boolean;
  "app.inApplications"?: boolean;
  "command.onPath"?: boolean;
  "command.shadowed"?: boolean;
  "service.registered"?: boolean;
  "service.needsApproval"?: boolean;
  "service.running"?: boolean;
  "service.answering"?: boolean;
  "capabilities.effective"?: readonly string[];
  "helper.running"?: boolean;
  "permission.accessibility"?: boolean;
  "permission.screenRecording"?: "held" | "missing" | "needs-relaunch";
  "approvals.channel"?: ApprovalsChannel;
  "approvals.tokenValid"?: boolean;
  "ownerAuth.available"?: boolean;
  "clients.connected"?: readonly string[];
  "clients.stale"?: readonly string[];
  "clients.ownServer"?: readonly string[];
  "consent.recordedVersion"?: number | null;
  "consent.currentVersion"?: number;
  "settings.failedClosed"?: boolean;
  "settings.savedListNarrows"?: boolean;
  "browser.available"?: boolean;
  "workspace.writable"?: boolean;
  "desktop.appsListed"?: number;
  "desktop.atspiReachable"?: boolean;
  "credentials.providerFound"?: boolean;
  /** Windows only: whether HKLM LongPathsEnabled is on. */
  "windows.longPathsEnabled"?: boolean;
  /** Windows only: whether the workspace or profile path is long or deep enough to hit MAX_PATH. */
  "windows.workspacePathLong"?: boolean;
  /** Windows only: whether the effective PowerShell execution policy blocks the npm `browxai.ps1` shim. */
  "windows.powershellBlocksScripts"?: boolean;
  /** Windows only: whether a `browxai.cmd` or `browxai.exe` sits in a PATH entry. */
  "windows.pathShimOnPath"?: boolean;
  /** Windows only: whether this process runs in an interactive desktop session. */
  "windows.interactiveSession"?: boolean;
  /** Windows only: whether the workspace or profile sits inside a OneDrive folder. */
  "windows.onedriveWorkspace"?: boolean;
  /** Windows only: whether the desktop helper is missing, blocked or unsigned. */
  "windows.defenderQuarantineHint"?: boolean;
}

/** The fact keys a golden file may name, so a typo in a fixture fails loudly. */
export const FACT_KEYS: readonly (keyof DoctorFacts)[] = [
  "platform",
  "install.kind",
  "node.major",
  "install.cliBuilt",
  "app.installed",
  "app.signatureValid",
  "app.inApplications",
  "command.onPath",
  "command.shadowed",
  "service.registered",
  "service.needsApproval",
  "service.running",
  "service.answering",
  "capabilities.effective",
  "helper.running",
  "permission.accessibility",
  "permission.screenRecording",
  "approvals.channel",
  "approvals.tokenValid",
  "ownerAuth.available",
  "clients.connected",
  "clients.stale",
  "clients.ownServer",
  "consent.recordedVersion",
  "consent.currentVersion",
  "settings.failedClosed",
  "settings.savedListNarrows",
  "browser.available",
  "workspace.writable",
  "desktop.appsListed",
  "desktop.atspiReachable",
  "credentials.providerFound",
  "windows.longPathsEnabled",
  "windows.workspacePathLong",
  "windows.powershellBlocksScripts",
  "windows.pathShimOnPath",
  "windows.interactiveSession",
  "windows.onedriveWorkspace",
  "windows.defenderQuarantineHint",
];

type Detector = (f: DoctorFacts) => boolean;

const has = (f: DoctorFacts, capability: string): boolean =>
  Array.isArray(f["capabilities.effective"]) && f["capabilities.effective"].includes(capability);
const desktopOn = (f: DoctorFacts): boolean => has(f, "native-desktop");
const nonEmpty = (list: readonly string[] | undefined): boolean =>
  Array.isArray(list) && list.length > 0;

/** Consent is pending when the running build's default set is newer than the answer
 *  on record, or there is none. Without a valid finite current version nothing was probed. */
function consentPending(f: DoctorFacts): boolean {
  const current = f["consent.currentVersion"];
  if (typeof current !== "number" || !Number.isFinite(current)) return false;
  const recorded = f["consent.recordedVersion"];
  if (typeof recorded !== "number" || !Number.isFinite(recorded)) return true;
  return recorded < current;
}

/** The closed set of detections. The registry names one per finding by id. */
export const DETECTORS: Readonly<Record<string, Detector>> = {
  "node-below-22": (f) => {
    const kind = f["install.kind"];
    const major = f["node.major"];
    return (
      typeof kind === "string" &&
      kind !== "app" &&
      typeof major === "number" &&
      Number.isFinite(major) &&
      major < 22
    );
  },
  "cli-build-missing": (f) => f["install.cliBuilt"] === false,
  "app-signature-invalid": (f) => f["app.installed"] === true && f["app.signatureValid"] === false,
  "app-outside-applications": (f) =>
    f["app.installed"] === true && f["app.inApplications"] === false,
  "command-not-on-path": (f) => f["command.onPath"] === false && f["command.shadowed"] !== true,
  "command-shadowed": (f) => f["command.shadowed"] === true,
  "service-not-registered": (f) =>
    f["service.registered"] === false && f["service.needsApproval"] !== true,
  "service-needs-approval": (f) => f["service.needsApproval"] === true,
  "service-not-running": (f) => f["service.registered"] === true && f["service.running"] === false,
  "service-not-answering": (f) => f["service.running"] === true && f["service.answering"] === false,
  "helper-not-running": (f) => desktopOn(f) && f["helper.running"] === false,
  "accessibility-missing": (f) => desktopOn(f) && f["permission.accessibility"] === false,
  "screen-recording-missing": (f) => desktopOn(f) && f["permission.screenRecording"] === "missing",
  "screen-recording-needs-relaunch": (f) =>
    desktopOn(f) && f["permission.screenRecording"] === "needs-relaunch",
  "approvals-channel-failed": (f) => f["approvals.channel"] === "off-failed",
  "approvals-another-instance": (f) => f["approvals.channel"] === "off-another-instance",
  "approvals-unsigned": (f) => f["approvals.channel"] === "off-unsigned",
  "approvals-token-invalid": (f) => f["approvals.tokenValid"] === false,
  "owner-auth-unavailable": (f) => f["ownerAuth.available"] === false,
  "clients-none": (f) =>
    Array.isArray(f["clients.connected"]) && f["clients.connected"].length === 0,
  "client-entry-stale": (f) => nonEmpty(f["clients.stale"]),
  "client-entry-own-server": (f) => f["app.installed"] === true && nonEmpty(f["clients.ownServer"]),
  "consent-missing-or-old": consentPending,
  "settings-failed-closed": (f) => f["settings.failedClosed"] === true,
  "saved-list-narrows": (f) => f["settings.savedListNarrows"] === true,
  "browser-unavailable": (f) => f["browser.available"] === false,
  "workspace-not-writable": (f) => f["workspace.writable"] === false,
  "desktop-no-apps": (f) => desktopOn(f) && f["desktop.appsListed"] === 0,
  "atspi-unreachable": (f) => desktopOn(f) && f["desktop.atspiReachable"] === false,
  "credentials-provider-missing": (f) =>
    has(f, "credentials") && f["credentials.providerFound"] === false,
  "windows-long-paths-disabled": (f) =>
    f["windows.longPathsEnabled"] === false && f["windows.workspacePathLong"] === true,
  "windows-powershell-policy-restricted": (f) => f["windows.powershellBlocksScripts"] === true,
  "windows-path-shim-missing": (f) => f["windows.pathShimOnPath"] === false,
  "windows-not-interactive-session": (f) =>
    desktopOn(f) && f["windows.interactiveSession"] === false,
  "windows-onedrive-workspace": (f) => f["windows.onedriveWorkspace"] === true,
  "windows-defender-quarantine-hint": (f) => f["windows.defenderQuarantineHint"] === true,
};

/** The findings `facts` raise on one surface, in registry order. A finding shows only
 *  on the surfaces and platforms it lists. */
export function findingsFrom(
  registry: FindingsRegistry,
  facts: DoctorFacts,
  surface: Surface,
): FindingSpec[] {
  if (typeof facts !== "object" || facts === null) return [];
  return registry.findings.filter(
    (spec) =>
      spec.surfaces.includes(surface) &&
      spec.platforms.includes(facts.platform) &&
      Object.hasOwn(DETECTORS, spec.detect) &&
      DETECTORS[spec.detect]!(facts),
  );
}
