import { describe, expect, it } from "vitest";
import { requireDesktop } from "./session-desktop.js";
import type { DesktopSessionHandle } from "./desktop-types.js";
import { buildDesktopSession } from "../session/desktop-session.js";

describe("requireDesktop", () => {
  it("returns the handle on a desktop session", () => {
    const handle = { engine: "linux-app" } as DesktopSessionHandle;
    expect(requireDesktop(buildDesktopSession(handle))).toBe(handle);
  });

  it("refuses any other engine with one sentence naming it and the fix", () => {
    expect(() => requireDesktop({ engine: "chromium" })).toThrow(
      /^desktop-engine-required: engine "chromium" is not a desktop-app engine/,
    );
    expect(() => requireDesktop({ engine: "ios-app" })).toThrow(/native-desktop/);
  });
});

describe("buildDesktopSession", () => {
  it("carries desktop() and no playwright, page, cdp or native handle", () => {
    const s = buildDesktopSession({ engine: "macos-app" } as DesktopSessionHandle);
    expect(s.engine).toBe("macos-app");
    expect(s.mode).toBe("managed");
    expect(s.ownsBrowser).toBe(false);
    expect(typeof s.desktop).toBe("function");
    expect("page" in s).toBe(false);
    expect(s.playwright).toBeUndefined();
    expect(s.cdp).toBeUndefined();
    expect(s.native).toBeUndefined();
  });
});
