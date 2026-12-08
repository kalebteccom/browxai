// Pure state machine for `browxai setup` (RFC 0024 sections 2.2, 2.3, 2.4, 4).
// Decides which steps apply, whether each step is done from reality and the
// shared setup record, where resume opens, what stays open at Done, and how
// completed steps describe their source. Zero I/O or process side effects.

import type { DoctorFacts } from "../doctor/findings-from.js";
import type { Platform } from "../doctor/findings-registry.js";
import type { MessageKey } from "../i18n/catalog-en.js";
import type { Lang } from "../i18n/locale.js";
import type { Translator } from "../i18n/translate.js";
import { setupStepState, type StepState } from "../setup/setup-record-merge.js";
import type { DeviceKind, SetupDraft, SetupRecord } from "../setup/setup-record-schema.js";

/** The numbered steps of the CLI wizard, in canonical order. `welcome` prints
 *  before step 1 and `done` prints after the last step. */
export type WizardStepId =
  | "device"
  | "app-offer"
  | "service"
  | "command"
  | "browser"
  | "clients"
  | "consent"
  | "permissions"
  | "check";

export interface WizardContext {
  readonly platform: Platform;
  readonly deviceKind: DeviceKind;
  readonly appInstalled: boolean;
  readonly desktopEnabled: boolean;
  readonly facts: DoctorFacts;
  readonly record: SetupRecord | null;
  readonly defaultsVersion: number;
  readonly choseCliOverApp: boolean;
  readonly hasBlockingFinding?: boolean;
}

const STEP_TITLE_KEYS: Readonly<Record<WizardStepId, MessageKey>> = {
  device: "setup.device.title",
  "app-offer": "setup.app-offer.title",
  service: "setup.service.title",
  command: "setup.command.title",
  browser: "setup.browser.title",
  clients: "setup.clients.title",
  consent: "setup.consent.title",
  permissions: "setup.permissions.title",
  check: "setup.check.title",
};

/** Catalog key for a wizard step's display title. */
export function stepTitleKey(step: WizardStepId): MessageKey {
  return STEP_TITLE_KEYS[step];
}

/** Ordered steps that apply on this machine right now, with no gaps. */
export function applicableSteps(
  ctx: Pick<WizardContext, "platform" | "deviceKind" | "appInstalled" | "desktopEnabled">,
): WizardStepId[] {
  const steps: WizardStepId[] = ["device"];
  if (ctx.platform === "macos" && ctx.deviceKind === "personal") steps.push("app-offer");
  if (ctx.platform === "macos" && ctx.appInstalled) steps.push("service");
  steps.push("command", "browser", "clients", "consent");
  if (ctx.desktopEnabled && (ctx.platform === "macos" || ctx.platform === "linux")) {
    steps.push("permissions");
  }
  steps.push("check");
  return steps;
}

/** Whether `step` must be done before Done shows "You're all set" and sets `completedOnce`. */
export function isStepRequired(step: WizardStepId): boolean {
  switch (step) {
    case "device":
    case "service":
    case "command":
    case "browser":
    case "consent":
    case "permissions":
      return true;
    case "app-offer":
    case "clients":
    case "check":
      return false;
  }
}

/** Fact-backed completion for one step, computed purely from current reality. */
export function stepFactsDone(step: WizardStepId, ctx: WizardContext): boolean {
  switch (step) {
    case "device":
    case "consent":
      return false; // person-only steps read the setup record
    case "app-offer":
      return ctx.appInstalled || ctx.choseCliOverApp;
    case "service":
      return (
        ctx.facts["service.registered"] === true &&
        ctx.facts["service.running"] === true &&
        ctx.facts["service.answering"] === true
      );
    case "command":
      return ctx.platform === "windows"
        ? ctx.facts["command.onPath"] !== false
        : ctx.facts["command.onPath"] === true;
    case "browser":
      return ctx.facts["browser.available"] === true;
    case "clients":
      return (ctx.facts["clients.connected"]?.length ?? 0) > 0;
    case "permissions":
      if (ctx.platform === "macos") {
        return (
          ctx.facts["permission.accessibility"] === true &&
          ctx.facts["permission.screenRecording"] === "held"
        );
      }
      if (ctx.platform === "linux") return ctx.facts["desktop.atspiReachable"] === true;
      return true;
    case "check":
      return ctx.hasBlockingFinding !== true;
  }
}

