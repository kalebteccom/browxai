// Registration contract tests for the linux-app desktop engine.

import { describe, expect, it } from "vitest";
import "./linux-app.engine.js";
import {
  engineEntry,
  engineRequiresCapability,
  engineStartTimeoutMs,
  engineUsesBrowserProfile,
  engineVideoUnsupported,
  hasEngine,
} from "../registry.js";
import { DESKTOP_OPEN_WAIT_MS } from "../../policy/desktop-open-confirm.js";

describe("linux-app engine registration", () => {
  it("registers linux-app with expected desktop metadata and capabilities", () => {
    expect(hasEngine("linux-app")).toBe(true);
    const entry = engineEntry("linux-app");

    expect(entry.kind).toBe("linux-app");
    expect(entry.capabilities.engine).toBe("linux-app");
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

    expect(engineRequiresCapability("linux-app")).toBe("native-desktop");
    expect(engineUsesBrowserProfile("linux-app")).toBe(false);
    expect(engineVideoUnsupported("linux-app")).toEqual({
      code: "desktop-video-unsupported",
      error:
        'desktop-video-unsupported: video recording is not supported on the "linux-app" engine yet.',
      hint: "Use `screenshot` or `screenshot_region` for desktop visual evidence, or use a browser or mobile engine for video capture.",
    });
    expect(engineStartTimeoutMs("linux-app")).toBe(DESKTOP_OPEN_WAIT_MS + 45_000);
  });
});
