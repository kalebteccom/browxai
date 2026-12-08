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

/** Daemon-scoped desktop permission state: prompt cooldown plus live
 *  file-derived allows added when the app confirms `remember: "saved"`. */
export class DesktopPolicyRuntime {
  readonly cooldown: DesktopPromptCooldown;
  private readonly liveFileAllows = new Map<DesktopPlatform, DesktopIdentity[]>();

  constructor(now: () => number = Date.now) {
    this.cooldown = new DesktopPromptCooldown(now);
  }

  /** Live file-derived allows for `platform`, added by `remember: "saved"`
   *  answers during this daemon's lifetime. */
  fileAllowsFor(platform: DesktopPlatform): readonly DesktopIdentity[] {
    return this.liveFileAllows.get(platform) ?? [];
  }

  /** Record a file-derived allow after the app confirmed `remember: "saved"`.
   *  Never admits a built-in banned identity or exceeds the list cap. */
  addFileAllow(id: DesktopIdentity): boolean {
    if (builtInBan(id)) return false;
    const list = this.liveFileAllows.get(id.platform) ?? [];
    if (list.some((existing) => sameIdentity(existing, id))) return true;
    if (list.length >= MAX_LIVE_FILE_ALLOWS) return false;
    list.push(id);
    this.liveFileAllows.set(id.platform, list);
    return true;
  }
}
