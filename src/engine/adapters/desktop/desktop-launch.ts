// Opening a desktop-app session (RFC 0016 sections 2 and 8). One function for
// all three engine kinds, in a fixed order, so the cheapest refusal that applies
// is always the one an agent sees and nothing reaches the helper before policy
// has said yes:
//
//   0. `native-desktop`: checked by the session factory before this runs
//      (`EngineEntry.requiresCapability`), so nothing here runs without it.
//   1. OS: a kind on the wrong OS refuses with `<kind>-os-unsupported`.
//   2. Mode: a desktop session is always managed. Incognito and attached refuse.
//   3. Settings: every variable parses, or the session refuses (fail closed).
//  3a. Block list: a target on the built-in block list refuses with
//      `desktop-app-permabanned` or `desktop-app-self`, listed or not.
//   4. Allowlist: empty refuses with `desktop-app-not-allowlisted`.
//   5. Target: BROWX_DESKTOP_APP, or the only listed app.
//   6. App policy: allow, ask a person on the operator channel, or refuse
//      (G3, G4). With no operator channel, asking a person refuses.
//   7. Helper: connect, `hello`, protocol version, permissions, Stop state.
//   8. Instance: exactly one running instance of the target, by identity.
//   9. Lease: one session per pid (G12).
//  10. Web accessibility tree: for an app on BROWX_DESKTOP_AX_TREE_APPS, the
//      helper turns on AXManualAccessibility, and when also on
//      BROWX_DESKTOP_AX_ENHANCED_APPS it turns on AXEnhancedUserInterface
//      (RFC 0021 section 4 and Q5). Close restores both in reverse order before
//      the lease is released, and an open that fails after either call restores
//      too.
// Close also quits what the session launched, when
// BROWX_DESKTOP_QUIT_ON_CLOSE=1 (desktop-quit-on-close.ts).
//
// This build ships no helper, so step 7 refuses with `<kind>-helper-missing` on
// every OS. Tests inject a connector that reaches the fake helper and drive
// every step.

import type { SessionOptions } from "../../../session/types.js";
import { isConfirmDenial, type ConfirmDecision } from "../../../policy/confirm.js";
import { confirmDesktopOpen, desktopOpenWhy } from "../../../policy/desktop-open-confirm.js";
import type { OperatorChannel } from "../../../helper/operator-channel.js";
import { resolveConfirmHooks } from "../../../util/capabilities.js";
import { isRunningInMacosApp } from "../../../util/app-context.js";
import { log } from "../../../util/logging.js";
import {
  DESKTOP_PLATFORM_OF,
  desktopPlatformOf,
  type DesktopDriver,
  type DesktopEngineKind,
  type DesktopHello,
  type DesktopPlatform,
  type DesktopSessionHandle,
} from "../../desktop-types.js";
import {
  AX_TREE_UNTOUCHED,
  enableAxEnhanced,
  enableAxTree,
  type AxTreeOpen,
} from "./desktop-ax-tree.js";
import { treeCeilingFrom } from "./desktop-budget.js";
import {
  APP_ENV,
  axEnhancedAppsFrom,
  axTreeAppsFrom,
  desktopAppsExpiresFrom,
  desktopAppsFrom,
  desktopAppsSourceFrom,
  desktopAppsTeamsFrom,
  desktopPermabanFrom,
  desktopTargetFrom,
  humanIdleMsFrom,
  notAllowlistedError,
  onDesktopList,
  quitOnCloseFrom,
} from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES, DESKTOP_EXTRA_CODES, refusalFrom } from "./desktop-errors.js";
import { SessionDesktopGuard } from "./desktop-guard.js";
import { DesktopLaunchLedger } from "./desktop-quit-on-close.js";
import {
  formatIdentity,
  parseIdentity,
  sameIdentity,
  type DesktopIdentity,
} from "./desktop-identity.js";
import { DESKTOP_LEASES, SessionWindowLock, type DesktopLeaseTable } from "./desktop-lease.js";
import { desktopLimitsFrom } from "./desktop-limits.js";
import { builtInBan, permabanRefusal, personPermabanRefusal } from "./desktop-permaban.js";
import {
  mergeDesktopIdentities,
  resolveEffectiveDesktopLists,
  type DesktopPolicyRuntime,
} from "./desktop-prompt-cooldown.js";
import {
  createMacosSignerVerifyOperation,
  type MacosDesktopSignerVerifier,
} from "./desktop-signer-verify.js";

