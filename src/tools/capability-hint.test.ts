import { describe, expect, it } from "vitest";
import { capabilityDisabledHint } from "./capability-hint.js";

describe("capabilityDisabledHint", () => {
  it("points Browxai.app users at Browxai > Capabilities for toggleable capabilities", () => {
    expect(capabilityDisabledHint("native-desktop", { runningInApp: true })).toBe(
      "Turn on desktop apps in Browxai > Capabilities.",
    );
    expect(capabilityDisabledHint("eval", { runningInApp: true })).toBe(
      "Turn on eval in Browxai > Capabilities.",
    );
  });

  it("includes the settings.saved-list-narrows finding code and never suggests removing the saved list", () => {
    const appHint = capabilityDisabledHint("native-desktop", {
      runningInApp: true,
      whyOff: { cause: "saved-config", detail: "narrowed" },
    });
    expect(appHint).toContain("Browxai > Capabilities");
    expect(appHint).toContain('add "native-desktop" to your saved capability list');
    expect(appHint).toContain("settings.saved-list-narrows");
    expect(appHint).not.toContain("remove the saved capability list");
    expect(appHint).not.toContain("BROWX_CAPABILITIES");

    const cliHint = capabilityDisabledHint("native-desktop", {
      runningInApp: false,
      whyOff: { cause: "saved-config", detail: "narrowed" },
    });
    expect(cliHint).toContain("BROWX_CAPABILITIES");
    expect(cliHint).toContain("settings.saved-list-narrows");
  });

  it.each(["captcha", "credentials", "native-secrets", "operator-channel", "live-view"] as const)(
    "keeps the env-var hint for environment-only capability %s even inside Browxai.app",
    (cap) => {
      const hint = capabilityDisabledHint(cap, { runningInApp: true });
      expect(hint).toContain("BROWX_CAPABILITIES");
      expect(hint).toContain(cap);
      expect(hint).not.toContain("Browxai > Capabilities");
    },
  );

  it("keeps the env-var hint for npm/CLI servers and null capabilities", () => {
    const cliHint = capabilityDisabledHint("eval", { runningInApp: false });
    expect(cliHint).toContain("BROWX_CAPABILITIES=read,navigation,action,human,eval");
    expect(cliHint).not.toContain("Browxai > Capabilities");

    const nullHint = capabilityDisabledHint(null, { runningInApp: true });
    expect(nullHint).toContain("BROWX_CAPABILITIES");
  });
});
