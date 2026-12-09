// The operator's settings for the desktop-app engines (RFC 0016 section 2.2 and
// G1, G8, G11, D15). All of it is read from the server's environment and none of
// it is a config-store key, so `set_config` and a saved config layer can neither
// widen nor narrow it. Every reader fails closed: a value that does not parse
// refuses the session, and never turns into "no list" or "no limit".
//
//   BROWX_DESKTOP_APPS            the allowlist, comma-separated identities
//   BROWX_DESKTOP_APPS_SOURCE     launcher handoff: ids from the settings file
//   BROWX_DESKTOP_APPS_TEAMS      launcher handoff: `id=teamId` signer bindings
//   BROWX_DESKTOP_APPS_EXPIRES    launcher handoff: `id=unix-seconds` expiry pairs
//   BROWX_DESKTOP_PERMABAN        blocked apps (additive over built-in bans)
//   BROWX_DESKTOP_APP             the default target, which must be on the list
//   BROWX_DESKTOP_QUIT_ON_CLOSE   `1`: closing a session quits an app it launched
//   BROWX_DESKTOP_HUMAN_IDLE_MS   the human-first pause, default 1500
//   BROWX_DESKTOP_MAX_*           the rate limits (desktop-limits.ts) and the
//                                 snapshot ceiling (desktop-budget.ts)
//   BROWX_DESKTOP_AX_TREE_APPS    listed apps whose web accessibility tree a
//                                 session turns on until it closes (RFC 0021
//                                 section 4.1), comma-separated identities
//   BROWX_DESKTOP_AX_ENHANCED_APPS
//                                 listed apps (subset of BROWX_DESKTOP_APPS and
//                                 BROWX_DESKTOP_AX_TREE_APPS) where a session
//                                 also turns on screen-reader accessibility mode
//                                 (AXEnhancedUserInterface, RFC 0021 Q5) until
//                                 it closes, comma-separated identities

import { isValidDesktopSignerTeamId } from "../../../helper/operator-desktop-frames.js";
import type { DesktopPlatform } from "../../desktop-types.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import {
  desktopIdentityKey,
  parseIdentity,
  sameIdentity,
  type DesktopIdentity,
} from "./desktop-identity.js";

export const APPS_ENV = "BROWX_DESKTOP_APPS";
export const APPS_SOURCE_ENV = "BROWX_DESKTOP_APPS_SOURCE";
export const APPS_TEAMS_ENV = "BROWX_DESKTOP_APPS_TEAMS";
export const APPS_EXPIRES_ENV = "BROWX_DESKTOP_APPS_EXPIRES";
export const PERMABAN_ENV = "BROWX_DESKTOP_PERMABAN";
export const APP_ENV = "BROWX_DESKTOP_APP";
export const QUIT_ON_CLOSE_ENV = "BROWX_DESKTOP_QUIT_ON_CLOSE";
export const HUMAN_IDLE_ENV = "BROWX_DESKTOP_HUMAN_IDLE_MS";
export const AX_TREE_APPS_ENV = "BROWX_DESKTOP_AX_TREE_APPS";
export const AX_ENHANCED_APPS_ENV = "BROWX_DESKTOP_AX_ENHANCED_APPS";

/** RFC 0016 D12. */
export const DEFAULT_HUMAN_IDLE_MS = 1_500;

/** BROWX_DESKTOP_APPS for `platform`, in order, duplicates dropped. An entry that
 *  does not parse throws `desktop-app-list-invalid` and the whole list is refused.
 *  Unset or empty gives `[]`, which refuses every session (G1). */
export function desktopAppsFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
): DesktopIdentity[] {
  const out: DesktopIdentity[] = [];
  for (const part of (env[APPS_ENV] ?? "").split(",")) {
    if (part.trim() === "") continue;
    const id = parseIdentity(platform, part);
    if (!out.some((seen) => sameIdentity(seen, id))) out.push(id);
  }
  return out;
}

