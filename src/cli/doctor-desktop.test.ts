import { describe, expect, it } from "vitest";
import { desktopChecks } from "./doctor-desktop.js";

const linux = (env: NodeJS.ProcessEnv, capabilityOn = true) =>
  desktopChecks({ env, hostPlatform: "linux", capabilityOn });

describe("desktopChecks (RFC 0016 section 11)", () => {
  it("is silent unless native-desktop is on or a desktop kind is selected", () => {
    expect(desktopChecks({ env: {}, hostPlatform: "linux", capabilityOn: false })).toEqual([]);
    expect(
      desktopChecks({
        env: {},
        hostPlatform: "linux",
        capabilityOn: false,
        selectedEngine: "chromium",
      }),
    ).toEqual([]);
  });

  it("never fails doctor", () => {
    for (const env of [
      {},
      { BROWX_DESKTOP_APPS: "exe:/usr/bin/a,bad" },
      { BROWX_DESKTOP_APPS: "exe:/usr/bin/a", BROWX_DESKTOP_MAX_INPUTS: "x" },
    ]) {
      expect(linux(env).every((r) => r.ok)).toBe(true);
    }
  });

  it("warns when the allowlist is unset or does not parse", () => {
    expect(linux({}).find((r) => r.warn)?.detail).toContain("BROWX_DESKTOP_APPS is unset");
    expect(linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a,bad" }).find((r) => r.warn)?.detail).toMatch(
      /^desktop-app-list-invalid: /,
    );
  });

  it("names the listed apps, the high-reach count and the default target", () => {
    const rows = linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a,exe:/usr/bin/konsole" });
    const list = rows.find((r) => r.detail.startsWith("BROWX_DESKTOP_APPS:"));
    expect(list?.detail).toContain("exe:/usr/bin/a, exe:/usr/bin/konsole");
    expect(list?.detail).toContain("1 on the high-reach list");
    expect(rows.find((r) => r.detail.startsWith("desktop-app-no-target"))?.warn).toBe(true);
    const one = linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" });
    expect(one.some((r) => r.detail === "default target exe:/usr/bin/a")).toBe(true);
  });

  it("says this build has no helper", () => {
    const rows = linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" });
    expect(rows.at(-1)).toMatchObject({ info: true });
    expect(rows.at(-1)?.detail).toContain("linux-app-helper-missing");
  });

  it("warns when a desktop kind is selected and the capability is off", () => {
    const rows = desktopChecks({
      env: {},
      hostPlatform: "darwin",
      capabilityOn: false,
      selectedEngine: "macos-app",
    });
    expect(rows[0]).toMatchObject({ warn: true });
    expect(rows[0]?.detail).toContain("native-desktop is off");
  });

  it("names a host no desktop kind serves", () => {
    expect(desktopChecks({ env: {}, hostPlatform: "aix", capabilityOn: true })).toEqual([
      { name: "desktop", ok: true, info: true, detail: "no desktop-app engine serves aix" },
    ]);
  });
});
