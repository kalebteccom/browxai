// The last checks before an input event (RFC 0016 G5, G7, G8, D11). Pure
// decisions over what the helper reports, so every rule tests without a desktop.
//
// The helper runs the same checks in its own process immediately before it posts
// each event, because that leaves the shortest window for focus to move. The
// daemon runs them too, before it asks, so the refusal comes back structured and
// names the variable or the tool that fixes it.
//
//   G5  foreground fence: the frontmost app is the target pid, and the
//       session's locked window is the app's key window. An unknown key
//       window refuses.
//   G7  hit test: the process at the point is the target pid (the pid, not the
//       window, so the app's own sheets and menus are in reach)
//   G8  human first: no mouse or key event from the person within the pause

import type { NativePoint, NativeRect } from "../../native-types.js";
import type {
  DesktopForeground,
  DesktopHit,
  DesktopInputTarget,
  DesktopPlatform,
} from "../../desktop-types.js";
import { HUMAN_IDLE_ENV } from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES } from "./desktop-errors.js";

/** null when input may proceed, else the refusal. */
export type FenceDecision = DesktopError | null;

/**
 * Whether a window id names exactly one OS window, so a session may hold it as
 * its window lock. The macOS helper gives a window server number only when the
 * match is unambiguous, and a synthetic `ax-<pid>-<index>` id otherwise (for
 * example two stacked same-size windows with the same title). A synthetic id
 * cannot be confirmed as the key window, so it is never granted. The helper
 * also refuses input to any id that is not a window server number.
 */
export function lockableWindowId(platform: DesktopPlatform, windowId: string): boolean {
  if (windowId.length === 0) return false;
  return platform !== "macos" || !windowId.startsWith("ax-");
}

/** The refusal for a window that cannot hold the lock. */
export function unlockableWindowError(windowId: string): DesktopError {
  return new DesktopError(
    DESKTOP_CODES.windowNotFrontmost,
    `window ${windowId} could not be matched to exactly one OS window (two windows of the app ` +
      "may share a size, position and title), so it cannot be confirmed as the key window and " +
      "the input was not sent. Ask the person to move or resize one of the windows, then call " +
      "`desktop_window_list` and `desktop_window_focus`.",
  );
}

/**
 * G5. `listed` says whether an identity is on BROWX_DESKTOP_APPS: the refusal
 * names the frontmost app only when it is, so an agent never learns what else
 * the person has open.
 */
export function foregroundFence(
  target: DesktopInputTarget,
  fg: DesktopForeground,
  listed: (identity: string) => boolean,
): FenceDecision {
  if (fg.pid !== target.pid) {
    const named = fg.identity !== undefined && listed(fg.identity) ? ` ("${fg.identity}")` : "";
    return new DesktopError(
      DESKTOP_CODES.notFrontmost,
      `another app${named} is frontmost, so the input was not sent. An action never raises a ` +
        "window on its own. Call `desktop_window_focus` first, then retry.",
    );
  }
  // The window lock: the session's window must be the app's key window. A
  // helper that cannot name the key window does not pass, because keys and
  // text go to whichever window of the app has the key focus.
  if (fg.focusedWindowId === target.windowId) return null;
  const what =
    fg.focusedWindowId === undefined
      ? "the helper could not confirm which window of the target app has the key focus"
      : "another window of the target app has the key focus";
  return new DesktopError(
    DESKTOP_CODES.windowNotFrontmost,
    `${what}, and this session may only send input to its own window, so the input was not ` +
      "sent. Call `desktop_window_focus` to focus the session's window, then retry.",
  );
}

/** G7. */
export function hitTestFence(target: DesktopInputTarget, hit: DesktopHit): FenceDecision {
  if (hit.pid === target.pid) return null;
  return new DesktopError(
    DESKTOP_CODES.pointNotInTarget,
    "the point belongs to another process (a notification, another app's window or a system " +
      "dialog), so the pointer event was not sent. Take a fresh `snapshot` and retry when the " +
      "target app's own window is at the point.",
  );
}

/** Section 5.2 item 3: coordinates outside the target window are refused before
 *  anything is asked of the OS. */
export function insideWindowFence(point: NativePoint, frame: NativeRect): FenceDecision {
  const inside =
    point.x >= frame.x &&
    point.y >= frame.y &&
    point.x < frame.x + frame.width &&
    point.y < frame.y + frame.height;
  if (inside) return null;
  return new DesktopError(
    DESKTOP_CODES.pointNotInTarget,
    `(${point.x}, ${point.y}) is outside the target window, so the pointer event was not sent. ` +
      "Coordinates are refused anywhere outside the target app's own window.",
  );
}

/** G8. `pauseMs` of 0 turns the pause off. */
export function humanFirstFence(idleMs: number, pauseMs: number): FenceDecision {
  if (pauseMs === 0 || idleMs >= pauseMs) return null;
  return new DesktopError(
    DESKTOP_CODES.humanActive,
    `the person used the mouse or keyboard ${Math.round(idleMs)} ms ago, inside the ${pauseMs} ms ` +
      `pause (${HUMAN_IDLE_ENV}), so the input was not sent. The person always wins: retry ` +
      "when they stop.",
  );
}
