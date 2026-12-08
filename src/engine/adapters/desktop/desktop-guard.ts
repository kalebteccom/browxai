// The session's policy, bound once at session open to the operator's allowlist,
// block list, expiry map, channel mode and limits: the `DesktopGuard` a desktop
// handle carries. The tools ask it before they reach the helper.

import type {
  DesktopAppVerb,
  DesktopAppVerdict,
  DesktopGuard,
  DesktopLimitKind,
  DesktopPlatform,
} from "../../desktop-types.js";
import { desktopAppVerdict, isBuiltInBanned } from "./desktop-app-policy.js";
import { onDesktopList } from "./desktop-config.js";
import { highReachCategory } from "./desktop-high-reach.js";
import {
  desktopIdentityKey,
  formatIdentity,
  parseIdentity,
  sameIdentity,
  type DesktopIdentity,
} from "./desktop-identity.js";
import { DesktopRateLimiter, type DesktopLimits } from "./desktop-limits.js";
import type { DesktopPolicyRuntime } from "./desktop-prompt-cooldown.js";

export interface SessionDesktopGuardOptions {
  permaban?: readonly DesktopIdentity[];
  fileAllows?: readonly DesktopIdentity[];
  expires?: ReadonlyMap<string, number>;
  /** Boolean or live getter (re-evaluated on every verdict call so a channel
   *  that reconnects without `desktop-prompt-v2` falls back to fail-closed). */
  appChannel?: boolean | (() => boolean);
  highReachAlwaysAllow?: boolean;
  approvedForSession?: DesktopIdentity;
  runtime?: DesktopPolicyRuntime;
}

export class SessionDesktopGuard implements DesktopGuard {
  private readonly limiter: DesktopRateLimiter;
  private readonly now: () => number;
  private readonly permaban: readonly DesktopIdentity[];
  private readonly initialFileAllows: readonly DesktopIdentity[];
  private readonly expires?: ReadonlyMap<string, number>;
  private readonly isAppChannel: () => boolean;
  private readonly highReachAlwaysAllow: boolean;
  private approvedForSession?: DesktopIdentity;
  private readonly runtime?: DesktopPolicyRuntime;

  constructor(
    private readonly platform: DesktopPlatform,
    private readonly apps: readonly DesktopIdentity[],
    limits: DesktopLimits,
    now?: () => number,
    options: SessionDesktopGuardOptions = {},
  ) {
    this.now = now ?? Date.now;
    this.limiter = new DesktopRateLimiter(limits, this.now);
    this.permaban = options.permaban ?? [];
    this.initialFileAllows = options.fileAllows ?? [];
    this.expires = options.expires;
    const ch = options.appChannel;
    this.isAppChannel = typeof ch === "function" ? ch : () => ch === true;
    this.highReachAlwaysAllow = options.highReachAlwaysAllow === true;
    this.approvedForSession = options.approvedForSession;
    this.runtime = options.runtime;
  }

  /** Record the identity this session was explicitly approved for at open, so
   *  `desktop_app_quit` allows polite quit for it (RFC 0025 section 1.3). */
  setApprovedForSession(id: DesktopIdentity): void {
    this.approvedForSession = id;
  }

  private effectiveFileAllows(): readonly DesktopIdentity[] {
    const live = this.runtime?.fileAllowsFor(this.platform) ?? [];
    if (live.length === 0) return this.initialFileAllows;
    const merged: DesktopIdentity[] = [...this.initialFileAllows];
    for (const id of live) {
      if (!merged.some((existing) => sameIdentity(existing, id))) merged.push(id);
    }
    return merged;
  }

  private effectiveApps(): readonly DesktopIdentity[] {
    const live = this.runtime?.fileAllowsFor(this.platform) ?? [];
    if (live.length === 0) return this.apps;
    const merged: DesktopIdentity[] = [...this.apps];
    for (const id of live) {
      if (!merged.some((existing) => sameIdentity(existing, id))) merged.push(id);
    }
    return merged;
  }

  canonical(raw: string): string {
    return formatIdentity(parseIdentity(this.platform, raw));
  }

  /** An identity that does not parse is not on the list, and neither is an app
   *  on the built-in block list (Browxai itself included), an app on the
   *  person's permaban list, or an expired file-only high-reach entry. */
  listed(identity: string): boolean {
    try {
      const id = parseIdentity(this.platform, identity);
      if (isBuiltInBanned(id) || onDesktopList(this.permaban, id)) return false;
      const apps = this.effectiveApps();
      if (!onDesktopList(apps, id)) return false;
      const fileAllows = this.effectiveFileAllows();
      if (onDesktopList(fileAllows, id) && highReachCategory(id) !== undefined) {
        const exp = this.expires?.get(desktopIdentityKey(id));
        if (exp !== undefined && this.now() >= exp) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  verdict(verb: DesktopAppVerb, identity: string): DesktopAppVerdict {
    const id = parseIdentity(this.platform, identity);
    // Live bundle code-signature (`unsigned`) inspection runs in the macOS app
    // in slice P5 (RFC 0025 section 4), which hides the "Always allow" box for
    // unsigned apps before presenting the prompt. Daemon-side `unsigned` facts
    // are not available yet and will be wired here once P5 lands.
    return desktopAppVerdict(verb, id, this.effectiveApps(), this.platform, {
      permaban: this.permaban,
      fileAllows: this.effectiveFileAllows(),
      expires: this.expires,
      nowMs: this.now(),
      appChannel: this.isAppChannel(),
      highReachAlwaysAllow: this.highReachAlwaysAllow,
      approvedForSession: this.approvedForSession,
      inCooldown: this.runtime?.cooldown.isInCooldown(id) ?? false,
    });
  }

  take(kind: DesktopLimitKind): void {
    this.limiter.take(kind);
  }

  beginPrompt(identity: string): () => void {
    if (!this.runtime) return () => undefined;
    return this.runtime.cooldown.beginPrompt(parseIdentity(this.platform, identity));
  }

  recordDenial(identity: string): void {
    if (!this.runtime) return;
    this.runtime.cooldown.recordDenial(parseIdentity(this.platform, identity));
  }

  recordApproval(identity: string): void {
    if (!this.runtime) return;
    this.runtime.cooldown.recordApproval(parseIdentity(this.platform, identity));
  }

  addLiveFileAllow(identity: string): void {
    if (!this.runtime) return;
    const id = parseIdentity(this.platform, identity);
    if (onDesktopList(this.permaban, id)) return;
    this.runtime.addFileAllow(id);
  }
}