/** BROWX_DESKTOP_PERMABAN for `platform`, in order, duplicates dropped
 *  (RFC 0025 sections 1.2, 3.4, 3.5). Additive only: built-in bans are always
 *  enforced ahead of this list and can never be removed. An entry that does
 *  not parse throws `desktop-setting-invalid` so every desktop session fails
 *  closed. Unset or empty gives `[]`. */
export function desktopPermabanFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
): DesktopIdentity[] {
  const out: DesktopIdentity[] = [];
  for (const part of (env[PERMABAN_ENV] ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    let id: DesktopIdentity;
    try {
      id = parseIdentity(platform, trimmed);
    } catch (err) {
      const detail =
        err instanceof DesktopError ? err.message.slice(err.code.length + 2) : String(err);
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${PERMABAN_ENV} contains an invalid entry: ${detail}`,
      );
    }
    if (!out.some((seen) => sameIdentity(seen, id))) out.push(id);
  }
  return out;
}

/** BROWX_DESKTOP_APPS_SOURCE for `platform` (RFC 0025 section 3.5): the subset
 *  of BROWX_DESKTOP_APPS that came from the app's settings file, so the policy
 *  can tell file-sourced allows (R4, R5) from env-sourced allows (R6, R7).
 *  Fails closed with `desktop-setting-invalid` on an unparseable entry or one
 *  missing from BROWX_DESKTOP_APPS. Unset or empty gives `[]`. */
export function desktopAppsSourceFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  apps: readonly DesktopIdentity[],
): DesktopIdentity[] {
  const out: DesktopIdentity[] = [];
  for (const part of (env[APPS_SOURCE_ENV] ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    let id: DesktopIdentity;
    try {
      id = parseIdentity(platform, trimmed);
    } catch (err) {
      const detail =
        err instanceof DesktopError ? err.message.slice(err.code.length + 2) : String(err);
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_SOURCE_ENV} contains an invalid entry: ${detail}`,
      );
    }
    if (!onDesktopList(apps, id)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_SOURCE_ENV} names "${trimmed}", which is not on ${APPS_ENV}.`,
      );
    }
    if (!onDesktopList(out, id)) out.push(id);
  }
  return out;
}

/** BROWX_DESKTOP_APPS_TEAMS for `platform` (RFC 0025 P7): comma-separated
 *  `id=teamId` pairs handed off by the launcher for verified file-sourced
 *  Permanent Allow entries (`"apple"` or 10-char `[A-Z0-9]{10}`). Returns a
 *  map keyed by `desktopIdentityKey(id)`. Any malformed pair, invalid identity,
 *  identity missing from `fileAllows`, invalid teamId, or duplicate identity
 *  throws `desktop-setting-invalid` (fail closed). */
export function desktopAppsTeamsFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  fileAllows: readonly DesktopIdentity[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (env[APPS_TEAMS_ENV] ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.lastIndexOf("=");
    if (eq <= 0) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_TEAMS_ENV} entry "${trimmed}" must have the form "id=teamId".`,
      );
    }
    const rawId = trimmed.slice(0, eq).trim();
    const rawTeam = trimmed.slice(eq + 1).trim();
    let id: DesktopIdentity;
    try {
      id = parseIdentity(platform, rawId);
    } catch (err) {
      const detail =
        err instanceof DesktopError ? err.message.slice(err.code.length + 2) : String(err);
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_TEAMS_ENV} contains an invalid identity: ${detail}`,
      );
    }
    if (!onDesktopList(fileAllows, id)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_TEAMS_ENV} names "${rawId}", which is not on ${APPS_SOURCE_ENV}.`,
      );
    }
    if (!isValidDesktopSignerTeamId(rawTeam)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_TEAMS_ENV} signer for "${rawId}" is invalid. Expected "apple" or a 10-character Apple Team ID.`,
      );
    }
    const key = desktopIdentityKey(id);
    if (out.has(key)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_TEAMS_ENV} lists "${rawId}" more than once.`,
      );
    }
    out.set(key, rawTeam);
  }
  return out;
}

