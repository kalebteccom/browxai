// Which apps a desktop session may open on, launch or quit (RFC 0016 G1, G3,
// G4, section 2.4; RFC 0025 section 1.3). A pure decision over the lists, the
// high-reach table, the clock and the channel state, so every row tests
// without a desktop.
//
// Verdict table v2 (RFC 0025 section 1.3, first match wins):
//   R1  Built-in Permaban, Browxai's own family           refuse desktop-app-self
//   R2  Built-in Permaban, any other entry                refuse desktop-app-permabanned
//   R3  Person's Permaban (BROWX_DESKTOP_PERMABAN / file) refuse desktop-app-permabanned
//   R4  Permanent Allow from file, not high-reach         allow
//   R5  Permanent Allow from file, high-reach             allow + audit + notice (P8); confirm when highReachAlwaysAllow=false
//   R6  Permanent Allow from env, not high-reach          allow
//   R7  Permanent Allow from env, high-reach              confirm (box hidden, before & after P8)
//   R8  High-reach, not on Permanent Allow (or expired)   confirm (appChannel); refuse high-reach (else)
//   R9  Any other app                                     confirm (box offered on appChannel)
//
// Pre-P5 / non-app-channel safety (RFC 0025 line 391): default-prompt (rows R8
// and R9 without a Permanent Allow entry) only activates when `appChannel` is
// true (advertised by a P5+ app that authenticates every desktop open). Without
// it, an empty allowlist refuses `desktop-app-not-allowlisted`, an unlisted
// high-reach app refuses `desktop-app-high-reach`, and `rememberable` is never
// offered.
//
// Built-in bans (desktop-permaban.ts) and person bans (BROWX_DESKTOP_PERMABAN)
// apply in every mode and override Permanent Allow with no prompt.
//
// What "Permanent Allow" means to a person: the app shows it as "Apps that open
// without asking". It never decides whether an app is allowed. Every app that is
// not blocked is allowed; the list only decides whether a person is asked first.
// A high-reach app the person added from Settings (R5) opens with no prompt, an
// audit line and a passive notice; one listed only through the environment (R7)
// still asks.

import type { DesktopAppVerb, DesktopAppVerdict, DesktopPlatform } from "../../desktop-types.js";
import { APPS_ENV, notAllowlistedError, onDesktopList } from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { highReachCategory } from "./desktop-high-reach.js";
import {
  desktopIdentityKey,
  formatIdentity,
  sameIdentity,
  type DesktopIdentity,
} from "./desktop-identity.js";
import { builtInBan, permabanRefusal, personPermabanRefusal } from "./desktop-permaban.js";

/** Browxai's own bundle ids that ship today: the app with the companion window,
 *  and the desktop helper. The app's Swift settings model copies this list.
 *  The policy refuses the whole `com.kalebtec.browxai` family, of which these
 *  are two members. */
export const BROWXAI_SELF_BUNDLE_IDS: readonly string[] = [
  "com.kalebtec.browxai",
  "com.kalebtec.browxai.desktop-helper",
];

/** Default high-reach "Always allow" expiry window in days (RFC 0025 section 1.4, Q6). */
export const DESKTOP_HIGH_REACH_EXPIRY_DAYS = 30;

/** Inputs beyond the base allowlist for verdict table v2 (RFC 0025 section 1.3). */
export interface DesktopPolicyOptions {
  /** Person's permaban list (BROWX_DESKTOP_PERMABAN / settings file). Additive
   *  over built-in bans; always enforced regardless of `appChannel`. */
  permaban?: readonly DesktopIdentity[];
  /** Permanent Allow entries that came from the app's settings file
   *  (BROWX_DESKTOP_APPS_SOURCE plus live `remember: "saved"` entries). */
  fileAllows?: readonly DesktopIdentity[];
  /** Expiry timestamps in unix ms, keyed by `desktopIdentityKey(id)`. Applies
   *  to high-reach file entries only; normal entries never expire. */
  expires?: ReadonlyMap<string, number>;
  /** Clock in unix ms for expiry checks. Defaults to `Date.now()`. */
  nowMs?: number;
  /** True only when the P5+ app operator channel is connected (owner auth on
   *  every desktop open). Default false keeps pre-P5 fail-closed behavior. */
  appChannel?: boolean;
  /** Enables RFC 0025 Slice P8 high-reach "Always allow" (with no expiry, per
   *  owner ruling 2026-12-07). Defaults to true; injectable as false so pre-P8
   *  verdict goldens stay tested alongside P8 R5/R8 goldens. */
  highReachAlwaysAllow?: boolean;
  /** The app the calling session was approved for. Permits polite `quit` for
   *  that app even when it is not on Permanent Allow (RFC 0025 section 1.3). */
  approvedForSession?: DesktopIdentity;
  /** True when the installed app is unsigned (RFC 0025 section 4 and Q9:
   *  unsigned apps show a warning and never offer "Always allow"). */
  unsigned?: boolean;
  /** True when the app is currently in prompt cooldown (RFC 0025 section 4). */
  inCooldown?: boolean;
}

