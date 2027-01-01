// The shared setup record, version 1 (RFC 0024 section 2.4): what only the
// person can say during first-run setup, read and written by the CLI and by
// Browxai.app. Facts the system can check (a running service, a linked command)
// never live here.
//
// The check is strict at every level. A field outside the schema, a value of the
// wrong shape, or a string where an id belongs makes the whole record invalid,
// and the reader starts from facts only. That strictness is also what keeps
// secrets, paths, origins and app names out: no field accepts free text.
// A record whose version is newer than this build fails closed: it is ignored
// for reading and never overwritten, so an older CLI cannot erase a newer app's
// answers. The Swift reader applies the same rules against the goldens in
// test/fixtures/setup-record/.

/** The record's file name inside the setup directory (`src/util/setup-dir.ts`). */
export const SETUP_RECORD_FILE = "setup-record.json";

/** The only version this build reads and writes. */
export const SETUP_RECORD_VERSION = 1;

/** Largest record the reader parses and the writer produces. */
export const SETUP_RECORD_MAX_BYTES = 64 * 1024;

/** The wizard steps of RFC 0024 section 2.2, in order. */
export const SETUP_STEP_IDS = [
  "welcome",
  "device",
  "app-offer",
  "service",
  "command",
  "browser",
  "clients",
  "consent",
  "permissions",
  "check",
  "done",
] as const;
export type SetupStepId = (typeof SETUP_STEP_IDS)[number];

/** Who wrote a field. `app-legacy` marks the one-time migration of the app's
 *  old completion flag. */
export const SETUP_WRITERS = ["app", "cli", "app-legacy"] as const;
export type SetupWriter = (typeof SETUP_WRITERS)[number];

/** A surface that owns a draft. */
export const SETUP_SURFACES = ["app", "cli"] as const;
export type SetupSurface = (typeof SETUP_SURFACES)[number];

export const DEVICE_KINDS = ["personal", "server"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export const SETUP_LANGUAGES = ["en", "es"] as const;
export type SetupLanguage = (typeof SETUP_LANGUAGES)[number];

/** How many client ids a draft may hold. */
export const MAX_DRAFT_CLIENTS = 16;

/** A client id as the wizards name them (`claude-desktop`). An id, never a path
 *  or a display name. */
const CLIENT_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** UTC to the second, the one timestamp form both surfaces write. Fixed width,
 *  so the text order is the time order. */
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface Stamp {
  readonly by: SetupWriter;
  readonly at: string;
}
export interface DeviceKindField extends Stamp {
  readonly value: DeviceKind;
}
export interface LanguageField extends Stamp {
  readonly value: SetupLanguage;
}
export interface ConsentField extends Stamp {
  readonly defaultsVersion: number;
  readonly desktopApps: boolean;
}
export interface SetupDraft {
  readonly step: SetupStepId;
  readonly selectedClients?: readonly string[];
  readonly deviceKind?: DeviceKind;
  readonly desktopApps?: boolean;
}
export interface SetupRecord {
  readonly version: typeof SETUP_RECORD_VERSION;
  readonly deviceKind?: DeviceKindField;
  readonly language?: LanguageField;
  readonly consent?: ConsentField;
  readonly skipped?: Readonly<Partial<Record<SetupStepId, Stamp>>>;
  readonly completedOnce?: Stamp;
  readonly drafts?: Readonly<Partial<Record<SetupSurface, SetupDraft>>>;
}

export type SetupRecordCheck =
  | { readonly ok: true; readonly record: SetupRecord }
  | {
      readonly ok: false;
      readonly reason: "invalid" | "unsupported-version";
      readonly detail: string;
    };

/** True for a UTC second stamp that names a real instant (no 30 February). */
export function isSetupStamp(v: unknown): v is string {
  if (typeof v !== "string" || !STAMP.test(v)) return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v.replace("Z", ".000Z");
}

/** `date` as a record stamp: UTC, whole seconds. */
export function setupStamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

class Invalid extends Error {}

function fail(where: string, why: string): never {
  throw new Invalid(`${where}: ${why}`);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Reflect.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function ownValue(o: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

function objectAt(v: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(v)) fail(where, "is not an object");
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(where, `has an unknown field "${k}"`);
  return v;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], where: string): T {
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v))
    fail(where, `is not one of ${allowed.join(", ")}`);
  return v as T;
}

function stampAt(v: unknown, where: string, extra: readonly string[] = []): Stamp {
  const o = objectAt(v, where, ["by", "at", ...extra]);
  const by = oneOf(ownValue(o, "by"), SETUP_WRITERS, `${where}.by`);
  const at = ownValue(o, "at");
  if (!isSetupStamp(at)) fail(`${where}.at`, "is not a UTC time like 2026-12-06T10:02:11Z");
  return { by, at };
}

