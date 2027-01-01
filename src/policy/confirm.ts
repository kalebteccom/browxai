// Confirmation hooks —  policy. Routes potentially-irreversible operations
// through `await_human({kind:"confirm"})` before they dispatch. See `docs/threat-model.md`
// "The capability set" → confirm_required.
//
// Hooks defined:
//   - navigate_off_allowlist: navigate() to a URL outside BROWX_ALLOWED_ORIGINS
//   - byob_action: a held tool call in an attached session (desktop, Android or Electron)
//   - native_device_app: app_launch / app_install of an app a real phone's
//     allowlist sends to a person (RFC 0014 G3). Never pre-approvable.
//   - native_desktop_app: a desktop-app session, launch or attach on an app the
//     desktop allowlist sends to a person (RFC 0016 G3). Never pre-approvable.
//   - native_secret_type: a blind `<NAME>` fill into a native password field
//     (RFC 0019 D4). Always asked on a real phone. Never pre-approvable.
//   - file_download / file_upload: (slot reserved; future tools)
//
// Configuring via env: BROWX_CONFIRM_REQUIRED (handled in src/util/capabilities.ts).

import { blockedByPattern, isOriginAllowed, type OriginPolicy } from "./origin.js";
import type { ConfirmHook } from "../util/capabilities.js";
import { HUMAN_CANCELLED, type BrowxBridge } from "../helper/bridge.js";
import type {
  OperatorGrant,
  OperatorPrompt,
  OperatorRemember,
} from "../helper/operator-channel.js";
import { log } from "../util/logging.js";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import { DESKTOP_PERSON_WAIT_MS, personWaitFailureReason } from "./person-wait.js";
import { desktopAppPrompt } from "./desktop-app-prompt.js";
import { deviceAppPrompt } from "./device-app-prompt.js";

export interface ConfirmContext {
  hooks: ReadonlySet<ConfirmHook>;
  policy: OriginPolicy;
  bridge: BrowxBridge | null;
  /** True iff the session the call runs in is attached (`mode: "attached"`).
   *  Read per session: a managed session on a server that also attaches is false. */
  isByob: boolean;
  /** Pre-approvals from `approve_actions`. When a scope is granted, confirm
   *  hooks for that scope auto-approve without asking the human. Granting is
   *  gated on the off-by-default `self-approval` capability, because the agent
   *  whose actions the hook is meant to stop is the one calling the tool. */
  approvals?: ApprovalStore;
  /** The session the call runs in. A session-scoped operator grant is stored
   *  and matched under it. */
  sessionId?: string;
  /** False when an initialized MCP host cannot show DevTools confirm tickets
   *  during an in-flight tool call (no TTY stderr; browxai does not yet
   *  implement MCP `elicitInput`). Undefined keeps the DevTools isolated-world
   *  path for in-process callers and tests. */
  hasInteractiveConfirmHost?: () => boolean;
}

/**
 * session-scoped pre-approvals. The non-Claude verification path
 * surfaced that `__browx.confirm(true)` is operator-driven — a non-Claude MCP
 * client can't drive it from inside a blocked action call. This store lets
 * the client pre-approve confirm scopes for a TTL window. Each grant +
 * consume is logged for audit.
 *
 * Pre-approval is *not* an override; the confirm hook still runs, finds the
 * grant, and returns ok:true with `reason: "pre-approved"`. The human channel
 * is the fallback when no pre-approval covers the scope. The only writer is
 * `approve_actions`, behind the `self-approval` capability.
 */
export class ApprovalStore {
  /** Workspace grants (`approve_actions`, an operator `workspace` grant) cover
   *  every session of this process. Session grants cover one session id. The
   *  two never merge: a session grant is checked first and falls through to the
   *  workspace grant. Nothing is wider than the process's one workspace. */
  private grants = new Map<
    string,
    {
      scope: ConfirmHook;
      sessionId?: string;
      expiresAt: number;
      grantedAt: number;
      uses: number;
    }
  >();

  private static key(scope: ConfirmHook, sessionId?: string): string {
    return sessionId === undefined ? `w:${scope}` : `s:${scope}:${sessionId}`;
  }

