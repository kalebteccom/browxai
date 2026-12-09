// Desktop prompt concurrency lock, denial cooldown and live file-derived
// allow state (RFC 0025 section 1.3, section 3.6 and Q10):
//
//   - At most one desktop prompt is pending per daemon. A second open or
//     launch that needs a prompt while one is pending refuses with
//     `desktop-app-prompt-busy`.
//   - Three explicit denials for the same identity within 10 minutes refuse
//     further prompts for that identity for 10 minutes with
//     `desktop-app-prompt-cooldown`, with no prompt shown.
//   - When an approved rememberable prompt reports `remember: "saved"`, the
//     daemon adds the identity to its live file-derived allow set so later
//     opens in the same daemon do not ask again.
//
// Per-server (daemon) instance: never a module global, so multiple servers in
// one process (tests, in-process SDK transports) stay isolated.

import { isValidDesktopSignerTeamId } from "../../../helper/operator-desktop-frames.js";
import type { DesktopPlatform } from "../../desktop-types.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import {
  desktopIdentityKey,
  formatIdentity,
  sameIdentity,
  type DesktopIdentity,
} from "./desktop-identity.js";
import { builtInBan } from "./desktop-permaban.js";

/** RFC 0025 section 1.3 and Q10: 3 denials in 10 minutes trigger a 10-minute block. */
export const DESKTOP_COOLDOWN_DENIAL_THRESHOLD = 3;
export const DESKTOP_COOLDOWN_WINDOW_MS = 10 * 60 * 1_000;
export const DESKTOP_COOLDOWN_DURATION_MS = 10 * 60 * 1_000;

/** Bound on tracked identities so repeated calls with random bundle ids cannot
 *  grow memory without limit. */
export const MAX_TRACKED_COOLDOWN_IDENTITIES = 512;

/** Bound on live file-derived allows accumulated via `remember: "saved"`
 *  (matches RFC 0025 section 3.2's 256-entry list cap). */
export const MAX_LIVE_FILE_ALLOWS = 256;

interface DenialRecord {
  timestamps: number[];
  cooldownUntil: number;
}

export interface DenialOutcome {
  inCooldown: boolean;
  denialsInWindow: number;
  cooldownUntil?: number;
}

/** Single-pending prompt gate and per-identity denial cooldown. Pure clock
 *  dependency so every boundary tests deterministically. */
export class DesktopPromptCooldown {
  private pendingToken: symbol | null = null;
  private readonly records = new Map<string, DenialRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  /** True while a desktop prompt is currently awaiting an answer. */
  isPending(): boolean {
    return this.pendingToken !== null;
  }

  /** Remaining cooldown milliseconds for `id`, or 0 when not in cooldown. */
  cooldownRemainingMs(id: DesktopIdentity): number {
    const key = desktopIdentityKey(id);
    const rec = this.records.get(key);
    if (!rec) return 0;
    const t = this.now();
    if (rec.cooldownUntil > t) return rec.cooldownUntil - t;
    if (rec.cooldownUntil > 0) {
      rec.cooldownUntil = 0;
      if (rec.timestamps.length === 0) this.records.delete(key);
    }
    return 0;
  }

  /** True when `id` is currently blocked by the denial cooldown. */
  isInCooldown(id: DesktopIdentity): boolean {
    return this.cooldownRemainingMs(id) > 0;
  }

  /** Check cooldown and acquire the single pending desktop prompt slot.
   *  Throws `desktop-app-prompt-cooldown` if `id` is in cooldown, or
   *  `desktop-app-prompt-busy` if another desktop prompt is already pending.
   *  Returns an idempotent release callback that frees the pending slot. */
  beginPrompt(id: DesktopIdentity): () => void {
    const remainingMs = this.cooldownRemainingMs(id);
    if (remainingMs > 0) {
      const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
      const unit = minutes === 1 ? "minute" : "minutes";
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.promptCooldown,
        `Too many recent denials for that app. Prompts for it are paused for ${minutes} more ${unit}.`,
        { identity: formatIdentity(id), minutes },
      );
    }
    if (this.pendingToken !== null) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.promptBusy,
        "Another desktop app approval prompt is already waiting for an answer. Wait for it to finish, then try again.",
        { identity: formatIdentity(id) },
      );
    }
    const token = Symbol("desktop-prompt");
    this.pendingToken = token;
    return () => {
      if (this.pendingToken === token) this.pendingToken = null;
    };
  }

  /** Record an explicit operator denial (or an invalid `remember` answer, which
   *  RFC 0025 section 3.6 treats as an immediate deny and counts consistently
   *  toward cooldown) for `id`. Timeouts, dropped channels and missing hooks
   *  are never recorded here. Three denials within the rolling 10-minute window
   *  engage a 10-minute cooldown for `id`. */
  recordDenial(id: DesktopIdentity): DenialOutcome {
    const t = this.now();
    const key = desktopIdentityKey(id);
    const rec = this.records.get(key) ?? { timestamps: [], cooldownUntil: 0 };
    // Prune timestamps outside the rolling window.
    rec.timestamps = rec.timestamps.filter((ts) => t - ts < DESKTOP_COOLDOWN_WINDOW_MS);
    rec.timestamps.push(t);
    const denialsInWindow = rec.timestamps.length;
    if (denialsInWindow >= DESKTOP_COOLDOWN_DENIAL_THRESHOLD) {
      rec.cooldownUntil = t + DESKTOP_COOLDOWN_DURATION_MS;
      // Clear window timestamps so after the 10-minute cooldown expires the
      // identity starts fresh instead of re-triggering on a single denial.
      rec.timestamps = [];
      this.storeRecord(key, rec, t);
      return { inCooldown: true, denialsInWindow, cooldownUntil: rec.cooldownUntil };
    }
    this.storeRecord(key, rec, t);
    return { inCooldown: false, denialsInWindow };
  }

  /** Clear prior denial history for `id` after an explicit owner-authenticated
   *  approval. */
  recordApproval(id: DesktopIdentity): void {
    this.records.delete(desktopIdentityKey(id));
  }

  private storeRecord(key: string, rec: DenialRecord, t: number): void {
    // Refresh insertion order for LRU eviction.
    this.records.delete(key);
    this.records.set(key, rec);
    if (this.records.size <= MAX_TRACKED_COOLDOWN_IDENTITIES) return;
    // First sweep expired/inactive entries.
    for (const [k, v] of this.records) {
      const activeCooldown = v.cooldownUntil > t;
      const activeDenials = v.timestamps.some((ts) => t - ts < DESKTOP_COOLDOWN_WINDOW_MS);
      if (!activeCooldown && !activeDenials) this.records.delete(k);
    }
    // If still above cap, evict oldest entries.
    while (this.records.size > MAX_TRACKED_COOLDOWN_IDENTITIES) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }
}

