// The five `desktop_*` operations (RFC 0016 section 4), over a desktop session
// handle. Each asks the session's guard before it reaches the helper: the
// allowlist and the high-reach list for launch and quit (G1, G3, G4), and the
// limits for launch, quit and focus (G11). Every launch, quit and focus is
// logged with the app identity, and no log line carries a window title (G14).
//
// They return plain data or throw a `DesktopError`; `src/tools/desktop-tools.ts`
// renders both. The tool layer supplies `confirm`, which asks a person through
// the `native_desktop_app` hook on the session's human channel.

import type { DesktopApp, DesktopSessionHandle, DesktopWindow } from "../engine/index.js";
import {
  DesktopError,
  DESKTOP_CODES,
  DESKTOP_EXTRA_CODES,
  refusalFrom,
} from "../engine/adapters/desktop/desktop-errors.js";
import { humanIdleMsFrom } from "../engine/adapters/desktop/desktop-config.js";
import {
  humanFirstFence,
  lockableWindowId,
  unlockableWindowError,
} from "../engine/adapters/desktop/desktop-fence.js";
import { isConfirmDenial, type ConfirmDecision } from "../policy/confirm.js";
import { createMacosSignerVerifyOperation } from "../engine/adapters/desktop/desktop-signer-verify.js";
import { log } from "../util/logging.js";

/** Asks a person about one app. `facts.category` is the app's built-in
 *  high-reach category, from the app policy, absent when it has none. */
export type DesktopConfirm = (
  identity: string,
  why: string,
  facts: { category?: string; rememberable?: boolean; expiryDays?: number },
) => Promise<ConfirmDecision>;

/** The allowlist form of `raw`, or a refusal naming the argument. */
function identityArg(handle: DesktopSessionHandle, raw: string): string {
  try {
    return handle.guard.canonical(raw);
  } catch (err) {
    if (!(err instanceof DesktopError)) throw err;
    throw new DesktopError(DESKTOP_EXTRA_CODES.idInvalid, err.message.slice(err.code.length + 2));
  }
}

/** Running apps on the allowlist, and a count of the others with no names. */
export async function listDesktopApps(
  handle: DesktopSessionHandle,
): Promise<{ apps: DesktopApp[]; notAllowed: number }> {
  const running = await handle.driver.apps();
  const apps = running.filter((a) => handle.guard.listed(a.identity));
  return { apps, notAllowed: running.length - apps.length };
}

/** Read the live policy again after the signer check or the prompt, which can take
 *  seconds. A refusal stands, and a launch nobody was asked about (`silent`) needs
 *  the same standing allow as before. */
function assertLaunchStillAllowed(
  handle: DesktopSessionHandle,
  identity: string,
  silent: boolean,
): void {
  const now = handle.guard.verdict("launch", identity);
  if (now.kind === "refuse") throw refusalFrom(now.code, now.error, now.detail);
  if (silent && now.kind !== "allow") {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.needsPerson,
      `the standing allow for "${identity}" ended before the launch; a person must approve it.`,
    );
  }
}

/** Launch an app under the allowlist, the confirm hook and the launch limit. */
export async function launchDesktopApp(
  handle: DesktopSessionHandle,
  raw: string,
  confirm: DesktopConfirm,
): Promise<DesktopApp> {
  const identity = identityArg(handle, raw);
  let verdict = handle.guard.verdict("launch", identity);
  if (verdict.kind === "refuse") throw refusalFrom(verdict.code, verdict.error, verdict.detail);
  // RFC 0025 P7/P8: Re-verify macOS code signature and bound signer teamId before
  // permitting a silent R4/R5 launch. Pre-launch and post-launch PID checks
  // share ONE 20 s overall deadline and intra-operation (realpath, mtimeMs)
  // bundle cache. Pass allowHighReach ONLY for verified R5 high-reach saved
  // allows. Fail closed to a non-rememberable prompt on any error.
  const r4VerifyOp =
    verdict.kind === "allow" && verdict.openNoticeVia && handle.guard.verifySavedAllowSigner
      ? createMacosSignerVerifyOperation()
      : undefined;
  if (verdict.kind === "allow" && verdict.openNoticeVia && handle.guard.verifySavedAllowSigner) {
    const isR5HighReach = verdict.openNoticeVia === "always-allow-high-reach";
    const signerCheck = await handle.guard.verifySavedAllowSigner(
      "launch",
      identity,
      undefined,
      r4VerifyOp,
      isR5HighReach,
    );
    if (!signerCheck.ok) {
      log.warn("desktop-allow-signer-mismatch", {
        platform: handle.platform,
        verb: "launch",
        reason: signerCheck.reason,
      });
      verdict = {
        kind: "confirm",
        identity,
        why: "saved signer verification failed, so every launch asks a person",
        ...(verdict.category ? { category: verdict.category } : {}),
      };
    }
  }
  if (verdict.kind === "confirm") {
    const releasePrompt = handle.guard.beginPrompt
      ? handle.guard.beginPrompt(identity)
      : () => undefined;
    let answer: ConfirmDecision;
    try {
      answer = await confirm(identity, verdict.why, {
        ...(verdict.category ? { category: verdict.category } : {}),
        ...(verdict.rememberable ? { rememberable: true } : {}),
        ...(verdict.expiryDays !== undefined ? { expiryDays: verdict.expiryDays } : {}),
      });
    } finally {
      releasePrompt();
    }
    if (!answer.ok) {
      if (isConfirmDenial(answer)) handle.guard.recordDenial?.(identity);
      throw new DesktopError(DESKTOP_EXTRA_CODES.needsPerson, answer.reason);
    }
    handle.guard.recordApproval?.(identity);
    if (answer.remember === "saved") {
      handle.guard.addLiveFileAllow?.(identity);
    } else if (answer.remember === "failed") {
      log.warn(
        `desktop: launch: could not save "Always allow" for "${identity}"; this launch succeeded and the next one will ask again.`,
      );
    }
  }
  assertLaunchStillAllowed(handle, identity, verdict.kind === "allow");
  handle.guard.take("launch");
  // Recorded before the signer check below: a launch that fails it still
  // started a process this session owns.
  const settle = handle.launches?.begin();
  let app: DesktopApp | undefined;
  try {
    app = await handle.driver.launch(identity);
  } finally {
    settle?.(app && { identity, app });
  }
  // RFC 0025 P7/P8: Post-launch kernel-backed PID signer verification before
  // reporting success on a silent R4/R5 launch, so Launch Services picking an
  // unindexed impostor copy fails closed (kills nothing).
  if (verdict.kind === "allow" && verdict.openNoticeVia && handle.guard.verifySavedAllowSigner) {
    const isR5HighReach = verdict.openNoticeVia === "always-allow-high-reach";
    const pidCheck = await handle.guard.verifySavedAllowSigner(
      "launch",
      identity,
      app.pid,
      r4VerifyOp,
      isR5HighReach,
    );
    if (!pidCheck.ok) {
      log.warn("desktop-allow-signer-mismatch", {
        platform: handle.platform,
        verb: "launch",
        reason: pidCheck.reason,
      });
      if (verdict.audit) {
        log.info(
          `desktop launch ${identity} via always-allow (${verdict.category}): verification failed`,
        );
      }
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.needsPerson,
        `Launched process for "${identity}" failed saved signer verification; a person must approve using it.`,
      );
    }
  }
  if (verdict.kind === "allow" && verdict.audit) {
    log.info(`desktop open ${identity} via always-allow (${verdict.category})`);
  }
  handle.guard.notifySavedAllowOpen?.(identity, verdict);
  log.info("desktop: launch", { engine: handle.engine, app: identity, pid: app.pid });
  return app;
}