  /** Grant a scope for `ttlSeconds`. Overwrites any prior grant for the same
   *  scope and session. With `sessionId` the grant covers that session only. */
  grant(scope: ConfirmHook, ttlSeconds: number, sessionId?: string): void {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const expiresAt = Date.now() + ttl * 1000;
    this.grants.set(ApprovalStore.key(scope, sessionId), {
      scope,
      ...(sessionId !== undefined ? { sessionId } : {}),
      expiresAt,
      grantedAt: Date.now(),
      uses: 0,
    });
    log.info(
      `approve_actions: scope="${scope}"${sessionId !== undefined ? ` session="${sessionId}"` : ""} ttl=${ttl}s expires=${new Date(expiresAt).toISOString()}`,
    );
  }

  /** Revoke a previously-granted workspace scope. Returns true if a live grant existed. */
  revoke(scope: ConfirmHook): boolean {
    const had = this.grants.delete(ApprovalStore.key(scope));
    if (had) log.info(`approve_actions: revoked scope="${scope}"`);
    return had;
  }

  /** Drop every grant held by one session. Run when the session closes, so a
   *  later session that reuses the id does not inherit it. */
  revokeSession(sessionId: string): number {
    let n = 0;
    for (const [key, g] of this.grants) {
      if (g.sessionId !== sessionId) continue;
      this.grants.delete(key);
      n++;
    }
    return n;
  }

  /** Check (and consume) a grant. Returns true when an unexpired grant covers
   *  the scope for this session, or for the whole workspace — the call is counted
   *  toward audit. Returns false (and evicts the grant) when the grant has expired. */
  consume(scope: ConfirmHook, sessionId?: string): boolean {
    if (sessionId !== undefined && this.take(ApprovalStore.key(scope, sessionId), scope)) {
      return true;
    }
    return this.take(ApprovalStore.key(scope), scope);
  }

  private take(key: string, scope: ConfirmHook): boolean {
    const grant = this.grants.get(key);
    if (!grant) return false;
    if (Date.now() > grant.expiresAt) {
      this.grants.delete(key);
      log.info(`approve_actions: scope="${scope}" expired`);
      return false;
    }
    grant.uses++;
    return true;
  }

  /** Snapshot of live grants for audit / `list_approvals` style tooling. */
  list(): Array<{
    scope: ConfirmHook;
    sessionId?: string;
    grantedAt: number;
    expiresAt: number;
    uses: number;
    remainingMs: number;
  }> {
    const now = Date.now();
    const out: ReturnType<ApprovalStore["list"]> = [];
    for (const grant of this.grants.values()) {
      if (now > grant.expiresAt) continue;
      out.push({
        scope: grant.scope,
        ...(grant.sessionId !== undefined ? { sessionId: grant.sessionId } : {}),
        grantedAt: grant.grantedAt,
        expiresAt: grant.expiresAt,
        uses: grant.uses,
        remainingMs: grant.expiresAt - now,
      });
    }
    return out;
  }
}

export interface ConfirmDecision {
  /** Action proceeds if true. */
  ok: boolean;
  /** Short reason (logged). */
  reason: string;
  /** True iff a human confirmation was sought. */
  asked: boolean;
  /** Result of the app's "Always allow" write on a rememberable desktop prompt. */
  remember?: OperatorRemember;
}

/** True when a failed ConfirmDecision came from an explicit operator denial or
 *  an invalid `remember` answer (RFC 0025 section 3.6 treats an invalid
 *  `remember` answer as an immediate deny, so both count consistently toward
 *  the 3-denial prompt cooldown), as opposed to a timeout, dropped channel or
 *  missing hook. */
export function isConfirmDenial(decision: ConfirmDecision): boolean {
  if (decision.ok || !decision.asked) return false;
  return (
    decision.reason === "human-declined" ||
    decision.reason.startsWith("invalid-answer:") ||
    decision.reason.startsWith("native_desktop_app: the operator denied ") ||
    decision.reason.startsWith("native_desktop_app: invalid-answer:")
  );
}

/**
 * Decide whether navigate() may proceed. If the URL is on-allowlist (or there's no
 * allowlist), proceeds without asking. If off-allowlist:
 *   - if `navigate_off_allowlist` is in `hooks`, asks for human confirm via the bridge;
 *   - otherwise proceeds with a stderr warning.
 *
 * Returns `{ ok: false }` only when the human declined; never auto-denies (this is
 * defense-in-depth, not a boundary).
 */