/** Combined step state using reality for fact-backed steps and the shared
 *  record for person-only steps. */
export function evaluateStep(step: WizardStepId, ctx: WizardContext): StepState {
  return setupStepState(step, {
    record: ctx.record,
    defaultsVersion: ctx.defaultsVersion,
    factsDone: stepFactsDone(step, ctx),
  });
}

export interface ResumePoint {
  readonly startIndex: number;
  /** Number of leading steps already done when resuming past step 1, else 0. */
  readonly resumedFromDone: number;
}

/**
 * Pick the starting step index on entry:
 * - First non-check step that is neither done nor skipped;
 * - If all are done or skipped, the first required step that is still undone;
 * - If every step is already done, open at step 1 (index 0) for review so the
 *   person sees "Done" / "Done in the Browxai app" across the steps.
 */
export function computeResumePoint(
  steps: readonly WizardStepId[],
  ctx: WizardContext,
): ResumePoint {
  const actionable = steps.filter((s) => s !== "check");
  const firstPending = actionable.findIndex((step) => {
    const state = evaluateStep(step, ctx);
    return !state.done && !state.skipped;
  });
  if (firstPending >= 0) {
    return { startIndex: firstPending, resumedFromDone: firstPending };
  }
  const firstOpenRequired = actionable.findIndex(
    (step) => isStepRequired(step) && !evaluateStep(step, ctx).done,
  );
  if (firstOpenRequired >= 0) {
    return { startIndex: firstOpenRequired, resumedFromDone: firstOpenRequired };
  }
  return { startIndex: 0, resumedFromDone: 0 };
}

/** Applicable required steps that are still not done by current reality/record. */
export function openRequiredSteps(
  steps: readonly WizardStepId[],
  ctx: WizardContext,
): WizardStepId[] {
  return steps.filter((step) => isStepRequired(step) && !evaluateStep(step, ctx).done);
}

/** Format an ISO UTC stamp (`2026-12-06T10:02:11Z`) as a human day+month in UTC. */
export function formatStampDate(isoStamp: string, lang: Lang): string {
  const ts = Date.parse(isoStamp);
  if (!Number.isFinite(ts)) return isoStamp.slice(0, 10);
  try {
    return new Intl.DateTimeFormat(lang, {
      day: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(new Date(ts));
  } catch {
    return isoStamp.slice(0, 10);
  }
}

/** Display text for a step that is already done (RFC 0024 section 2.4). */
export function formatDoneLabel(
  step: WizardStepId,
  state: StepState,
  record: SetupRecord | null,
  lang: Lang,
  i18n: Translator,
): string {
  if (step === "device" || step === "consent") {
    if (state.doneBy === "app" || state.doneBy === "app-legacy") {
      return i18n.t("setup.step.done-in-app");
    }
    if (state.doneBy === "cli") {
      const at = step === "device" ? record?.deviceKind?.at : record?.consent?.at;
      if (at) return i18n.t("setup.step.done-in-cli", { date: formatStampDate(at, lang) });
    }
  }
  return i18n.t("setup.step.done");
}

/** Build a clean CLI draft snapshot preserving unapplied choices. */
export function buildCliDraft(
  step: WizardStepId,
  choices: {
    readonly deviceKind?: DeviceKind;
    readonly selectedClients?: readonly string[];
    readonly desktopApps?: boolean;
  },
): SetupDraft {
  return {
    step,
    ...(choices.deviceKind !== undefined ? { deviceKind: choices.deviceKind } : {}),
    ...(choices.selectedClients && choices.selectedClients.length > 0
      ? { selectedClients: [...choices.selectedClients] }
      : {}),
    ...(choices.desktopApps !== undefined ? { desktopApps: choices.desktopApps } : {}),
  };
}