/** BROWX_DESKTOP_APPS_EXPIRES for `platform` (RFC 0025 section 3.5): comma-
 *  separated `id=unix-seconds` pairs handed off by the launcher for high-reach
 *  file allows. Returns a map keyed by `desktopIdentityKey(id)` with values in
 *  unix milliseconds. Past timestamps are accepted and mean expired. Any
 *  malformed pair, invalid identity, non-integer timestamp or duplicate
 *  identity throws `desktop-setting-invalid` (fail closed). */
export function desktopAppsExpiresFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of (env[APPS_EXPIRES_ENV] ?? "").split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.lastIndexOf("=");
    if (eq <= 0) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_EXPIRES_ENV} entry "${trimmed}" must have the form "id=unix-seconds".`,
      );
    }
    const rawId = trimmed.slice(0, eq).trim();
    const rawSec = trimmed.slice(eq + 1).trim();
    let id: DesktopIdentity;
    try {
      id = parseIdentity(platform, rawId);
    } catch (err) {
      const detail =
        err instanceof DesktopError ? err.message.slice(err.code.length + 2) : String(err);
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_EXPIRES_ENV} contains an invalid identity: ${detail}`,
      );
    }
    if (!/^\d+$/.test(rawSec)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_EXPIRES_ENV} expiry for "${rawId}" is "${rawSec}". It takes a whole number of unix seconds.`,
      );
    }
    const sec = Number(rawSec);
    const ms = sec * 1_000;
    if (!Number.isSafeInteger(sec) || !Number.isSafeInteger(ms)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_EXPIRES_ENV} expiry for "${rawId}" is out of range.`,
      );
    }
    const key = desktopIdentityKey(id);
    if (out.has(key)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${APPS_EXPIRES_ENV} lists "${rawId}" more than once.`,
      );
    }
    out.set(key, ms);
  }
  return out;
}

/** BROWX_DESKTOP_AX_TREE_APPS, parsed like BROWX_DESKTOP_APPS. An entry that
 *  does not parse throws `desktop-app-list-invalid`, and an entry that is not on
 *  BROWX_DESKTOP_APPS throws `desktop-setting-invalid`: the variable only names
 *  apps the operator already lets a session reach. Unset or empty gives `[]`. */
export function axTreeAppsFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  apps: readonly DesktopIdentity[],
): DesktopIdentity[] {
  const out: DesktopIdentity[] = [];
  for (const part of (env[AX_TREE_APPS_ENV] ?? "").split(",")) {
    if (part.trim() === "") continue;
    const id = parseIdentity(platform, part);
    if (!onDesktopList(apps, id)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${AX_TREE_APPS_ENV} names "${part.trim()}", which is not on ${APPS_ENV}. List the app ` +
          `on ${APPS_ENV} first, exactly.`,
      );
    }
    if (!onDesktopList(out, id)) out.push(id);
  }
  return out;
}

/** BROWX_DESKTOP_AX_ENHANCED_APPS, parsed like BROWX_DESKTOP_APPS. Every entry
 *  must be on both BROWX_DESKTOP_APPS and BROWX_DESKTOP_AX_TREE_APPS:
 *  AXEnhancedUserInterface signals full screen-reader mode and can affect app
 *  animations and window layout, so it is only allowed as an explicit
 *  escalation on an app already opted into the web accessibility tree. An entry
 *  that does not parse throws `desktop-app-list-invalid`, and an entry missing
 *  from either list throws `desktop-setting-invalid`. Unset or empty gives `[]`. */
