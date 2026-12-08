// Pure resolution of doctor findings (RFC 0024 section 5.4) from the shared
// findings registry into localized display objects and the `--json` `findings`
// array. Nothing here touches the filesystem or spawns processes.

import type { FindingSpec, Severity, SetupStep } from "../doctor/findings-registry.js";
import type { MessageKey } from "../i18n/catalog-en.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator, type Translator } from "../i18n/translate.js";
import { SHORT_COMMAND } from "./short-command.js";

/** Current default capability set version for first-run consent tracking. */
export const CURRENT_CONSENT_VERSION = 1;

/** Shape of each entry in `browxai doctor --json`'s `findings` array. */
export interface DoctorFindingJson {
  readonly code: string;
  readonly severity: Severity;
  readonly area: string;
  readonly title: string;
  readonly fix: string;
}

/** A matched finding with localized copy and its closed CLI action id (if any). */
export interface ResolvedFinding {
  readonly spec: FindingSpec;
  readonly code: string;
  readonly area: string;
  readonly severity: Severity;
  readonly step: SetupStep | null;
  readonly title: string;
  readonly body: string;
  readonly fix: string;
  /** Closed action id from `cliFixActions` when `doctor --fix` can run it, else null. */
  readonly fixAction: string | null;
  /** Extra details shown only under `--verbose`. */
  readonly verboseDetails?: readonly string[];
}

export interface ResolveFindingsParams {
  /** Provider name for `doctor.fix.install-credentials-provider`. */
  readonly provider?: string;
  /** Optional verbose detail lines keyed by finding code. */
  readonly detailsByCode?: Readonly<Record<string, readonly string[]>>;
}

/** Format a finding's CLI fix entry in the selected language. */
export function formatCliFix(
  spec: FindingSpec,
  i18n: Translator,
  params?: ResolveFindingsParams,
): string {
  const fix = spec.fix.cli;
  if (fix === null) return "";
  if ("action" in fix) return `${SHORT_COMMAND} doctor --fix ${spec.code}`;
  if ("command" in fix) return `${SHORT_COMMAND} ${fix.command.join(" ")}`;
  const provider = params?.provider?.trim() || "password manager";
  return i18n.t(fix.instruction as MessageKey, { provider });
}

/** Resolve matched `FindingSpec` entries into localized `ResolvedFinding` values. */
export function resolveFindings(
  specs: readonly FindingSpec[],
  lang: Lang = DEFAULT_LANG,
  params?: ResolveFindingsParams,
): ResolvedFinding[] {
  const i18n = createTranslator(lang);
  return specs.map((spec) => ({
    spec,
    code: spec.code,
    area: spec.area,
    severity: spec.severity,
    step: spec.step,
    title: i18n.t(spec.text.title as MessageKey),
    body: i18n.t(spec.text.body as MessageKey),
    fix: formatCliFix(spec, i18n, params),
    fixAction: spec.fix.cli !== null && "action" in spec.fix.cli ? spec.fix.cli.action : null,
    ...(params?.detailsByCode?.[spec.code]?.length
      ? { verboseDetails: params.detailsByCode[spec.code] }
      : {}),
  }));
}

/** Project resolved findings into the public `--json` `findings` schema. */
export function findingsToJson(findings: readonly ResolvedFinding[]): DoctorFindingJson[] {
  return findings.map((f) => ({
    code: f.code,
    severity: f.severity,
    area: f.area,
    title: f.title,
    fix: f.fix,
  }));
}

/** True when a finding softens to first-run voice before setup completes once.
 *  Findings with `step === null` never soften: they represent real failures. */
export function isFirstRunSoftened(
  finding: Pick<ResolvedFinding, "step">,
  completedOnce: boolean,
): boolean {
  return !completedOnce && finding.step !== null;
}

/** True when `browxai doctor` should print the pre-setup lead line. */
export function shouldShowPreSetupLead(
  findings: readonly Pick<ResolvedFinding, "step">[],
  completedOnce: boolean,
): boolean {
  return !completedOnce && findings.some((f) => f.step !== null);
}

/** Map a finding code to the existing doctor `Check.name` values it corresponds to.
 *  Codes absent from this map have no pre-existing check row and render as their
 *  own finding row in the summary. */
export const FINDING_CHECK_NAMES: Readonly<Record<string, readonly string[]>> = {
  "install.node-too-old": ["node"],
  "install.incomplete": ["build"],
  "install.app-signature-invalid": ["macos-app"],
  "service.not-registered": ["macos-app"],
  "service.needs-approval": ["macos-app"],
  "service.not-running": ["macos-app"],
  "service.not-answering": ["macos-app"],
  "helper.not-running": ["desktop"],
  "permission.accessibility-missing": ["desktop"],
  "permission.screen-recording-missing": ["desktop"],
  "permission.screen-recording-relaunch": ["desktop"],
  "settings.saved-list-narrows": ["capabilities-saved"],
  "browser.unavailable": ["chrome", "chromium"],
  "workspace.not-writable": ["workspace"],
  "desktop.no-apps-listed": ["desktop"],
  "desktop.linux-atspi-off": ["desktop"],
};

/** Priority order for sorting findings in doctor output: blocking, attention, info. */
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  blocking: 0,
  attention: 1,
  info: 2,
};
