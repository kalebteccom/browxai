import { describe, expect, it } from "vitest";
import { desktopChecks } from "./doctor-desktop.js";

const linux = (env: NodeJS.ProcessEnv, capabilityOn = true) =>
  desktopChecks({
    env,
    hostPlatform: "linux",
    capabilityOn,
    linux: {
      run: () => {
        throw new Error("stubbed");
      },
    },
  });

describe("desktopChecks (RFC 0016 section 11)", () => {
  it("is silent unless native-desktop is on or a desktop kind is selected", async () => {
    expect(await desktopChecks({ env: {}, hostPlatform: "linux", capabilityOn: false })).toEqual(
      [],
    );
    expect(
      await desktopChecks({
        env: {},
        hostPlatform: "linux",
        capabilityOn: false,
        selectedEngine: "chromium",
      }),
    ).toEqual([]);
  });

  it("never fails doctor", async () => {
    for (const env of [
      {},
      { BROWX_DESKTOP_APPS: "exe:/usr/bin/a,bad" },
      { BROWX_DESKTOP_APPS: "exe:/usr/bin/a", BROWX_DESKTOP_MAX_INPUTS: "x" },
    ]) {
      expect((await linux(env)).every((r) => r.ok)).toBe(true);
    }
  });

  it("warns when the allowlist is unset or does not parse", async () => {
    expect((await linux({})).find((r) => r.warn)?.detail).toContain("BROWX_DESKTOP_APPS is unset");
    expect(
      (await linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a,bad" })).find((r) => r.warn)?.detail,
    ).toMatch(/^desktop-app-list-invalid: /);
  });

  it("names the listed apps, the high-reach count and the default target", async () => {
    const rows = await linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a,exe:/usr/bin/konsole" });
    const list = rows.find((r) => r.detail.startsWith("BROWX_DESKTOP_APPS:"));
    expect(list?.detail).toContain("exe:/usr/bin/a, exe:/usr/bin/konsole");
    expect(list?.detail).toContain("1 on the high-reach list");
    expect(rows.find((r) => r.detail.startsWith("desktop-app-no-target"))?.warn).toBe(true);
    const one = await linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" });
    expect(one.some((r) => r.detail === "default target exe:/usr/bin/a")).toBe(true);
  });

  it("reports Linux helper status rows and the Windows placeholder row", async () => {
    const linuxRows = await linux({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" });
    expect(linuxRows.every((r) => r.ok)).toBe(true);
    expect(linuxRows.some((r) => r.detail.includes("helper:"))).toBe(true);
    expect(linuxRows.some((r) => r.detail.includes("session type:"))).toBe(true);

    const winRows = await desktopChecks({
      env: { BROWX_DESKTOP_APPS: "path:C:\\Apps\\a.exe" },
      hostPlatform: "win32",
      capabilityOn: true,
    });
    expect(winRows.at(-1)).toMatchObject({ info: true });
    expect(winRows.at(-1)?.detail).toContain("windows-app-helper-missing");
  });

  it("warns when a desktop kind is selected and the capability is off", async () => {
    const rows = await desktopChecks({
      env: {},
      hostPlatform: "darwin",
      capabilityOn: false,
      selectedEngine: "macos-app",
      macos: {
        run: () => ({ status: 0, stdout: "14.6\n", stderr: "" }),
        probeHelper: async () => {
          throw new Error("macos-app-helper-missing: not running");
        },
      },
    });
    expect(rows[0]).toMatchObject({ warn: true });
    expect(rows[0]?.detail).toContain("native-desktop is off");
  });

  it("names a host no desktop kind serves", async () => {
    expect(await desktopChecks({ env: {}, hostPlatform: "aix", capabilityOn: true })).toEqual([
      { name: "desktop", ok: true, info: true, detail: "no desktop-app engine serves aix" },
    ]);
  });
});