export function axEnhancedAppsFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  apps: readonly DesktopIdentity[],
  axTreeApps: readonly DesktopIdentity[],
): DesktopIdentity[] {
  const out: DesktopIdentity[] = [];
  for (const part of (env[AX_ENHANCED_APPS_ENV] ?? "").split(",")) {
    if (part.trim() === "") continue;
    const id = parseIdentity(platform, part);
    if (!onDesktopList(apps, id)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${AX_ENHANCED_APPS_ENV} names "${part.trim()}", which is not on ${APPS_ENV}. List the ` +
          `app on ${APPS_ENV} and ${AX_TREE_APPS_ENV} first, exactly.`,
      );
    }
    if (!onDesktopList(axTreeApps, id)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.settingInvalid,
        `${AX_ENHANCED_APPS_ENV} names "${part.trim()}", which is not on ${AX_TREE_APPS_ENV}. ` +
          `List the app on ${AX_TREE_APPS_ENV} first, so screen-reader accessibility mode only ` +
          "adds to an app whose web accessibility tree is already enabled.",
      );
    }
    if (!onDesktopList(out, id)) out.push(id);
  }
  return out;
}

/** Whether `id` is on the list. */
export function onDesktopList(apps: readonly DesktopIdentity[], id: DesktopIdentity): boolean {
  return apps.some((entry) => sameIdentity(entry, id));
}

/** The refusal for an empty list. */
export function notAllowlistedError(platform: DesktopPlatform): DesktopError {
  return new DesktopError(
    DESKTOP_CODES.notAllowlisted,
    `${APPS_ENV} is unset or empty, so no desktop session may open. The operator lists the ` +
      `apps a desktop session may reach there, exactly, in the ${platform} form, and restarts ` +
      "the server.",
  );
}

/**
 * The app a session opens on: an explicit `requestedId` from `open_session`,
 * else BROWX_DESKTOP_APP when it is on the list and not permabanned, else the
 * only entry when the list has one. Several entries and no BROWX_DESKTOP_APP is
 * refused: the engine never picks an app because it happens to be first.
 */
export function desktopTargetFrom(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  apps: readonly DesktopIdentity[],
  opts?: { permaban?: readonly DesktopIdentity[]; requestedId?: string },
): DesktopIdentity {
  const requested = opts?.requestedId?.trim();
  if (requested !== undefined) {
    try {
      return parseIdentity(platform, requested);
    } catch (err) {
      const detail =
        err instanceof DesktopError ? err.message.slice(err.code.length + 2) : String(err);
      throw new DesktopError(DESKTOP_EXTRA_CODES.idInvalid, detail);
    }
  }
  if (apps.length === 0) throw notAllowlistedError(platform);
  const permaban = opts?.permaban ?? [];
  const raw = env[APP_ENV]?.trim();
  if (raw) {
    const wanted = parseIdentity(platform, raw);
    if (onDesktopList(apps, wanted) && !onDesktopList(permaban, wanted)) return wanted;
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.defaultNotListed,
      `${APP_ENV} names "${raw}", which is not on ${APPS_ENV}. The default target must be one ` +
        "of the listed apps.",
    );
  }
  if (apps.length === 1) return apps[0]!;
  throw new DesktopError(
    DESKTOP_EXTRA_CODES.noTarget,
    `${APPS_ENV} lists ${apps.length} apps and ${APP_ENV} is unset, so there is no app to open ` +
      `the session on. The operator sets ${APP_ENV} to one of them.`,
  );
}

/** BROWX_DESKTOP_QUIT_ON_CLOSE: `1` is on, unset, empty or `0` is off, anything
 *  else refuses the session. */
export function quitOnCloseFrom(env: NodeJS.ProcessEnv): boolean {
  const raw = env[QUIT_ON_CLOSE_ENV]?.trim() ?? "";
  if (raw === "1") return true;
  if (raw === "" || raw === "0") return false;
  throw new DesktopError(
    DESKTOP_EXTRA_CODES.settingInvalid,
    `${QUIT_ON_CLOSE_ENV} is "${raw}". It takes 1 or 0.`,
  );
}

/** A whole number of zero or more from `name`, or `fallback` when unset. */
export function wholeNumberFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.settingInvalid,
      `${name} is "${raw}". It takes a whole number of zero or more (default ${fallback}).`,
    );
  }
  return Number(raw);
}

/** BROWX_DESKTOP_HUMAN_IDLE_MS. The operator may lower it to 0, which turns the
 *  pause off, or raise it. A tool call cannot change it. */
export function humanIdleMsFrom(env: NodeJS.ProcessEnv): number {
  return wholeNumberFrom(env, HUMAN_IDLE_ENV, DEFAULT_HUMAN_IDLE_MS);
}