/** Reaches the helper for one engine kind, or throws `<kind>-helper-missing`. */
export type DesktopConnector = (kind: DesktopEngineKind) => Promise<DesktopDriver>;

/** Asks a person about an app at session open. */
export type DesktopOpenConfirm = (
  identity: string,
  why: string,
  facts: {
    sessionId: string;
    category?: string;
    rememberable?: boolean;
    expiryDays?: number;
    axTree?: boolean;
    backgroundAx?: boolean;
  },
) => Promise<ConfirmDecision>;

export interface DesktopLaunchDeps {
  env?: NodeJS.ProcessEnv;
  hostPlatform?: string;
  connect?: DesktopConnector;
  /** Replaces the default confirm, which asks on `operator`. Tests only. */
  confirm?: DesktopOpenConfirm;
  /** The server's operator channel, the one human channel that needs no
   *  session. Without it an open that needs a person refuses. */
  operator?: OperatorChannel | null;
  leases?: DesktopLeaseTable;
  now?: () => number;
  /** Per-daemon desktop prompt cooldown and live file-derived allow set. */
  runtime?: DesktopPolicyRuntime;
  /** Override verdict table v2 app-channel activation. Defaults to
   *  `operator?.desktopPromptV2?.() === true`. Tests only. */
  appChannel?: boolean;
  /** Override P8 high-reach always-allow activation (default true in P8). Tests only. */
  highReachAlwaysAllow?: boolean;
  /** Override app-context detection for user-facing error hints. Defaults to `isRunningInMacosApp()`. */
  runningInApp?: boolean;
  /** Override macOS signer verification for R4 opens (tests only). */
  verifySigner?: MacosDesktopSignerVerifier;
}

const OS_NAME: Readonly<Record<DesktopPlatform, string>> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

const HELPER_MISSING: Readonly<Record<DesktopEngineKind, string>> = {
  "macos-app":
    "the macos-app engine reaches macOS through the Browxai Desktop Helper inside Browxai.app, " +
    "and this build has no helper to connect to. An npm install never carries the helper; a " +
    "release of the Browxai app that ships it will.",
  "windows-app":
    "the windows-app engine reaches Windows through a signed desktop helper, and this build has " +
    "no helper to connect to.",
  "linux-app":
    "the linux-app engine reaches Linux through a desktop helper over AT-SPI2, and this build " +
    "has no helper to connect to.",
};

/** The connector this build ships: there is no helper yet, on any OS. */
export const missingHelper: DesktopConnector = (kind) =>
  Promise.reject(new DesktopError(`${kind}-helper-missing`, HELPER_MISSING[kind]));

/** At session open there is no session yet, so no session bridge to ask on.
 *  The operator channel needs none, and the prompt goes there when the server
 *  has one. Without it nobody can be asked. The real hook still decides the
 *  wording: without it in BROWX_CONFIRM_REQUIRED the refusal says so, and with
 *  it and no channel the refusal says nobody could be asked. */
function openConfirm(env: NodeJS.ProcessEnv, operator: OperatorChannel | null): DesktopOpenConfirm {
  return (identity, why, facts) =>
    confirmDesktopOpen({ identity, why, ...facts }, { hooks: resolveConfirmHooks(env), operator });
}

function osCheck(kind: DesktopEngineKind, hostPlatform: string): DesktopPlatform {
  const platform = DESKTOP_PLATFORM_OF[kind];
  const host = desktopPlatformOf(hostPlatform);
  if (host === platform) return platform;
  throw new DesktopError(
    `${kind}-os-unsupported`,
    `the ${kind} engine drives ${OS_NAME[platform]} apps and this server runs on ` +
      `${host ? OS_NAME[host] : hostPlatform}. A server drives the desktop it runs on.`,
  );
}

function modeCheck(kind: DesktopEngineKind, opts: SessionOptions): void {
  const mode = opts.launchMode ?? "managed";
  if (mode === "incognito") {
    throw new DesktopError(
      `${kind}-incognito-not-supported`,
      "a desktop app has no second browsing context to isolate into. Open a managed session.",
    );
  }
  if (mode === "byob") {
    throw new DesktopError(
      `${kind}-attach-not-supported`,
      "attached mode joins a browser over CDP. A desktop session attaches to a running allowed " +
        "app on its own: open a managed session (the default mode).",
    );
  }
}

