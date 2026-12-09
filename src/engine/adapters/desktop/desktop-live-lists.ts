// Domain-level validation and wiring for live `desktop-lists` updates
// (RFC 0025 sections 3.2, 3.5 and 10.1):
//   - Parses and canonicalizes every entry through `desktop-identity.ts` for
//     the host OS platform.
//   - Rejects any built-in Permaban seed entry or Browxai self-family entry in
//     either `alwaysAllow` or `permaban` (`self-app`, `built-in-ban`).
//   - Rejects canonical duplicates within a single list and counts over 256.
//   - Atomically replaces the daemon's live file-derived sets in
//     `DesktopPolicyRuntime` without altering env-derived allows or env bans.

import type {
  OperatorChannel,
  OperatorDesktopListsFrame,
} from "../../../helper/operator-channel.js";
import {
  MAX_DESKTOP_ID_CHARS,
  MAX_DESKTOP_LIST_ENTRIES,
  isValidDesktopSignerTeamId,
} from "../../../helper/operator-desktop-frames.js";
import { log } from "../../../util/logging.js";
import { desktopPlatformOf, type DesktopPlatform } from "../../desktop-types.js";
import { desktopIdentityKey, parseIdentity, type DesktopIdentity } from "./desktop-identity.js";
import { builtInBan } from "./desktop-permaban.js";
import type { DesktopPolicyRuntime } from "./desktop-prompt-cooldown.js";

export type DesktopListsValidationCode = "self-app" | "built-in-ban" | "invalid-desktop-lists";

export type DesktopListsValidation =
  | {
      ok: true;
      alwaysAllow: DesktopIdentity[];
      permaban: DesktopIdentity[];
      /** Present when the frame carried `alwaysAllowTeams`; undefined when omitted
       *  so `replaceLiveLists` preserves existing bindings for retained entries. */
      alwaysAllowTeams: Map<string, string> | undefined;
    }
  | { ok: false; code: DesktopListsValidationCode };

function parseValidatedList(
  platform: DesktopPlatform,
  rawList: readonly string[],
): { ok: true; ids: DesktopIdentity[] } | { ok: false; code: DesktopListsValidationCode } {
  if (rawList.length > MAX_DESKTOP_LIST_ENTRIES) {
    return { ok: false, code: "invalid-desktop-lists" };
  }
  const ids: DesktopIdentity[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_DESKTOP_ID_CHARS) {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    if (raw.trim() !== raw) {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    let id: DesktopIdentity;
    try {
      id = parseIdentity(platform, raw);
    } catch {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    const ban = builtInBan(id);
    if (ban) {
      return { ok: false, code: ban.self ? "self-app" : "built-in-ban" };
    }
    const key = desktopIdentityKey(id);
    if (seen.has(key)) {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    seen.add(key);
    ids.push(id);
  }
  return { ok: true, ids };
}

function parseValidatedTeams(
  platform: DesktopPlatform,
  rawTeams: Readonly<Record<string, string>> | undefined,
  allowedIds: readonly DesktopIdentity[],
): { ok: true; teams: Map<string, string> } | { ok: false; code: DesktopListsValidationCode } {
  const teams = new Map<string, string>();
  if (rawTeams === undefined) return { ok: true, teams };
  const entries = Object.entries(rawTeams);
  if (entries.length > MAX_DESKTOP_LIST_ENTRIES) {
    return { ok: false, code: "invalid-desktop-lists" };
  }
  const allowedKeys = new Set(allowedIds.map((id) => desktopIdentityKey(id)));
  for (const [rawId, rawTeam] of entries) {
    if (
      typeof rawId !== "string" ||
      rawId.length === 0 ||
      rawId.length > MAX_DESKTOP_ID_CHARS ||
      rawId.trim() !== rawId
    ) {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    let id: DesktopIdentity;
    try {
      id = parseIdentity(platform, rawId);
    } catch {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    const ban = builtInBan(id);
    if (ban) {
      return { ok: false, code: ban.self ? "self-app" : "built-in-ban" };
    }
    const key = desktopIdentityKey(id);
    if (!allowedKeys.has(key) || teams.has(key) || !isValidDesktopSignerTeamId(rawTeam)) {
      return { ok: false, code: "invalid-desktop-lists" };
    }
    teams.set(key, rawTeam);
  }
  return { ok: true, teams };
}

/** Validate a wire-checked `desktop-lists` payload against `platform`'s
 *  identity rules and built-in Permaban seed. An entry present in both
 *  `alwaysAllow` and `permaban` is accepted (Permaban wins in R3). Any
 *  invalid entry rejects the entire frame atomically. */
export function validateDesktopListsUpdate(
  platform: DesktopPlatform,
  raw: OperatorDesktopListsFrame,
): DesktopListsValidation {
  const allow = parseValidatedList(platform, raw.alwaysAllow);
  if (!allow.ok) return allow;
  const ban = parseValidatedList(platform, raw.permaban);
  if (!ban.ok) return ban;
  const teams =
    raw.alwaysAllowTeams === undefined
      ? { ok: true as const, teams: undefined }
      : parseValidatedTeams(platform, raw.alwaysAllowTeams, allow.ids);
  if (!teams.ok) return teams;
  return {
    ok: true,
    alwaysAllow: allow.ids,
    permaban: ban.ids,
    alwaysAllowTeams: teams.teams,
  };
}

/** Subscribe `runtime` to validated `desktop-lists` frames arriving on
 *  `operator`. Returns an unsubscribe callback. */
export function wireOperatorDesktopLists(
  operator: OperatorChannel | null | undefined,
  runtime: DesktopPolicyRuntime,
  hostPlatform: string = process.platform,
): () => void {
  const platform = desktopPlatformOf(hostPlatform);
  if (!operator?.onDesktopLists || !platform) return () => undefined;
  return operator.onDesktopLists((raw) => {
    const validated = validateDesktopListsUpdate(platform, raw);
    if (!validated.ok) return validated;
    const applied = runtime.replaceLiveLists(
      platform,
      validated.alwaysAllow,
      validated.permaban,
      validated.alwaysAllowTeams,
    );
    if (!applied) return { ok: false, code: "invalid-desktop-lists" };
    log.info("desktop: applied live permission lists", {
      platform,
      alwaysAllowCount: validated.alwaysAllow.length,
      permabanCount: validated.permaban.length,
    });
    return { ok: true };
  });
}
