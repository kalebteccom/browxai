import { describe, expect, it } from "vitest";
import {
  desktopAppsFrom,
  desktopTargetFrom,
  humanIdleMsFrom,
  quitOnCloseFrom,
} from "./desktop-config.js";
import { formatIdentity } from "./desktop-identity.js";
import { DESKTOP_LIMIT_ENV, desktopLimitsFrom, DEFAULT_DESKTOP_LIMITS } from "./desktop-limits.js";
import { treeCeilingFrom } from "./desktop-budget.js";
import { BUILTIN_DEFAULTS, envLayer } from "../../../util/config-store.js";

const ids = (env: NodeJS.ProcessEnv) =>
  desktopAppsFrom(env, "linux").map((id) => formatIdentity(id));

describe("BROWX_DESKTOP_APPS (G1)", () => {
  it("unset and empty give no apps", () => {
    expect(ids({})).toEqual([]);
    expect(ids({ BROWX_DESKTOP_APPS: " , ," })).toEqual([]);
  });

  it("parses, trims and drops duplicates", () => {
    expect(
      ids({ BROWX_DESKTOP_APPS: " exe:/usr/bin/a , desktop:b.desktop,exe:/usr/bin/a" }),
    ).toEqual(["exe:/usr/bin/a", "desktop:b.desktop"]);
  });

  it("refuses the whole list when one entry does not parse (fail closed)", () => {
    expect(() => ids({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a,exe:/usr/bin/*" })).toThrow(
      /^desktop-app-list-invalid: /,
    );
  });

  it("drops bundle-id duplicates that differ only in case on macOS", () => {
    const apps = desktopAppsFrom({ BROWX_DESKTOP_APPS: "com.a.b,COM.A.B" }, "macos");
    expect(apps).toHaveLength(1);
  });
});

describe("the session's target (section 2.2)", () => {
  const apps = desktopAppsFrom({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a,exe:/usr/bin/b" }, "linux");

  it("an empty list refuses with desktop-app-not-allowlisted", () => {
    expect(() => desktopTargetFrom({}, "linux", [])).toThrow(/^desktop-app-not-allowlisted: /);
  });

  it("takes BROWX_DESKTOP_APP when it is on the list", () => {
    const t = desktopTargetFrom({ BROWX_DESKTOP_APP: "exe:/usr/bin/b" }, "linux", apps);
    expect(formatIdentity(t)).toBe("exe:/usr/bin/b");
  });

  it("refuses BROWX_DESKTOP_APP off the list", () => {
    expect(() => desktopTargetFrom({ BROWX_DESKTOP_APP: "exe:/usr/bin/c" }, "linux", apps)).toThrow(
      /^desktop-app-default-not-listed: /,
    );
  });

  it("takes the only entry, and refuses to pick among several", () => {
    expect(formatIdentity(desktopTargetFrom({}, "linux", apps.slice(0, 1)))).toBe("exe:/usr/bin/a");
    expect(() => desktopTargetFrom({}, "linux", apps)).toThrow(/^desktop-app-no-target: /);
  });
});

describe("the other variables fail closed", () => {
  it("BROWX_DESKTOP_QUIT_ON_CLOSE takes 1 or 0", () => {
    expect(quitOnCloseFrom({})).toBe(false);
    expect(quitOnCloseFrom({ BROWX_DESKTOP_QUIT_ON_CLOSE: "0" })).toBe(false);
    expect(quitOnCloseFrom({ BROWX_DESKTOP_QUIT_ON_CLOSE: "1" })).toBe(true);
    expect(() => quitOnCloseFrom({ BROWX_DESKTOP_QUIT_ON_CLOSE: "yes" })).toThrow(
      /^desktop-setting-invalid: /,
    );
  });

  it("BROWX_DESKTOP_HUMAN_IDLE_MS defaults to 1500 and goes down to 0", () => {
    expect(humanIdleMsFrom({})).toBe(1_500);
    expect(humanIdleMsFrom({ BROWX_DESKTOP_HUMAN_IDLE_MS: "0" })).toBe(0);
    expect(() => humanIdleMsFrom({ BROWX_DESKTOP_HUMAN_IDLE_MS: "-1" })).toThrow(
      /^desktop-setting-invalid: /,
    );
  });

  it("a limit that is not a whole number refuses, never turning into no limit", () => {
    expect(desktopLimitsFrom({})).toEqual(DEFAULT_DESKTOP_LIMITS);
    for (const name of Object.values(DESKTOP_LIMIT_ENV)) {
      expect(() => desktopLimitsFrom({ [name]: "lots" })).toThrow(/^desktop-setting-invalid: /);
    }
  });

  it("the snapshot ceiling variables refuse a bad value", () => {
    expect(() => treeCeilingFrom({ BROWX_DESKTOP_MAX_NODES: "1e9" })).toThrow(
      /^desktop-setting-invalid: /,
    );
    expect(treeCeilingFrom({ BROWX_DESKTOP_MAX_SNAPSHOT_MS: "500" }).maxMs).toBe(500);
  });
});

describe("no config-store key (section 2.2)", () => {
  it("the env layer ignores every BROWX_DESKTOP_* variable", () => {
    const layer = envLayer({
      BROWX_DESKTOP_APPS: "exe:/usr/bin/a",
      BROWX_DESKTOP_APP: "exe:/usr/bin/a",
      BROWX_DESKTOP_MAX_INPUTS: "1",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
    });
    expect(JSON.stringify(layer).toLowerCase()).not.toContain("desktop");
    expect(Object.keys(BUILTIN_DEFAULTS).some((k) => k.toLowerCase().includes("desktop"))).toBe(
      false,
    );
  });
});
