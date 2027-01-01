// The standard gate refusal says why the capability is off, next to the fields it
// always carried. Exercised through the real `buildHost` with stub dependencies.

import { describe, it, expect } from "vitest";
import "./tool-metadata.js";
import { buildHost, type HostDeps } from "./host-build.js";
import { DEFAULT_CAPABILITIES, type CapabilitySources } from "../util/capabilities.js";

function gateOf(
  sources?: CapabilitySources,
  runningInApp = false,
): ReturnType<typeof buildHost>["gateCheck"] {
  return buildHost({
    server: { registerTool: () => undefined },
    toolHandlers: {},
    registry: { list: () => [], peek: () => undefined },
    config: { testAttributes: [] },
    caps: { enabled: new Set(DEFAULT_CAPABILITIES), ...(sources ? { sources } : {}) },
    confirmHooks: new Set(),
    originPolicy: { allowed: [], blocked: [] },
    diagnostics: { enabled: false },
    pluginRecords: () => [],
    startOptions: { headless: true },
    runningInApp,
  } as unknown as HostDeps).gateCheck;
}

const bodyOf = (r: ReturnType<ReturnType<typeof gateOf>>): Record<string, unknown> =>
  JSON.parse((r!.content[0] as { text: string }).text) as Record<string, unknown>;

describe("gate refusal whyOff", () => {
  it("adds the saved-config reason and keeps the existing fields", () => {
    const gate = gateOf({
      ceiling: [...DEFAULT_CAPABILITIES, "native-desktop"],
      ceilingFromEnv: true,
      saved: { scope: "user", list: [...DEFAULT_CAPABILITIES, "eval"] },
      configFile: "~/.browxai/config.json",
    });
    const body = bodyOf(gate("open_session", ["native-desktop"], "engine needs it"));
    expect(body.ok).toBe(false);
    expect(body.requiredCapability).toBe("native-desktop");
    expect(body.reason).toBe("engine needs it");
    expect(typeof body.hint).toBe("string");
    expect(body.hint).toContain("BROWX_CAPABILITIES");
    expect(body.hint).toContain("settings.saved-list-narrows");
    expect(body.error).toBe(
      'tool "open_session" is disabled: its capability "native-desktop" is not enabled on this server',
    );
    const whyOff = body.whyOff as { cause: string; detail: string };
    expect(whyOff.cause).toBe("saved-config");
    expect(whyOff.detail).toContain("~/.browxai/config.json");
    expect(whyOff.detail).toContain("user.capabilities");
  });

  it("leaves whyOff out when the set carries no sources", () => {
    const body = bodyOf(gateOf()("open_session", ["native-desktop"]));
    expect(body.requiredCapability).toBe("native-desktop");
    expect("whyOff" in body).toBe(false);
  });

  it("uses an app-aware hint pointing to Browxai > Capabilities when running inside Browxai.app", () => {
    const body = bodyOf(gateOf(undefined, true)("open_session", ["native-desktop"]));
    expect(body.hint).toBe("Turn on desktop apps in Browxai > Capabilities.");
  });
});