export async function confirmNavigation(
  url: string,
  ctx: ConfirmContext,
  signal?: AbortSignal,
): Promise<ConfirmDecision> {
  if (isOriginAllowed(url, ctx.policy)) {
    return { ok: true, reason: "on-allowlist", asked: false };
  }
  const blockedBy = blockedByPattern(url, ctx.policy);
  // The log shows the URL without userinfo, query values or fragment. The
  // operator prompt below carries the full URL to the operator channel, which
  // redacts on its own.
  const shown = redactUrlForLog(url);
  if (!ctx.hooks.has("navigate_off_allowlist")) {
    log.warn(
      blockedBy !== null
        ? `navigate: ${shown} is blocked by BROWX_BLOCKED_ORIGINS entry "${blockedBy}"; no confirm hook set, proceeding`
        : `navigate: ${shown} is off the allowed-origins list; no confirm hook set, proceeding`,
    );
    return { ok: true, reason: "off-allowlist; no hook", asked: false };
  }
  if (ctx.approvals?.consume("navigate_off_allowlist", ctx.sessionId)) {
    return { ok: true, reason: "pre-approved", asked: false };
  }
  return askHuman(
    ctx,
    "off-allowlist",
    `confirm navigate (off-allowlist): ${shown}`,
    {
      kind: "approval",
      scope: "navigate_off_allowlist",
      tool: "navigate",
      summary: `navigate to ${url} (off the allowed-origins list)`,
      grantable: "navigate_off_allowlist",
    },
    undefined,
    signal,
  );
}

/**
 * Check the URL a navigation landed on. A redirect can end on an origin the
 * requested URL did not name, so the same policy runs again on the final URL.
 * When the landing origin is the requested one, the first decision stands.
 * The navigation has already happened by then, so a refusal here reports the
 * landing URL and leaves the page where it is.
 */