function helloCheck(platform: DesktopPlatform, hello: DesktopHello, runningInApp: boolean): void {
  if (hello.stopped) {
    throw new DesktopError(
      DESKTOP_CODES.stopped,
      runningInApp
        ? "You stopped the desktop helper. Start it again in Browxai to use desktop apps. (helper.not-running)"
        : "You stopped the desktop helper. Restart the helper to use desktop apps. (helper.not-running)",
    );
  }
  if (platform === "macos" && hello.permissions.accessibility !== true) {
    throw new DesktopError(
      DESKTOP_CODES.macosNotTrusted,
      runningInApp
        ? "Browxai Desktop Helper needs Accessibility permission to use desktop apps. " +
            "Allow Accessibility for Browxai Desktop Helper in Browxai, Permissions. " +
            "(permission.accessibility-missing)"
        : "Browxai Desktop Helper needs Accessibility permission to use desktop apps. " +
            "Allow it in System Settings, Privacy and Security, Accessibility, or run " +
            "browxai desktop permissions to check. (permission.accessibility-missing)",
    );
  }
  if (platform === "linux" && hello.permissions.accessibility === false) {
    throw new DesktopError(
      DESKTOP_CODES.linuxNoAccessibility,
      "AT-SPI2 accessibility is not enabled or accessible for the Linux desktop helper. " +
        "Ensure an AT-SPI2 bus is running (DBUS_SESSION_BUS_ADDRESS / org.a11y.Bus) and " +
        "desktop accessibility is enabled (e.g. `gsettings set org.gnome.desktop.interface toolkit-accessibility true`). " +
        "(permission.accessibility-missing)",
    );
  }
}

/** Step 3a: the target the session would open on, when it is on the built-in
 *  or person block list, refuses with the block list's own code before the
 *  allowlist is read. The target is an explicit `requestedId`, else
 *  BROWX_DESKTOP_APP, else the only listed app. A target that does not parse
 *  is left to `desktopTargetFrom`. */
function blockedTargetCheck(
  env: NodeJS.ProcessEnv,
  platform: DesktopPlatform,
  apps: readonly DesktopIdentity[],
  permaban: readonly DesktopIdentity[],
  requestedId?: string,
): void {
  const raw = requestedId?.trim() || env[APP_ENV]?.trim();
  let target: DesktopIdentity | undefined = apps.length === 1 ? apps[0] : undefined;
  if (raw) {
    try {
      target = parseIdentity(platform, raw);
    } catch {
      return;
    }
  }
  if (!target) return;
  const listed = onDesktopList(apps, target);
  const ban = builtInBan(target);
  if (ban) throw permabanRefusal(ban, target, "open", listed);
  if (onDesktopList(permaban, target)) throw personPermabanRefusal(target, "open", listed);
}

