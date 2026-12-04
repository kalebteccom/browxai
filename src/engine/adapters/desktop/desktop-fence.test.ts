// G5, G7 and G8 from fake helper answers: the decisions the daemon makes before
// it asks the helper to post an event.

import { describe, expect, it } from "vitest";
import {
  foregroundFence,
  hitTestFence,
  humanFirstFence,
  insideWindowFence,
} from "./desktop-fence.js";

const target = { pid: 100, windowId: "w1" };
const listed = (identity: string) => identity === "com.example.notes";

describe("foregroundFence (G5)", () => {
  it("passes when the target app is frontmost and the locked window has the key focus", () => {
    expect(foregroundFence(target, { pid: 100, focusedWindowId: "w1" }, listed)).toBeNull();
  });

  it("refuses another window of the target app with the window-lock code", () => {
    const r = foregroundFence(target, { pid: 100, focusedWindowId: "w2" }, listed);
    expect(r?.code).toBe("desktop-target-window-not-frontmost");
    expect(r?.message).toContain("another window of the target app");
    expect(r?.message).toContain("desktop_window_focus");
  });

  it("refuses when the helper cannot name the key window", () => {
    const r = foregroundFence(target, { pid: 100 }, listed);
    expect(r?.code).toBe("desktop-target-window-not-frontmost");
    expect(r?.message).toContain("could not confirm");
  });

  it("names the frontmost app only when it is on the list", () => {
    const named = foregroundFence(
      target,
      { pid: 5, identity: "com.example.notes", focusedWindowId: "x" },
      listed,
    );
    expect(named?.message).toContain('"com.example.notes"');
    const unnamed = foregroundFence(
      target,
      { pid: 6, identity: "com.example.diary", focusedWindowId: "x" },
      listed,
    );
    expect(unnamed?.code).toBe("desktop-target-not-frontmost");
    expect(unnamed?.message).not.toContain("diary");
    expect(unnamed?.message).toContain("desktop_window_focus");
  });
});

describe("hitTestFence (G7)", () => {
  it("passes on the target pid, whatever the window (the app's own sheets)", () => {
    expect(hitTestFence(target, { pid: 100, windowId: "sheet" })).toBeNull();
  });

  it("refuses another process at the point", () => {
    expect(hitTestFence(target, { pid: 1, windowId: "banner" })?.code).toBe(
      "desktop-point-not-in-target",
    );
  });
});

describe("insideWindowFence (section 5.2 item 3)", () => {
  const frame = { x: 100, y: 100, width: 200, height: 100 };
  it("passes inside and refuses on and past the far edge", () => {
    expect(insideWindowFence({ x: 100, y: 100 }, frame)).toBeNull();
    expect(insideWindowFence({ x: 299, y: 199 }, frame)).toBeNull();
    expect(insideWindowFence({ x: 300, y: 150 }, frame)?.code).toBe("desktop-point-not-in-target");
    expect(insideWindowFence({ x: 50, y: 150 }, frame)?.code).toBe("desktop-point-not-in-target");
  });
});

describe("humanFirstFence (G8, D12)", () => {
  it("refuses inside the pause and names the variable", () => {
    const r = humanFirstFence(300, 1_500);
    expect(r?.code).toBe("desktop-human-active");
    expect(r?.message).toContain("BROWX_DESKTOP_HUMAN_IDLE_MS");
  });

  it("passes at or past the pause, and always when the pause is 0", () => {
    expect(humanFirstFence(1_500, 1_500)).toBeNull();
    expect(humanFirstFence(0, 0)).toBeNull();
  });
});
