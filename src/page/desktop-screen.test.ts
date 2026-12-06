// The session window lock (RFC 0016 G5): the first pick becomes the grant, and
// after that the session never follows the focus to another window of the app.

import { describe, expect, it } from "vitest";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import type { DesktopWindow } from "../engine/index.js";
import { lockedTargetWindow, pickTargetWindow } from "./desktop-screen.js";

function win(windowId: string, focused: boolean): DesktopWindow {
  return {
    windowId,
    pid: 100,
    title: windowId,
    frame: { x: 0, y: 0, width: 400, height: 300 },
    onScreen: true,
    focused,
    minimized: false,
  };
}

describe("pickTargetWindow", () => {
  it("an empty window list says the read succeeded and points at desktop-ax-error", () => {
    expect(() => pickTargetWindow([], "company.thebrowser.Browser")).toThrow(
      /^desktop-window-not-found: the helper read the window list of "company\.thebrowser\.Browser" and it is empty: .*desktop-ax-error/,
    );
  });
});

describe("lockedTargetWindow", () => {
  it("grants the first pick and keeps it when the focus moves to another window", () => {
    const lock = new SessionWindowLock();
    const first = lockedTargetWindow([win("11", false), win("22", true)], lock, "app", "macos");
    expect(first.windowId).toBe("22");
    expect(lock.windowId).toBe("22");
    // The person clicks window 11: the session still answers with 22.
    const again = lockedTargetWindow([win("11", true), win("22", false)], lock, "app", "macos");
    expect(again.windowId).toBe("22");
  });

  it("follows only an explicit grant", () => {
    const lock = new SessionWindowLock();
    lock.grant("11");
    const w = lockedTargetWindow([win("11", false), win("22", true)], lock, "app", "macos");
    expect(w.windowId).toBe("11");
  });

  it("reads a synthetic macOS window id but never grants it", () => {
    const lock = new SessionWindowLock();
    const w = lockedTargetWindow([win("ax-100-0", true)], lock, "app", "macos");
    expect(w.windowId).toBe("ax-100-0");
    expect(lock.windowId).toBeUndefined();
  });

  it("refuses when the granted window has closed, and does not pick another", () => {
    const lock = new SessionWindowLock();
    lock.grant("99");
    expect(() => lockedTargetWindow([win("11", true)], lock, "app", "macos")).toThrow(
      /^desktop-window-not-found: .*desktop_window_focus/,
    );
    expect(lock.windowId).toBe("99");
  });
});