/** Open a desktop session in the order the header lists. */
export async function launchDesktopSession(
  kind: DesktopEngineKind,
  opts: SessionOptions,
  deps: DesktopLaunchDeps = {},
): Promise<DesktopSessionHandle> {
  const env = deps.env ?? process.env;
  const platform = osCheck(kind, deps.hostPlatform ?? process.platform);
  modeCheck(kind, opts);
  const apps = desktopAppsFrom(env, platform);
  const permaban = desktopPermabanFrom(env, platform);
  const fileAllowsFromEnv = desktopAppsSourceFrom(env, platform, apps);
  const fileAllowTeamsFromEnv = desktopAppsTeamsFrom(env, platform, fileAllowsFromEnv);
  const expires = desktopAppsExpiresFrom(env, platform);
  const limits = desktopLimitsFrom(env);
  // Read only to refuse a bad value at open. The input and snapshot paths that
  // use them ship with the helper, and they read them again there.
  treeCeilingFrom(env);
  humanIdleMsFrom(env);
  const quitOnClose = quitOnCloseFrom(env);
  const runtime = deps.runtime ?? opts.desktopRuntime;
  const effective = resolveEffectiveDesktopLists(
    platform,
    apps,
    fileAllowsFromEnv,
    permaban,
    runtime,
    fileAllowTeamsFromEnv,
  );
  const effectiveApps = effective.apps;
  const effectivePermaban = effective.permaban;
  const requestedId = opts.desktopApp?.id;
  blockedTargetCheck(env, platform, effectiveApps, effectivePermaban, requestedId);
  // Re-evaluated dynamically on every verdict call (at open and on subsequent
  // desktop_app_launch / desktop_app_quit calls) so a channel reconnect that
  // drops `desktop-prompt-v2` immediately falls back to fail-closed.
  const isAppChannel =
    deps.appChannel !== undefined
      ? () => deps.appChannel === true
      : () => (deps.operator?.connected?.() ?? true) && deps.operator?.desktopPromptV2?.() === true;
  if (requestedId === undefined && effectiveApps.length === 0) {
    throw notAllowlistedError(platform);
  }
  // Validate startup AX-tree env vars against the union of startup and live
  // allows so revoking a file allow never breaks unrelated opens.
  const axValidationApps = mergeDesktopIdentities(apps, effectiveApps);
  const axTreeApps = axTreeAppsFrom(env, platform, axValidationApps);
  const axEnhancedApps = axEnhancedAppsFrom(env, platform, axValidationApps, axTreeApps);
  const wanted = desktopTargetFrom(env, platform, effectiveApps, {
    permaban: effectivePermaban,
    requestedId,
  });
  const axTree = onDesktopList(axTreeApps, wanted);
  const axEnhanced = onDesktopList(axEnhancedApps, wanted);
  const guard = new SessionDesktopGuard(platform, apps, limits, deps.now, {
    permaban,
    fileAllows: fileAllowsFromEnv,
    fileAllowTeams: fileAllowTeamsFromEnv,
    expires,
    appChannel: isAppChannel,
    highReachAlwaysAllow: deps.highReachAlwaysAllow,
    runtime,
    onOpenNotice: (notice) => deps.operator?.sendDesktopOpenNotice?.(notice),
    verifySigner: deps.verifySigner,
  });
  const identity = formatIdentity(wanted);
  let verdict = guard.verdict("open", identity);
  if (verdict.kind === "refuse") throw refusalFrom(verdict.code, verdict.error, verdict.detail);
  // RFC 0025 P7/P8: Re-verify the macOS code signature and bound signer teamId
  // before permitting a silent R4/R5 open. Pre-verdict and pre-lease checks
  // share ONE 20 s overall deadline and intra-operation (realpath, mtimeMs)
  // bundle cache. Pass allowHighReach ONLY for verified R5 high-reach saved
  // allows. Fail closed to a non-rememberable prompt on any error.
  const r4VerifyOp =
    verdict.kind === "allow" && verdict.openNoticeVia
      ? createMacosSignerVerifyOperation(deps.now ?? Date.now)
      : undefined;
  if (verdict.kind === "allow" && verdict.openNoticeVia) {
    const isR5HighReach = verdict.openNoticeVia === "always-allow-high-reach";
    const signerCheck = await guard.verifySavedAllowSigner(
      "open",
      identity,
      undefined,
      r4VerifyOp,
      isR5HighReach,
    );
    if (!signerCheck.ok) {
      log.warn("desktop-allow-signer-mismatch", {
        platform,
        verb: "open",
        reason: signerCheck.reason,
      });
      verdict = {
        kind: "confirm",
        identity,
        why: "saved signer verification failed, so every session open asks a person",
        ...(verdict.category ? { category: verdict.category } : {}),
      };
    }
  }
  const persistWarnings: string[] = [];
  if (verdict.kind === "confirm") {
    const releasePrompt = runtime ? runtime.cooldown.beginPrompt(wanted) : () => undefined;
    let answer: ConfirmDecision;
    try {
      // The category is the app policy's, the same fact `desktop_app_launch` asks with.
      const ask = deps.confirm ?? openConfirm(env, deps.operator ?? null);
      // No release reads a background input setting yet, so it is never named.
      const why = desktopOpenWhy(verdict.why, { axTree, axEnhanced, backgroundAx: false });
      answer = await ask(identity, why, {
        sessionId: opts.sessionId ?? "default",
        ...(verdict.category ? { category: verdict.category } : {}),
        ...(verdict.rememberable ? { rememberable: true } : {}),
        ...(verdict.expiryDays !== undefined ? { expiryDays: verdict.expiryDays } : {}),
        ...(axTree ? { axTree: true } : {}),
      });
    } finally {
      releasePrompt();
    }
    if (!answer.ok) {
      if (isConfirmDenial(answer)) runtime?.cooldown.recordDenial(wanted);
      throw new DesktopError(DESKTOP_EXTRA_CODES.needsPerson, answer.reason);
    }
    runtime?.cooldown.recordApproval(wanted);
    guard.setApprovedForSession(wanted);
    if (answer.remember === "saved") {
      guard.addLiveFileAllow(identity);
    } else if (answer.remember === "failed") {
      persistWarnings.push(
        `Could not save "Always allow" for "${identity}". This open succeeded, and the next open will ask again.`,
      );
    }
  }
  const driver = await (deps.connect ?? missingHelper)(kind);
  const runningInApp = deps.runningInApp ?? isRunningInMacosApp();
  try {
    const hello = await driver.hello();
    helloCheck(platform, hello, runningInApp);
    const running = (await driver.apps()).filter((a) => {
      try {
        return sameIdentity(parseIdentity(platform, a.identity), wanted);
      } catch {
        return false;
      }
    });
    if (running.length === 0) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.notRunning,
        `"${identity}" is not running, and opening a session never starts an app unasked. ` +
          "Start it, then open the session again.",
      );
    }
    if (running.length > 1) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.ambiguous,
        `${running.length} instances of "${identity}" are running, and browxai does not pick one. ` +
          "Quit the extra instances, then open the session again.",
      );
    }
    const app = running[0]!;
    // Re-check live policy immediately before claiming the lease so a live
    // permaban or allow revocation arriving during async connect/hello/apps
    // aborts fail-closed without attaching.
    const preLeaseVerdict = guard.verdict("open", identity);
    if (preLeaseVerdict.kind === "refuse") {
      throw refusalFrom(preLeaseVerdict.code, preLeaseVerdict.error, preLeaseVerdict.detail);
    }
    if (verdict.kind === "allow" && preLeaseVerdict.kind !== "allow") {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.needsPerson,
        `Standing allow for "${identity}" was revoked before attach; a person must approve opening it.`,
      );
    }
    // Re-verify the running process's exact bundle signature immediately before
    // claiming the lease on a silent R4/R5 open (sharing the single 20 s budget
    // and intra-operation bundle cache), blocking a rogue binary swap or PID reuse.
    if (verdict.kind === "allow" && verdict.openNoticeVia) {
      const isR5HighReach = verdict.openNoticeVia === "always-allow-high-reach";
      const pidSignerCheck = await guard.verifySavedAllowSigner(
        "open",
        identity,
        app.pid,
        r4VerifyOp,
        isR5HighReach,
      );
      if (!pidSignerCheck.ok) {
        log.warn("desktop-allow-signer-mismatch", {
          platform,
          verb: "open",
          reason: pidSignerCheck.reason,
        });
        throw new DesktopError(
          DESKTOP_EXTRA_CODES.needsPerson,
          `Running process for "${identity}" failed saved signer verification; a person must approve opening it.`,
        );
      }
    }
    const leases = deps.leases ?? DESKTOP_LEASES;
    const release = leases.claim(app.pid, opts.sessionId ?? "default", identity);
    let tree: AxTreeOpen = AX_TREE_UNTOUCHED;
    let enhanced: AxTreeOpen = AX_TREE_UNTOUCHED;
    try {
      if (axTree) tree = await enableAxTree(driver, hello, app.pid, identity);
      if (axEnhanced) enhanced = await enableAxEnhanced(driver, hello, app.pid, identity);
    } catch (err) {
      await enhanced.restore();
      await tree.restore();
      release();
      throw err;
    }
    const openWarnings = [...persistWarnings, ...tree.warnings, ...enhanced.warnings];
    for (const warning of openWarnings) log.warn(`session.desktop: ${warning}`);
    if (verdict.kind === "allow" && verdict.audit) {
      log.info(`desktop open ${identity} via always-allow (${verdict.category})`);
    }
    guard.notifySavedAllowOpen(identity, verdict);
    log.info("session.desktop: attached", {
      engine: kind,
      app: identity,
      pid: app.pid,
      ...(axTree ? { axTree: true } : {}),
      ...(axEnhanced ? { axEnhanced: true, prompted: verdict.kind === "confirm" } : {}),
    });
    const target = { identity, pid: app.pid, name: app.name };
    const launches = new DesktopLaunchLedger(platform);
    let closePromise: Promise<void> | undefined;
    return {
      engine: kind,
      platform,
      target,
      driver,
      guard,
      windowLock: new SessionWindowLock(),
      openWarnings,
      launches,
      close: () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          try {
            try {
              await enhanced.restore();
              await tree.restore();
            } finally {
              release();
            }
            if (quitOnClose) {
              const sessionId = opts.sessionId ?? "default";
              await launches.quitStarted({ driver, guard, leases, sessionId });
            }
          } finally {
            await driver.close();
          }
        })();
        return closePromise;
      },
    };
  } catch (err) {
    await driver.close().catch(() => undefined);
    throw err;
  }
}