export interface RememberableInput {
  appChannel: boolean;
  source: "file" | "env" | "none";
  category?: string;
  highReachAlwaysAllow?: boolean;
  unsigned?: boolean;
  inCooldown?: boolean;
}

/** Whether a desktop prompt may offer the "Always allow" checkbox (RFC 0025
 *  sections 1.1, 1.3, 4 and Q9). Pure decision over the prompt's facts:
 *  - hidden when not on the app channel, unsigned, or in cooldown;
 *  - hidden for env-listed high-reach apps (R7), before and after P8;
 *  - hidden for unlisted/expired high-reach apps (R8) until P8;
 *  - offered for normal apps on the app channel (R9). */
export function isDesktopRememberable(input: RememberableInput): boolean {
  if (!input.appChannel) return false;
  if (input.unsigned) return false;
  if (input.inCooldown) return false;
  if (input.category !== undefined) {
    if (input.source === "env") return false;
    return input.highReachAlwaysAllow ?? true;
  }
  return true;
}

/** Whether `id` names one of Browxai's own processes: any id in the
 *  `com.kalebtec.browxai` family on macOS, the desktop helper elsewhere. */
export function isBrowxaiSelf(id: DesktopIdentity): boolean {
  return builtInBan(id)?.self === true;
}

/** Whether `id` is on the built-in block list, Browxai's own family included. */
export function isBuiltInBanned(id: DesktopIdentity): boolean {
  return builtInBan(id) !== undefined;
}

function refuse(identity: string, error: DesktopError): DesktopAppVerdict {
  return {
    kind: "refuse",
    identity,
    code: error.code,
    error: error.message,
    ...(error.detail ? { detail: error.detail } : {}),
  };
}

function highReachConfirmWhy(verb: DesktopAppVerb, category: string): string {
  const asks =
    verb === "launch" ? "every launch asks a person" : "every session open asks a person";
  return `on the built-in high-reach list (${category}), so ${asks}`;
}

