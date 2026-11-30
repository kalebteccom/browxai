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
  DESKTOP_EXTRA_CODES,
  refusalFrom,
} from "../engine/adapters/desktop/desktop-errors.js";
import type { ConfirmDecision } from "../policy/confirm.js";
import { log } from "../util/logging.js";

/** Asks a person about one app. */
export type DesktopConfirm = (identity: string, why: string) => Promise<ConfirmDecision>;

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

/** Launch an app under the allowlist, the confirm hook and the launch limit. */
export async function launchDesktopApp(
  handle: DesktopSessionHandle,
  raw: string,
  confirm: DesktopConfirm,
): Promise<DesktopApp> {
  const identity = identityArg(handle, raw);
  const verdict = handle.guard.verdict("launch", identity);
  if (verdict.kind === "refuse") throw refusalFrom(verdict.code, verdict.error);
  if (verdict.kind === "confirm") {
    const answer = await confirm(identity, verdict.why);
    if (!answer.ok) throw new DesktopError(DESKTOP_EXTRA_CODES.needsPerson, answer.reason);
  }
  handle.guard.take("launch");
  const app = await handle.driver.launch(identity);
  log.info("desktop: launch", { engine: handle.engine, app: identity, pid: app.pid });
  return app;
}

/** Ask an app on the allowlist to quit. Polite only: the app may ask to save. */
export async function quitDesktopApp(handle: DesktopSessionHandle, raw: string): Promise<string> {
  const identity = identityArg(handle, raw);
  const verdict = handle.guard.verdict("quit", identity);
  if (verdict.kind === "refuse") throw refusalFrom(verdict.code, verdict.error);
  handle.guard.take("launch");
  await handle.driver.quit(identity);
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
 *  target app's own windows. */
export async function focusDesktopWindow(
  handle: DesktopSessionHandle,
  selector: WindowSelector = {},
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
  handle.guard.take("focus");
  await handle.driver.focusWindow(window.windowId);
  log.info("desktop: focus", {
    engine: handle.engine,
    app: handle.target.identity,
    windowId: window.windowId,
  });
  return window;
}
