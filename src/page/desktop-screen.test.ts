// The session window lock (RFC 0016 G5): the first pick becomes the grant, and
// after that the session never follows the focus to another window of the app.

import { describe, expect, it } from "vitest";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import type { DesktopWindow } from "../engine/index.js";
import { lockedTargetWindow } from "./desktop-screen.js";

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

describe("lockedTargetWindow", () => {
  it("grants the first pick and keeps it when the focus moves to another window", () => {
    const lock = new SessionWindowLock();
    expect(lockedTargetWindow([win("a", false), win("b", true)], lock, "app").windowId).toBe("b");
    expect(lock.windowId).toBe("b");
    // The person clicks window a: the session still answers with b.
    expect(lockedTargetWindow([win("a", true), win("b", false)], lock, "app").windowId).toBe("b");
  });

  it("follows only an explicit grant", () => {
    const lock = new SessionWindowLock();
    lock.grant("a");
    expect(lockedTargetWindow([win("a", false), win("b", true)], lock, "app").windowId).toBe("a");
  });

  it("refuses when the granted window has closed, and does not pick another", () => {
    const lock = new SessionWindowLock();
    lock.grant("gone");
    expect(() => lockedTargetWindow([win("a", true)], lock, "app")).toThrow(
      /^desktop-window-not-found: .*desktop_window_focus/,
    );
    expect(lock.windowId).toBe("gone");
  });
});