export function desktopAppVerdict(
  verb: DesktopAppVerb,
  id: DesktopIdentity,
  apps: readonly DesktopIdentity[],
  platform: DesktopPlatform,
  options: DesktopPolicyOptions = {},
): DesktopAppVerdict {
  const identity = formatIdentity(id);
  const listed = onDesktopList(apps, id);

  // R1 and R2: built-in Permaban always wins, even over Permanent Allow and person Permaban.
  const ban = builtInBan(id);
  if (ban) return refuse(identity, permabanRefusal(ban, id, verb, listed));

  // R3: person's Permaban (BROWX_DESKTOP_PERMABAN / settings file) overrides Permanent Allow.
  const permaban = options.permaban ?? [];
  if (onDesktopList(permaban, id)) {
    return refuse(identity, personPermabanRefusal(id, verb, listed));
  }

  const appChannel = options.appChannel === true;
  const highReachAlwaysAllow = options.highReachAlwaysAllow ?? true;
  const fileAllows = options.fileAllows ?? [];
  const inFile = listed && onDesktopList(fileAllows, id);
  const category = highReachCategory(id);
  const nowMs = options.nowMs ?? Date.now();
  const expiryMs = options.expires?.get(desktopIdentityKey(id));
  // RFC 0025 section 1.4: normal (non-high-reach) entries do not expire; an
  // expired high-reach file entry is treated as absent and falls through to R8.
  const fileHighReachExpired =
    inFile && category !== undefined && expiryMs !== undefined && nowMs >= expiryMs;

  // R4: Permanent Allow from the file, not high-reach.
  if (inFile && category === undefined) {
    return verb === "quit"
      ? { kind: "allow", identity }
      : { kind: "allow", identity, openNoticeVia: "always-allow" };
  }

  // R5: Permanent Allow from the file, high-reach, not expired.
  // SECURITY (RFC 0025 P8): Silent R5 allow requires BOTH `highReachAlwaysAllow`
  // AND an authenticated `desktop-prompt-v2` app channel (`appChannel === true`),
  // so no headless, no-channel, or pre-v2 daemon (on any OS) can ever silently
  // open a high-reach app without an active authenticated app channel for
  // passive notices. Without `appChannel`, R5 refuses `desktop-app-needs-person`.
  if (inFile && category !== undefined && !fileHighReachExpired) {
    if (verb === "quit") return { kind: "allow", identity };
    if (!appChannel) {
      return refuse(
        identity,
        new DesktopError(
          DESKTOP_EXTRA_CODES.needsPerson,
          `"${identity}" is ${highReachConfirmWhy(verb, category)}, and no authenticated desktop approval channel is connected.`,
        ),
      );
    }
    if (highReachAlwaysAllow) {
      return {
        kind: "allow",
        identity,
        openNoticeVia: "always-allow-high-reach",
        audit: true,
        category,
      };
    }
    return {
      kind: "confirm",
      identity,
      why: highReachConfirmWhy(verb, category),
      category,
    };
  }

  // R6 and R7: Permanent Allow from the env (not file-sourced).
  if (listed && !inFile) {
    if (category === undefined || verb === "quit") return { kind: "allow", identity };
    // R7: high-reach from env always prompts with box hidden, before and after P8.
    return {
      kind: "confirm",
      identity,
      why: highReachConfirmWhy(verb, category),
      category,
    };
  }

  // Not on Permanent Allow (or expired file high-reach entry).
  if (verb === "quit") {
    if (options.approvedForSession && sameIdentity(options.approvedForSession, id)) {
      return { kind: "allow", identity };
    }
    if (!appChannel && apps.length === 0) {
      return refuse(identity, notAllowlistedError(platform));
    }
    if (!appChannel && category !== undefined && !fileHighReachExpired) {
      return refuse(
        identity,
        new DesktopError(
          DESKTOP_EXTRA_CODES.highReach,
          `"${identity}" is on the built-in high-reach list (${category}) and not on ${APPS_ENV}, ` +
            `so ${verb} is refused. The operator can list it there exactly; every session open ` +
            "on it still asks a person.",
        ),
      );
    }
    return refuse(
      identity,
      new DesktopError(
        DESKTOP_CODES.notAllowlisted,
        `"${identity}" is not on ${APPS_ENV}, and a desktop session only quits apps on it.`,
      ),
    );
  }

  // Pre-P5 / no app channel: fail closed (RFC 0025 line 391).
  if (!appChannel) {
    if (apps.length === 0) return refuse(identity, notAllowlistedError(platform));
    if (category !== undefined) {
      return refuse(
        identity,
        new DesktopError(
          DESKTOP_EXTRA_CODES.highReach,
          `"${identity}" is on the built-in high-reach list (${category}) and not on ${APPS_ENV}, ` +
            `so ${verb} is refused. The operator can list it there exactly; every session open ` +
            "on it still asks a person.",
        ),
      );
    }
    return { kind: "confirm", identity, why: `not on ${APPS_ENV}` };
  }

  // R8: high-reach, not on Permanent Allow (or expired), behind the app channel.
  if (category !== undefined) {
    const rememberable = isDesktopRememberable({
      appChannel: true,
      source: "none",
      category,
      highReachAlwaysAllow,
      unsigned: options.unsigned,
      inCooldown: options.inCooldown,
    });
    return {
      kind: "confirm",
      identity,
      why: highReachConfirmWhy(verb, category),
      category,
      // RFC 0025 P8 (owner ruling 2026-12-07): high-reach "Always allow" has no
      // expiry, so R8 offers rememberable without expiryDays.
      ...(rememberable ? { rememberable: true } : {}),
      ...(fileHighReachExpired ? { expired: true } : {}),
    };
  }

  // R9: any other app, behind the app channel.
  const rememberable = isDesktopRememberable({
    appChannel: true,
    source: "none",
    unsigned: options.unsigned,
    inCooldown: options.inCooldown,
  });
  return {
    kind: "confirm",
    identity,
    why: `not on ${APPS_ENV}`,
    ...(rememberable ? { rememberable: true } : {}),
  };
}
