// Registration contract tests for the macos-app desktop engine.

import { describe, expect, it } from "vitest";
import "./macos-app.engine.js";
import {
  engineEntry,
  engineRequiresCapability,
  engineStartTimeoutMs,
  engineUsesBrowserProfile,
  engineVideoUnsupported,
  hasEngine,
} from "../registry.js";
import { DESKTOP_OPEN_WAIT_MS } from "../../policy/desktop-open-confirm.js";

describe("macos-app engine registration", () => {
  it("registers macos-app with expected desktop metadata and capabilities", () => {
    expect(hasEngine("macos-app")).toBe(true);
    const entry = engineEntry("macos-app");

    expect(entry.kind).toBe("macos-app");
    expect(entry.capabilities.engine).toBe("macos-app");
    expect(entry.capabilities.deep).toBe(false);
    expect([...entry.capabilities.subInterfaces].sort()).toEqual([
      "capture",
      "element",
      "input",
      "lifecycle",
      "navigation",
      "snapshot",
    ]);
    expect([...(entry.capabilities.refusedTools?.keys() ?? [])].sort()).toEqual([
      "act_and_diff",
      "go_back",
      "go_forward",
      "navigate",
      "set_viewport",
    ]);

    expect(engineRequiresCapability("macos-app")).toBe("native-desktop");
    expect(engineUsesBrowserProfile("macos-app")).toBe(false);
    expect(engineVideoUnsupported("macos-app")).toEqual({
      code: "desktop-video-unsupported",
      error:
        'desktop-video-unsupported: video recording is not supported on the "macos-app" engine yet.',
      hint: "Use `screenshot` or `screenshot_region` for desktop visual evidence, or use a browser or mobile engine for video capture.",
    });
    expect(engineStartTimeoutMs("macos-app")).toBe(DESKTOP_OPEN_WAIT_MS + 45_000);
  });
});