function draftAt(v: unknown, where: string): SetupDraft {
  const o = objectAt(v, where, ["step", "selectedClients", "deviceKind", "desktopApps"]);
  const step = oneOf(ownValue(o, "step"), SETUP_STEP_IDS, `${where}.step`);
  const draft: { -readonly [K in keyof SetupDraft]: SetupDraft[K] } = { step };
  const list = ownValue(o, "selectedClients");
  if (list !== undefined) {
    if (!Array.isArray(list) || list.length > MAX_DRAFT_CLIENTS)
      fail(`${where}.selectedClients`, `is not a list of at most ${MAX_DRAFT_CLIENTS} client ids`);
    for (const id of list)
      if (typeof id !== "string" || !CLIENT_ID.test(id))
        fail(`${where}.selectedClients`, "holds something that is not a client id");
    if (new Set(list).size !== list.length) fail(`${where}.selectedClients`, "repeats an id");
    draft.selectedClients = [...(list as string[])];
  }
  const deviceKind = ownValue(o, "deviceKind");
  if (deviceKind !== undefined)
    draft.deviceKind = oneOf(deviceKind, DEVICE_KINDS, `${where}.deviceKind`);
  const desktopApps = ownValue(o, "desktopApps");
  if (desktopApps !== undefined) {
    if (typeof desktopApps !== "boolean") fail(`${where}.desktopApps`, "is not true or false");
    draft.desktopApps = desktopApps;
  }
  return draft;
}

function consentAt(v: unknown): ConsentField {
  const stamp = stampAt(v, "consent", ["defaultsVersion", "desktopApps"]);
  const o = v as Record<string, unknown>;
  const dv = ownValue(o, "defaultsVersion");
  if (typeof dv !== "number" || !Number.isSafeInteger(dv) || dv < 1)
    fail("consent.defaultsVersion", "is not a whole number of 1 or more");
  const desktopApps = ownValue(o, "desktopApps");
  if (typeof desktopApps !== "boolean") fail("consent.desktopApps", "is not true or false");
  return { defaultsVersion: dv, desktopApps, ...stamp };
}

function keyedAt<K extends string, V>(
  v: unknown,
  where: string,
  keys: readonly K[],
  each: (x: unknown, at: string) => V,
): Partial<Record<K, V>> {
  const o = objectAt(v, where, keys);
  const out: Partial<Record<K, V>> = {};
  for (const k of keys) {
    const val = ownValue(o, k);
    if (val !== undefined) out[k] = each(val, `${where}.${k}`);
  }
  return out;
}

function recordAt(o: Record<string, unknown>): SetupRecord {
  const r: { -readonly [K in keyof SetupRecord]: SetupRecord[K] } = { version: 1 };
  const deviceKind = ownValue(o, "deviceKind");
  if (deviceKind !== undefined) {
    const s = stampAt(deviceKind, "deviceKind", ["value"]);
    const value = oneOf(
      ownValue(deviceKind as Record<string, unknown>, "value"),
      DEVICE_KINDS,
      "deviceKind.value",
    );
    r.deviceKind = { value, ...s };
  }
  const language = ownValue(o, "language");
  if (language !== undefined) {
    const s = stampAt(language, "language", ["value"]);
    const value = oneOf(
      ownValue(language as Record<string, unknown>, "value"),
      SETUP_LANGUAGES,
      "language.value",
    );
    r.language = { value, ...s };
  }
  const consent = ownValue(o, "consent");
  if (consent !== undefined) r.consent = consentAt(consent);
  const skipped = ownValue(o, "skipped");
  if (skipped !== undefined)
    r.skipped = keyedAt(skipped, "skipped", SETUP_STEP_IDS, (x, at) => stampAt(x, at));
  const completedOnce = ownValue(o, "completedOnce");
  if (completedOnce !== undefined) r.completedOnce = stampAt(completedOnce, "completedOnce");
  const drafts = ownValue(o, "drafts");
  if (drafts !== undefined) r.drafts = keyedAt(drafts, "drafts", SETUP_SURFACES, draftAt);
  return r;
}

const TOP_KEYS = [
  "version",
  "deviceKind",
  "language",
  "consent",
  "skipped",
  "completedOnce",
  "drafts",
] as const;

/**
 * Check a parsed record. `unsupported-version` is a whole-number version above
 * this build's; every other problem, a missing or malformed version included, is
 * `invalid`. The returned record holds only schema fields, in schema order.
 */
export function checkSetupRecord(raw: unknown): SetupRecordCheck {
  try {
    if (!isPlainObject(raw)) fail("record", "is not an object");
    const version = ownValue(raw, "version");
    if (
      typeof version === "number" &&
      Number.isSafeInteger(version) &&
      version > SETUP_RECORD_VERSION
    )
      return {
        ok: false,
        reason: "unsupported-version",
        detail: `version ${version} is newer than this build reads (${SETUP_RECORD_VERSION})`,
      };
    if (version !== SETUP_RECORD_VERSION) fail("version", `is not ${SETUP_RECORD_VERSION}`);
    return { ok: true, record: recordAt(objectAt(raw, "record", TOP_KEYS)) };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, reason: "invalid", detail: e.message };
    throw e;
  }
}