function isValidRuntimeList(
  platform: DesktopPlatform,
  entries: readonly DesktopIdentity[],
): boolean {
  if (entries.length > MAX_LIVE_FILE_ALLOWS) return false;
  const seen = new Set<string>();
  for (const id of entries) {
    if (id.platform !== platform || builtInBan(id)) return false;
    const key = desktopIdentityKey(id);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** Merge two identity lists preserving order and dropping canonical duplicates. */
export function mergeDesktopIdentities(
  base: readonly DesktopIdentity[],
  extra: readonly DesktopIdentity[],
): DesktopIdentity[] {
  if (extra.length === 0) return [...base];
  const out = [...base];
  for (const id of extra) {
    if (!out.some((seen) => sameIdentity(seen, id))) out.push(id);
  }
  return out;
}

/** Daemon-scoped desktop permission state: prompt cooldown plus live
 *  file-derived allow and permaban sets updated from `remember: "saved"` and
 *  inbound `desktop-lists` frames (RFC 0025 section 3.5). */
export class DesktopPolicyRuntime {
  readonly cooldown: DesktopPromptCooldown;
  private readonly liveFileAllows = new Map<DesktopPlatform, DesktopIdentity[]>();
  private readonly liveFileAllowTeams = new Map<DesktopPlatform, Map<string, string>>();
  private readonly livePermabans = new Map<DesktopPlatform, DesktopIdentity[]>();
  private readonly liveListsReplaced = new Set<DesktopPlatform>();

  constructor(now: () => number = Date.now) {
    this.cooldown = new DesktopPromptCooldown(now);
  }

  /** True once a verified `desktop-lists` frame has replaced the file-derived
   *  sets for `platform`. Before then, startup file-sourced allows remain active
   *  alongside any `remember: "saved"` additions. */
  hasLiveLists(platform: DesktopPlatform): boolean {
    return this.liveListsReplaced.has(platform);
  }

  /** Live file-derived allows for `platform`. */
  fileAllowsFor(platform: DesktopPlatform): readonly DesktopIdentity[] {
    return this.liveFileAllows.get(platform) ?? [];
  }

  /** Live signer `teamId` bindings keyed by `desktopIdentityKey(id)` for `platform`. */
  fileAllowTeamsFor(platform: DesktopPlatform): ReadonlyMap<string, string> {
    return this.liveFileAllowTeams.get(platform) ?? new Map();
  }

  /** Live file-derived permabans for `platform` (additive on top of env
   *  `BROWX_DESKTOP_PERMABAN` and the built-in Permaban seed). */
  permabanFor(platform: DesktopPlatform): readonly DesktopIdentity[] {
    return this.livePermabans.get(platform) ?? [];
  }

  /** Atomically replace the file-derived `alwaysAllow`, `permaban`, and
   *  optional signer `alwaysAllowTeams` sets for `platform` from a validated
   *  `desktop-lists` frame. Rejects the entire update if any entry is built-in
   *  banned, duplicates another entry in the same list, belongs to another
   *  platform, carries an invalid or orphan team binding, or exceeds the 256-entry cap. */
  replaceLiveLists(
    platform: DesktopPlatform,
    alwaysAllow: readonly DesktopIdentity[],
    permaban: readonly DesktopIdentity[],
    alwaysAllowTeams?: ReadonlyMap<string, string>,
  ): boolean {
    if (!isValidRuntimeList(platform, alwaysAllow) || !isValidRuntimeList(platform, permaban)) {
      return false;
    }
    const nextTeams = new Map<string, string>();
    const allowKeys = new Set(alwaysAllow.map((id) => desktopIdentityKey(id)));
    if (alwaysAllowTeams !== undefined) {
      if (alwaysAllowTeams.size > MAX_LIVE_FILE_ALLOWS) return false;
      for (const [key, teamId] of alwaysAllowTeams) {
        if (!allowKeys.has(key) || !isValidDesktopSignerTeamId(teamId)) return false;
        nextTeams.set(key, teamId);
      }
    } else {
      // A desktop-lists frame omitting `alwaysAllowTeams` must never silently
      // clear existing team bindings for entries retained in `alwaysAllow`.
      const priorTeams = this.liveFileAllowTeams.get(platform);
      if (priorTeams) {
        for (const [key, teamId] of priorTeams) {
          if (allowKeys.has(key) && isValidDesktopSignerTeamId(teamId)) {
            nextTeams.set(key, teamId);
          }
        }
      }
    }
    this.liveFileAllows.set(platform, [...alwaysAllow]);
    this.liveFileAllowTeams.set(platform, nextTeams);
    this.livePermabans.set(platform, [...permaban]);
    this.liveListsReplaced.add(platform);
    return true;
  }

  /** Record a file-derived allow after the app confirmed `remember: "saved"`.
   *  Never admits a built-in banned identity, a live-permabanned identity, or
   *  more than the list cap. On macOS, refuses to create an unbound allow
   *  without a valid signer `teamId` (relying on the verified `desktop-lists`
   *  frame carrying `alwaysAllowTeams`). */
  addFileAllow(id: DesktopIdentity, teamId?: string): boolean {
    if (builtInBan(id)) return false;
    if (this.permabanFor(id.platform).some((b) => sameIdentity(b, id))) return false;
    if (id.platform === "macos") {
      if (!teamId || !isValidDesktopSignerTeamId(teamId)) return false;
    }
    const list = this.liveFileAllows.get(id.platform) ?? [];
    const existing = list.some((entry) => sameIdentity(entry, id));
    if (!existing) {
      if (list.length >= MAX_LIVE_FILE_ALLOWS) return false;
      list.push(id);
      this.liveFileAllows.set(id.platform, list);
    }
    if (teamId && isValidDesktopSignerTeamId(teamId)) {
      const teams = this.liveFileAllowTeams.get(id.platform) ?? new Map<string, string>();
      teams.set(desktopIdentityKey(id), teamId);
      this.liveFileAllowTeams.set(id.platform, teams);
    }
    return true;
  }
}

export interface EffectiveDesktopLists {
  apps: DesktopIdentity[];
  fileAllows: DesktopIdentity[];
  fileAllowTeams: Map<string, string>;
  permaban: DesktopIdentity[];
}

/** Combine startup env lists with live `DesktopPolicyRuntime` sets (RFC 0025
 *  section 3.5 & P7):
 *  - Env-only `BROWX_DESKTOP_APPS` entries remain read-only allows unless also
 *    in the verified file/live allow set, and are never removed by a live update.
 *  - Once a `desktop-lists` frame arrives, file-derived allows and their signer
 *    team bindings are replaced in place so revoking an allow takes effect
 *    immediately on the next open.
 *  - Startup `BROWX_DESKTOP_PERMABAN` ALWAYS remains enforced even when the
 *    live `permaban` list is empty, and live permabans apply immediately. */
export function resolveEffectiveDesktopLists(
  platform: DesktopPlatform,
  startupApps: readonly DesktopIdentity[],
  startupFileAllows: readonly DesktopIdentity[],
  startupPermaban: readonly DesktopIdentity[],
  runtime?: DesktopPolicyRuntime,
  startupFileAllowTeams?: ReadonlyMap<string, string>,
): EffectiveDesktopLists {
  const livePermaban = runtime?.permabanFor(platform) ?? [];
  const permaban = mergeDesktopIdentities(startupPermaban, livePermaban);
  if (runtime?.hasLiveLists(platform)) {
    const envOnlyApps = startupApps.filter(
      (id) => !startupFileAllows.some((fileId) => sameIdentity(fileId, id)),
    );
    const fileAllows = [...runtime.fileAllowsFor(platform)];
    const fileAllowTeams = new Map(runtime.fileAllowTeamsFor(platform));
    const apps = mergeDesktopIdentities(envOnlyApps, fileAllows);
    return { apps, fileAllows, fileAllowTeams, permaban };
  }
  const liveFileAllows = runtime?.fileAllowsFor(platform) ?? [];
  const fileAllows = mergeDesktopIdentities(startupFileAllows, liveFileAllows);
  const fileAllowTeams = new Map(startupFileAllowTeams ?? []);
  if (runtime) {
    for (const [k, v] of runtime.fileAllowTeamsFor(platform)) {
      fileAllowTeams.set(k, v);
    }
  }
  const apps = mergeDesktopIdentities(startupApps, fileAllows);
  return { apps, fileAllows, fileAllowTeams, permaban };
}