/** Ask an app on the allowlist to quit. Polite only: the app may ask to save. */
export async function quitDesktopApp(handle: DesktopSessionHandle, raw: string): Promise<string> {
  const identity = identityArg(handle, raw);
  const verdict = handle.guard.verdict("quit", identity);
  if (verdict.kind === "refuse") throw refusalFrom(verdict.code, verdict.error, verdict.detail);
  handle.guard.take("launch");
  await handle.driver.quit(identity);
  handle.launches?.forget(identity);
  log.info("desktop: quit", { engine: handle.engine, app: identity });
  return identity;
}

/** The target app's windows. */
export function listDesktopWindows(handle: DesktopSessionHandle): Promise<DesktopWindow[]> {
  return handle.driver.windows(handle.target.pid);
}

export interface WindowSelector {
  /** An exact window title, among the target app's windows. */
  title?: string;
  /** Which match, in the helper's order. Default 0. */
  index?: number;
}

/** The one tool that moves focus on purpose (G6): raise and focus one of the
 *  target app's own windows, and grant it to the session (the G5 window lock).
 *  The grant moves before the focus is confirmed, so after a focus that fails,
 *  input refuses until the asked-for window has the key focus. The answer is checked against a fresh frontmost read: a key window that did not
 *  move refuses with `desktop-window-focus-failed`.
 *
 *  G8 applies here too: raising a window while the person types moves their
 *  keystrokes into it, so the focus refuses with `desktop-human-active` inside
 *  the pause (BROWX_DESKTOP_HUMAN_IDLE_MS), before the limit is spent or the
 *  lock moves. The macOS helper checks the same pause again before it raises. */
export async function focusDesktopWindow(
  handle: DesktopSessionHandle,
  selector: WindowSelector = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<DesktopWindow> {
  const all = await handle.driver.windows(handle.target.pid);
  const matching =
    selector.title === undefined ? all : all.filter((w) => w.title === selector.title);
  const window = matching[selector.index ?? 0];
  if (!window) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowNotFound,
      `no window of "${handle.target.identity}" matches (${matching.length} matched by title, ` +
        `${all.length} in all). Call \`desktop_window_list\` to see them.`,
    );
  }
  if (!lockableWindowId(handle.platform, window.windowId)) {
    throw unlockableWindowError(window.windowId);
  }
  // Not read with the pause off, as in preflightDesktopInput.
  const pauseMs = humanIdleMsFrom(env);
  const humanErr =
    pauseMs === 0 ? null : humanFirstFence(await handle.driver.humanIdleMs(), pauseMs);
  if (humanErr) throw humanErr;
  handle.guard.take("focus");
  handle.windowLock.grant(window.windowId);
  await handle.driver.focusWindow(window.windowId);
  const fg = await handle.driver.frontmost();
  const moved = fg.pid === handle.target.pid && fg.focusedWindowId === window.windowId;
  log.info("desktop: focus", {
    engine: handle.engine,
    app: handle.target.identity,
    windowId: window.windowId,
    confirmed: moved,
  });
  if (!moved) {
    throw new DesktopError(
      DESKTOP_CODES.windowFocusFailed,
      `the OS did not move the key focus to window ${window.windowId} of ` +
        `"${handle.target.identity}". The session's window is now ${window.windowId}, and ` +
        "input refuses until it has the key focus. Ask the person to click it, or retry " +
        "`desktop_window_focus`.",
    );
  }
  const fresh = (await handle.driver.windows(handle.target.pid)).find(
    (w) => w.windowId === window.windowId,
  );
  return { ...(fresh ?? window), focused: true };
}
