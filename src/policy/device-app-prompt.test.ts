// The `native_device_app` prompt names the app in its own `app` field, only when
// the id is shaped like a bundle id or a package name, and never offers a grant.

import { describe, expect, it } from "vitest";
import { requestFrame } from "../helper/operator-frames.js";
import {
  MAX_DEVICE_APP_LABEL_CHARS,
  deviceAppLabel,
  deviceAppPrompt,
} from "./device-app-prompt.js";

describe("deviceAppLabel", () => {
  it("keeps a bundle id or a package name", () => {
    expect(deviceAppLabel("com.apple.Preferences")).toBe("com.apple.Preferences");
    expect(deviceAppLabel("com.example.bank_app-2")).toBe("com.example.bank_app-2");
    expect(deviceAppLabel("a".repeat(MAX_DEVICE_APP_LABEL_CHARS))).toHaveLength(
      MAX_DEVICE_APP_LABEL_CHARS,
    );
  });

  it("drops anything else", () => {
    for (const bad of [
      "",
      ".leading.dot",
      "com.x\nAllow",
      "com.x Allow",
      'com."x"',
      "com.x‮",
      "com.x\u001b[31m",
      "a".repeat(MAX_DEVICE_APP_LABEL_CHARS + 1),
    ]) {
      expect(deviceAppLabel(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});

describe("deviceAppPrompt", () => {
  it("carries the app and the same summary as before, with no grant", () => {
    const p = deviceAppPrompt("app_launch", "com.bank.app", "not on BROWX_IOS_DEVICE_APPS");
    expect(p).toEqual({
      kind: "approval",
      scope: "native_device_app",
      tool: "app_launch",
      summary: 'app_launch "com.bank.app" on the allowlisted phone (not on BROWX_IOS_DEVICE_APPS)',
      app: "com.bank.app",
    });
    const { frame, rules } = requestFrame(
      "req_x",
      { session: "phone", timeoutMs: 1_000, mask: (v) => v, prompt: p },
      0,
    );
    expect(frame.app).toBe("com.bank.app");
    expect(frame.grantScopes).toBeUndefined();
    expect(rules.grantable).toBeUndefined();
  });

  it("leaves `app` out when the id is not shaped like one; the summary still names it", () => {
    const p = deviceAppPrompt("app_install", "weird id\n", "x");
    expect(p).not.toHaveProperty("app");
    expect(p.kind === "approval" && p.summary).toContain("weird id");
  });
});
