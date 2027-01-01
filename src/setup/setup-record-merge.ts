// The merge and conflict rules of the shared setup record (RFC 0024 section
// 2.4), as pure functions so the Swift side can run the same goldens.
//
// 1. Reality wins. A fact-backed step is done when its facts say so, whatever
//    the record holds, `completedOnce` included.
// 2. For a person-only field the newest `at` wins. Each field carries its own
//    `by` and `at`, so answers from two surfaces to two fields never clobber.
// 3. A draft never overrides a fact or a person-only field. It restores
//    unapplied choices and the position, and each surface touches only its own.
// 4. A consent for an older default set counts as missing.
// 5. The app's legacy completion flag migrates once, and only when every
//    required step is done by facts.

import {
  SETUP_RECORD_VERSION,
  type ConsentField,
  type DeviceKind,
  type SetupDraft,
  type SetupLanguage,
  type SetupRecord,
  type SetupStepId,
  type SetupSurface,
  type SetupWriter,
  type Stamp,
} from "./setup-record-schema.js";

/** One write's changes. Every field it sets is stamped with its `by` and `at`. */
export interface SetupRecordUpdate {
  readonly by: SetupWriter;
  readonly at: string;
  readonly deviceKind?: DeviceKind;
  /** `null` clears the answer, so the surfaces follow the system language. */
  readonly language?: SetupLanguage | null;
  readonly consent?: { readonly defaultsVersion: number; readonly desktopApps: boolean };
  readonly skip?: readonly SetupStepId[];
  readonly completedOnce?: true;
  /** The writer's own draft. `null` removes it. */
  readonly draft?: SetupDraft | null;
}

/** The surface whose draft a writer owns. The legacy migration is the app's. */
export function draftSurfaceOf(by: SetupWriter): SetupSurface {
  return by === "cli" ? "cli" : "app";
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/**
 * Apply `update` to the record read just before the write (null when there was
 * none, or it was ignored). Fields the update does not set stay as read. A
 * stamped field the update sets is replaced only when the stored one is not
 * newer; on an equal `at` the write being made wins, since it is the later one.
 * `completedOnce` is history, so the first one stays.
 */
export function mergeSetupRecord(
  current: SetupRecord | null,
  update: SetupRecordUpdate,
): SetupRecord {
  const base = current ?? { version: SETUP_RECORD_VERSION };
  const stamp: Stamp = { by: update.by, at: update.at };
  const wins = (stored: Stamp | undefined) => stored === undefined || stored.at <= update.at;
  const out: Mutable<SetupRecord> = { version: SETUP_RECORD_VERSION };

  out.deviceKind =
    update.deviceKind !== undefined && wins(base.deviceKind)
      ? { value: update.deviceKind, ...stamp }
      : base.deviceKind;

  if (update.language === undefined || !wins(base.language)) out.language = base.language;
  else if (update.language !== null) out.language = { value: update.language, ...stamp };

  out.consent =
    update.consent !== undefined && wins(base.consent)
      ? ({
          defaultsVersion: update.consent.defaultsVersion,
          desktopApps: update.consent.desktopApps,
          ...stamp,
        } satisfies ConsentField)
      : base.consent;

  const skipped: Partial<Record<SetupStepId, Stamp>> = { ...base.skipped };
  for (const step of update.skip ?? []) {
    const stored = Object.hasOwn(skipped, step) ? skipped[step] : undefined;
    if (wins(stored)) {
      Object.defineProperty(skipped, step, {
        value: stamp,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  if (Object.keys(skipped).length > 0) out.skipped = skipped;

  out.completedOnce = base.completedOnce ?? (update.completedOnce ? stamp : undefined);

  const drafts: Partial<Record<SetupSurface, SetupDraft>> = { ...base.drafts };
  const own = draftSurfaceOf(update.by);
  if (update.draft === null) delete drafts[own];
  else if (update.draft !== undefined) drafts[own] = update.draft;
  if (Object.keys(drafts).length > 0) out.drafts = drafts;

  for (const k of Object.keys(out) as (keyof SetupRecord)[])
    if (out[k] === undefined) delete out[k];
  return out;
}

/** The recorded consent when it covers the running build's default set, else null. */
export function effectiveConsent(
  record: SetupRecord | null,
  defaultsVersion: number,
): ConsentField | null {
  const c = record?.consent;
  return c !== undefined && c.defaultsVersion >= defaultsVersion ? c : null;
}

/** Steps whose completion is an answer in the record. `welcome` is always done;
 *  every other step is done only by facts. */
const PERSON_STEPS: readonly SetupStepId[] = ["device", "consent"];

export interface StepInput {
  readonly record: SetupRecord | null;
  /** The running build's default capability set version. */
  readonly defaultsVersion: number;
  /** For a fact-backed step: whether its facts hold right now. */
  readonly factsDone?: boolean;
}

export interface StepState {
  readonly done: boolean;
  /** The person skipped the step and it is not done, so a wizard does not ask again. */
  readonly skipped: boolean;
  /** For a person-only step that is done: the surface that recorded the answer. */
  readonly doneBy?: SetupWriter;
}

/** Whether `step` is done, by reality for a fact-backed step and by the record
 *  for a person-only one. Drafts and `completedOnce` never decide it. */
export function setupStepState(step: SetupStepId, input: StepInput): StepState {
  const { record } = input;
  const skippedMark =
    record?.skipped !== undefined &&
    Object.hasOwn(record.skipped, step) &&
    record.skipped[step] !== undefined;
  if (step === "welcome") return { done: true, skipped: false };
  if (PERSON_STEPS.includes(step)) {
    const answer =
      step === "device" ? record?.deviceKind : effectiveConsent(record, input.defaultsVersion);
    if (answer) return { done: true, skipped: false, doneBy: answer.by };
    return { done: false, skipped: skippedMark };
  }
  const done = input.factsDone === true;
  return { done, skipped: skippedMark && !done };
}

/** The surface's draft with every choice a recorded answer already settled
 *  removed, or undefined when there is none. */
export function draftChoices(
  record: SetupRecord | null,
  surface: SetupSurface,
  defaultsVersion: number,
): SetupDraft | undefined {
  const draft =
    record?.drafts !== undefined && Object.hasOwn(record.drafts, surface)
      ? record.drafts[surface]
      : undefined;
  if (!draft) return undefined;
  const out: Mutable<SetupDraft> = { ...draft };
  if (record?.deviceKind) delete out.deviceKind;
  if (effectiveConsent(record, defaultsVersion)) delete out.desktopApps;
  return out;
}

/** What the app does with its legacy completion flag on the first launch of a
 *  build that has the record: `write-completed` stores `completedOnce` with `by:
 *  "app-legacy"`, `finish-row` writes nothing and shows the "Finish setup" row,
 *  `none` leaves everything as it is. */
export type LegacyFlagOutcome = "none" | "write-completed" | "finish-row";

export function legacyFlagOutcome(
  flagSet: boolean,
  requiredStepsDone: boolean,
  record: SetupRecord | null,
): LegacyFlagOutcome {
  if (!flagSet || record?.completedOnce) return "none";
  return requiredStepsDone ? "write-completed" : "finish-row";
}

/** The update `write-completed` makes. */
export function legacyCompletionUpdate(at: string): SetupRecordUpdate {
  return { by: "app-legacy", at, completedOnce: true };
}
