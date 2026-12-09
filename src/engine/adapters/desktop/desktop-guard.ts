// The session's policy, bound once at session open to the operator's allowlist,
// block list, expiry map, channel mode and limits: the `DesktopGuard` a desktop
// handle carries. The tools ask it before they reach the helper.

import type { OperatorDesktopOpenNotice } from "../../../helper/operator-desktop-frames.js";
import type {
  DesktopAppVerb,
  DesktopAppVerdict,
  DesktopGuard,
  DesktopLimitKind,
  DesktopPlatform,
  DesktopSignerVerifyOperation,
} from "../../desktop-types.js";
import { desktopAppVerdict, isBuiltInBanned } from "./desktop-app-policy.js";
import { onDesktopList } from "./desktop-config.js";
import { highReachCategory } from "./desktop-high-reach.js";
import {
  desktopIdentityKey,
  formatIdentity,
  parseIdentity,
  type DesktopIdentity,
} from "./desktop-identity.js";
import { DesktopRateLimiter, type DesktopLimits } from "./desktop-limits.js";
import {
  resolveEffectiveDesktopLists,
  type DesktopPolicyRuntime,
  type EffectiveDesktopLists,
} from "./desktop-prompt-cooldown.js";
import {
  verifyMacosDesktopAppSigner,
  type MacosDesktopSignerVerifier,
} from "./desktop-signer-verify.js";

export interface SessionDesktopGuardOptions {
  permaban?: readonly DesktopIdentity[];
  fileAllows?: readonly DesktopIdentity[];
  fileAllowTeams?: ReadonlyMap<string, string>;
  expires?: ReadonlyMap<string, number>;
  /** Boolean or live getter (re-evaluated on every verdict call so a channel
   *  that reconnects without `desktop-prompt-v2` falls back to fail-closed). */
  appChannel?: boolean | (() => boolean);
  highReachAlwaysAllow?: boolean;
  approvedForSession?: DesktopIdentity;
  runtime?: DesktopPolicyRuntime;
  /** Callback delivering `desktop-open-notice` frames for R4/R5 saved allows. */
  onOpenNotice?: (notice: OperatorDesktopOpenNotice) => void;
  /** Override macOS signer verification for R4 opens (tests only). */
  verifySigner?: MacosDesktopSignerVerifier;
}

export class SessionDesktopGuard implements DesktopGuard {
  private readonly limiter: DesktopRateLimiter;
  private readonly now: () => number;
  private readonly startupPermaban: readonly DesktopIdentity[];
  private readonly initialFileAllows: readonly DesktopIdentity[];
  private readonly initialFileAllowTeams?: ReadonlyMap<string, string>;
  private readonly expires?: ReadonlyMap<string, number>;
  private readonly isAppChannel: () => boolean;
  private readonly highReachAlwaysAllow: boolean;
  private approvedForSession?: DesktopIdentity;
  private readonly runtime?: DesktopPolicyRuntime;
  private readonly onOpenNotice?: (notice: OperatorDesktopOpenNotice) => void;
  private readonly verifySigner: MacosDesktopSignerVerifier;

  constructor(
    private readonly platform: DesktopPlatform,
    private readonly startupApps: readonly DesktopIdentity[],
    limits: DesktopLimits,
    now?: () => number,
    options: SessionDesktopGuardOptions = {},
  ) {
    this.now = now ?? Date.now;
    this.limiter = new DesktopRateLimiter(limits, this.now);
    this.startupPermaban = options.permaban ?? [];
    this.initialFileAllows = options.fileAllows ?? [];
    this.initialFileAllowTeams = options.fileAllowTeams;
    this.expires = options.expires;
    const ch = options.appChannel;
    this.isAppChannel = typeof ch === "function" ? ch : () => ch === true;
    this.highReachAlwaysAllow = options.highReachAlwaysAllow ?? true;
    this.approvedForSession = options.approvedForSession;
    this.runtime = options.runtime;
    this.onOpenNotice = options.onOpenNotice;
    this.verifySigner = options.verifySigner ?? verifyMacosDesktopAppSigner;
  }

  /** Record the identity this session was explicitly approved for at open, so
   *  `desktop_app_quit` allows polite quit for it (RFC 0025 section 1.3). */
  setApprovedForSession(id: DesktopIdentity): void {
    this.approvedForSession = id;
  }

  private effectiveLists(): EffectiveDesktopLists {
    return resolveEffectiveDesktopLists(
      this.platform,
      this.startupApps,
      this.initialFileAllows,
      this.startupPermaban,
      this.runtime,
      this.initialFileAllowTeams,
    );
  }

  canonical(raw: string): string {
    return formatIdentity(parseIdentity(this.platform, raw));
  }

  /** An identity that does not parse is not on the list, and neither is an app
   *  on the built-in block list (Browxai itself included), an app on the
   *  person's permaban list (startup env or live), or an expired file-only
   *  high-reach entry. */
  listed(identity: string): boolean {
    try {
      const id = parseIdentity(this.platform, identity);
      const lists = this.effectiveLists();
      if (isBuiltInBanned(id) || onDesktopList(lists.permaban, id)) return false;
      if (!onDesktopList(lists.apps, id)) return false;
      if (onDesktopList(lists.fileAllows, id) && highReachCategory(id) !== undefined) {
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
    const lists = this.effectiveLists();
    // Live bundle code-signature (`unsigned`) inspection runs in the macOS app
    // (RFC 0025 section 4), which hides the "Always allow" box for unsigned
    // apps before presenting the prompt.
    return desktopAppVerdict(verb, id, lists.apps, this.platform, {
      permaban: lists.permaban,
      fileAllows: lists.fileAllows,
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
    const lists = this.effectiveLists();
    if (onDesktopList(lists.permaban, id)) return;
    this.runtime.addFileAllow(id);
  }

  notifySavedAllowOpen(identity: string, verdict: DesktopAppVerdict): void {
    if (!this.onOpenNotice || verdict.kind !== "allow" || !verdict.openNoticeVia) return;
    this.onOpenNotice({ app: identity, via: verdict.openNoticeVia });
  }

  async verifySavedAllowSigner(
    verb: DesktopAppVerb,
    identity: string,
    pid?: number,
    operation?: DesktopSignerVerifyOperation,
    allowHighReach?: boolean,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.platform !== "macos" || verb === "quit") return { ok: true };
    const id = parseIdentity(this.platform, identity);
    const lists = this.effectiveLists();
    const expectedTeamId = lists.fileAllowTeams.get(desktopIdentityKey(id));
    // RFC 0025 P7/P8 fail-closed: on macOS, any file-sourced Permanent Allow entry
    // without a verified signer teamId binding MUST NOT open or launch silently
    // under R4 or R5; downgrade to a non-rememberable interactive prompt.
    if (!expectedTeamId) return { ok: false, reason: "missing-team-binding" };
    return this.verifySigner({
      bundleId: formatIdentity(id),
      expectedTeamId,
      allowHighReach: allowHighReach === true && this.highReachAlwaysAllow,
      ...(pid !== undefined ? { pid } : {}),
      ...(operation !== undefined ? { operation, deadlineMs: operation.deadlineMs } : {}),
    });
  }
}