export async function confirmLanding(
  requested: string,
  landed: string,
  ctx: ConfirmContext,
  signal?: AbortSignal,
): Promise<ConfirmDecision> {
  if (landed === "about:blank" || originOf(requested) === originOf(landed)) {
    return { ok: true, reason: "landed on requested origin", asked: false };
  }
  return confirmNavigation(landed, ctx, signal);
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Decide whether a generic action may proceed in BYOB mode. Returns ok:true when not
 * in BYOB, or when the hook isn't set. Otherwise blocks on human confirm.
 *
 * Note: this is a *coarse* gate — every action in BYOB hits it. In practice most
 * adopters either set the hook (and confirm once per session) or omit it (and trust
 * the BYOB attach decision they already opted into).
 */
export async function confirmByobAction(
  toolName: string,
  ctx: ConfirmContext,
  signal?: AbortSignal,
): Promise<ConfirmDecision> {
  if (!ctx.isByob) return { ok: true, reason: "not byob", asked: false };
  if (!ctx.hooks.has("byob_action")) {
    return { ok: true, reason: "byob; no confirm hook", asked: false };
  }
  if (ctx.approvals?.consume("byob_action", ctx.sessionId)) {
    return { ok: true, reason: "pre-approved", asked: false };
  }
  return askHuman(
    ctx,
    "byob",
    `confirm byob ${toolName}`,
    {
      kind: "approval",
      scope: "byob_action",
      tool: toolName,
      summary: `${toolName} on an attached browser`,
      grantable: "byob_action",
    },
    undefined,
    signal,
  );
}

/** One never-grantable hold: the hook, where the action lands, and the list the
 *  operator edits to stop the prompt. The two native app hooks share every rule
 *  and differ only in these words. */
interface PersonOnlyHold {
  hook: "native_device_app" | "native_desktop_app";
  /** The log label `askHuman` prints. */
  label: string;
  /** Where the action lands, as a phrase: "on a phone". */
  where: string;
  /** The same place in the operator's summary line. */
  summaryWhere: string;
  /** What the operator can do instead of answering. */
  fix: (appId: string) => string;
  /** A wait shorter than the generic 5 minutes, with its own refusal wording.
   *  Absent keeps the generic wait and wording. */
  waitMs?: number;
  /** The operator prompt, when the hold has its own builder. Absent builds the
   *  generic approval from the summary words above. */
  prompt?: (toolName: string, appId: string, why: string, facts: PersonOnlyFacts) => OperatorPrompt;
}

/** Trusted facts about the app a hold asks on, from the engine's own tables. */
export interface PersonOnlyFacts {
  /** The app's built-in high-reach category. Absent when it has none. */
  category?: string;
  /** True when the prompt may offer "Always allow" (RFC 0025 section 3.6). */
  rememberable?: boolean;
  /** Expiry window in days for a high-reach "Always allow" (after P8). */
  expiryDays?: number;
}

const DEVICE_HOLD: PersonOnlyHold = {
  hook: "native_device_app",
  label: "native-device-app",
  where: "on a phone",
  summaryWhere: "on the allowlisted phone",
  fix: (appId) =>
    `Ask the operator to list "${appId}" in the device app allowlist (BROWX_IOS_DEVICE_APPS or ` +
    "BROWX_ANDROID_DEVICE_APPS) if the agent should reach it.",
  // The same summary as the generic approval, plus the app id in its own `app`
  // field, so the app answering it can name the app on the phone.
  prompt: (toolName, appId, why) => deviceAppPrompt(toolName, appId, why),
};

const DESKTOP_HOLD: PersonOnlyHold = {
  hook: "native_desktop_app",
  label: "native-desktop-app",
  where: "on the desktop",
  summaryWhere: "on this desktop",
  fix: (appId) =>
    `Ask the operator to list "${appId}" in BROWX_DESKTOP_APPS if the agent should reach it. ` +
    "An app on the built-in high-reach list still asks a person at every session open.",
  // The same bound the session open has, so a launch that nobody answers
  // refuses inside the 120 seconds a `browxai call` waits.
  waitMs: DESKTOP_PERSON_WAIT_MS,
  // The builder the session open uses, so a launch carries the same trusted
  // `app` and `category` and the app answering it asks for the same proof.
  prompt: (toolName, appId, why, facts) =>
    desktopAppPrompt(toolName, { identity: appId, why, ...facts }),
};

/**
 * Stricter than the other hooks, in three ways. Without the hook in
 * BROWX_CONFIRM_REQUIRED the call refuses; it never proceeds unasked. No
 * pre-approval counts: the agent whose action this holds must not be the one
 * that approves it, so `approve_actions` and its store are not consulted. And
 * an approval carries no grant: a person answers every call.
 */
async function confirmPersonOnly(
  hold: PersonOnlyHold,
  toolName: string,
  appId: string,
  why: string,
  ctx: ConfirmContext,
  facts: PersonOnlyFacts = {},
): Promise<ConfirmDecision> {
  const { hook, where } = hold;
  const fix = hold.fix(appId);
  if (!ctx.hooks.has(hook)) {
    return {
      ok: false,
      reason: `${hook}: "${appId}" is ${why}, and ${hook} is not in BROWX_CONFIRM_REQUIRED, so ${toolName} refuses ${where}. ${fix}`,
      asked: false,
    };
  }
  if (!ctx.bridge || !ctx.bridge.humanChannelAvailable()) {
    return {
      ok: false,
      reason: `${hook}: "${appId}" is ${why}, so ${toolName} ${where} needs a person's approval, and this session has no human channel to ask on. ${fix}`,
      asked: false,
    };
  }
  const { waitMs } = hold;
  const bridge = ctx.bridge;
  const bounded: AskBound | undefined =
    waitMs === undefined
      ? undefined
      : {
          waitMs,
          failure: (err) => {
            const connected = bridge.operatorConnected();
            return `${hook}: ${personWaitFailureReason(err, {
              tool: toolName,
              appId,
              waitMs,
              ...(connected !== undefined ? { connected } : {}),
              outcome: `${toolName} did not run`,
            })}`;
          },
        };
  return askHuman(
    ctx,
    hold.label,
    `confirm ${toolName} ${where}: ${appId} (${why})`,
    hold.prompt?.(toolName, appId, why, facts) ?? {
      kind: "approval",
      scope: hook,
      tool: toolName,
      summary: `${toolName} "${appId}" ${hold.summaryWhere} (${why})`,
    },
    bounded,
  );
}

/**
 * Decide whether an `app_launch` or `app_install` on a real phone may proceed
 * for an app the phone's allowlist sends to a person: one off
 * BROWX_IOS_DEVICE_APPS, or an Apple system app listed on it (RFC 0014 G3, G4).
 * The rules are `confirmPersonOnly`'s.
 */
export function confirmNativeDeviceApp(
  toolName: string,
  appId: string,
  why: string,
  ctx: ConfirmContext,
): Promise<ConfirmDecision> {
  return confirmPersonOnly(DEVICE_HOLD, toolName, appId, why, ctx);
}

/**
 * Decide whether a desktop-app session may open on, launch or attach to an app
 * the desktop allowlist sends to a person: one off BROWX_DESKTOP_APPS, or one on
 * the built-in high-reach list that the operator listed exactly (RFC 0016 G3,
 * G4). The rules are `confirmPersonOnly`'s, so `approve_actions` can never grant
 * it and no answer carries a grant. `appId` is the identity the engine resolved
 * and `facts.category` its high-reach category. Both reach the prompt as
 * trusted fields, so a launch of a high-reach app asks for the same proof as an
 * open of it.
 */
export function confirmNativeDesktopApp(
  toolName: string,
  appId: string,
  why: string,
  ctx: ConfirmContext,
  facts: PersonOnlyFacts = {},
): Promise<ConfirmDecision> {
  return confirmPersonOnly(DESKTOP_HOLD, toolName, appId, why, ctx, facts);
}

/** What a person sees before a blind secret fill: the alias, the app and the
 *  field. Never the value, never its length. */
export interface NativeSecretPrompt {
  /** The `<NAME>` alias as the agent passed it. */
  alias: string;
  /** The app the field belongs to, as the foreground fence read it. */
  appId: string;
  /** The ref or selector the agent targeted. */
  field: string;
  /** True on a real phone, where a person answers every call. */
  physical: boolean;
}

/**
 * Decide whether a blind secret fill may type into a native password field
 * (RFC 0019 D4). On a real phone a person answers every call whatever
 * BROWX_CONFIRM_REQUIRED says. On an emulator or a simulator a person answers
 * only when `native_secret_type` is listed there. As with `confirmPersonOnly`,
 * no pre-approval counts, `approve_actions` cannot grant the scope, an answer
 * carries no grant, and no human channel means a refusal.
 */
export async function confirmNativeSecretType(
  prompt: NativeSecretPrompt,
  ctx: ConfirmContext,
): Promise<ConfirmDecision> {
  const hook: ConfirmHook = "native_secret_type";
  if (!prompt.physical && !ctx.hooks.has(hook)) {
    return { ok: true, reason: "emulator; no hook", asked: false };
  }
  const what = `type ${prompt.alias} into ${prompt.field} in "${prompt.appId}"`;
  if (!ctx.bridge || !ctx.bridge.humanChannelAvailable()) {
    return {
      ok: false,
      reason: `${hook}: ${what} needs a person's approval, and this session has no human channel to ask on.`,
      asked: false,
    };
  }
  return askHuman(ctx, "native-secret-type", `confirm fill: ${what}`, {
    kind: "approval",
    scope: hook,
    tool: "fill",
    summary: `fill: ${what}`,
  });
}

/** Extend the confirm scope the operator approved, when the answer carried a
 *  grant. A session grant needs the session id; without one it is dropped, never
 *  widened to the workspace. */
function applyGrant(ctx: ConfirmContext, scope: ConfirmHook, grant: OperatorGrant): void {
  if (!ctx.approvals) return;
  if (grant.scope === "workspace") ctx.approvals.grant(scope, grant.ttlSeconds);
  else if (ctx.sessionId !== undefined) ctx.approvals.grant(scope, grant.ttlSeconds, ctx.sessionId);
}

/** The generic wait for a confirm hook's answer. */
export const CONFIRM_WAIT_MS = 5 * 60_000;

/** A scope's own wait, and the refusal it gives when that wait ends with no
 *  answer. Only `native_desktop_app` has one. */
interface AskBound {
  waitMs: number;
  failure: (err: unknown) => string;
}

/** Actionable next steps when an initialized MCP client has no operator channel
 *  and cannot see a DevTools ticket during an in-flight tool call. */
function noInteractiveChannelHint(operator: OperatorPrompt): string {
  if (operator.kind !== "approval") {
    return "Enable operator-channel (Browxai app or daemon), or run with a TTY stderr to read the DevTools ticket.";
  }
  if (operator.scope === "byob_action") {
    return 'Enable operator-channel (Browxai app or daemon), remove "byob_action" from BROWX_CONFIRM_REQUIRED, or add "self-approval" to BROWX_CAPABILITIES and call approve_actions({ scopes: ["byob_action"], ttlSeconds }).';
  }
  if (
    operator.scope === "native_device_app" ||
    operator.scope === "native_desktop_app" ||
    operator.scope === "native_secret_type"
  ) {
    return "Enable operator-channel (Browxai app or daemon) to approve this action.";
  }
  return `Enable operator-channel (Browxai app or daemon), or remove "${operator.scope}" from BROWX_CONFIRM_REQUIRED.`;
}

/** Block on the human channel for a yes/no. Fails closed when the session has
 *  no bridge or no human channel (an engine without CDP and no operator
 *  channel), or when an initialized MCP host has no interactive channel to show
 *  the DevTools ticket: nothing the page can reach may stand in for the human. */
async function askHuman(
  ctx: ConfirmContext,
  label: string,
  /** The line written to the log. Callers redact any URL in it first. */
  prompt: string,
  operator: OperatorPrompt,
  bound?: AskBound,
  signal?: AbortSignal,
): Promise<ConfirmDecision> {
  if (!ctx.bridge || !ctx.bridge.humanChannelAvailable()) {
    return {
      ok: false,
      reason: `${label}: this session has no human channel to confirm on, so the action was blocked. Use a chromium session, or ask the operator to remove the hook from BROWX_CONFIRM_REQUIRED.`,
      asked: false,
    };
  }
  if (ctx.bridge.usesOperatorChannel?.() !== true && ctx.hasInteractiveConfirmHost?.() === false) {
    return {
      ok: false,
      reason: `${label}: blocked because this MCP client has no interactive confirm channel (no operator-channel and stderr is not a TTY), so the action did not run. ${noInteractiveChannelHint(operator)}`,
      asked: false,
    };
  }
  const ticket = ctx.bridge.newTicket();
  log.info(`${prompt} → ${ctx.bridge.answerHint(`__browx.confirm(true, "${ticket}")`)}`);
  try {
    const waitMs = bound?.waitMs ?? CONFIRM_WAIT_MS;
    const sig = await (signal
      ? ctx.bridge.awaitSignal("respond", waitMs, ticket, operator, { signal })
      : ctx.bridge.awaitSignal("respond", waitMs, ticket, operator));
    const value =
      sig.data && typeof sig.data === "object" && "value" in (sig.data as Record<string, unknown>)
        ? (sig.data as { value: unknown }).value
        : sig.data;
    if (sig.remember !== undefined) {
      const validRemember =
        value === true &&
        operator.kind === "approval" &&
        operator.rememberable === true &&
        (sig.remember === "saved" || sig.remember === "failed");
      if (!validRemember) {
        return {
          ok: false,
          reason: "invalid-answer: unexpected remember value",
          asked: true,
        };
      }
    }
    if (value !== true) return { ok: false, reason: "human-declined", asked: true };
    if (sig.grant && operator.kind === "approval" && operator.grantable) {
      applyGrant(ctx, operator.grantable, sig.grant);
    }
    return {
      ok: true,
      reason: "human-approved",
      asked: true,
      ...(sig.remember !== undefined ? { remember: sig.remember } : {}),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (signal?.aborted || message.startsWith(`${HUMAN_CANCELLED}:`)) {
      return {
        ok: false,
        reason: `${HUMAN_CANCELLED}: confirm prompt cancelled before a person answered, so the action did not run.`,
        asked: true,
      };
    }
    if (bound) return { ok: false, reason: bound.failure(e), asked: true };
    return {
      ok: false,
      reason: `confirm prompt timed out or failed (${message}), so the action did not run. Ask the operator to answer the prompt, then call again.`,
      asked: true,
    };
  }
}
