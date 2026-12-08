import { describe, expect, it } from "vitest";
import {
  axEnhancedAppsFrom,
  axTreeAppsFrom,
  desktopAppsExpiresFrom,
  desktopAppsFrom,
  desktopAppsSourceFrom,
  desktopPermabanFrom,
  desktopTargetFrom,
  humanIdleMsFrom,
  quitOnCloseFrom,
} from "./desktop-config.js";
import { desktopIdentityKey, formatIdentity, parseIdentity } from "./desktop-identity.js";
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

describe("BROWX_DESKTOP_AX_TREE_APPS (RFC 0021 section 4.1)", () => {
  const apps = desktopAppsFrom(
    { BROWX_DESKTOP_APPS: "company.thebrowser.Browser,com.google.Chrome" },
    "macos",
  );
  const tree = (raw: string | undefined) =>
    axTreeAppsFrom({ BROWX_DESKTOP_AX_TREE_APPS: raw }, "macos", apps).map((id) =>
      formatIdentity(id),
    );

  it("unset and empty give no apps", () => {
    expect(axTreeAppsFrom({}, "macos", apps)).toEqual([]);
    expect(tree(" , ")).toEqual([]);
  });

  it("parses like BROWX_DESKTOP_APPS: trims, drops duplicates, bundle ids without case", () => {
    expect(
      tree(" company.thebrowser.Browser , COMPANY.THEBROWSER.BROWSER,com.google.Chrome"),
    ).toEqual(["company.thebrowser.Browser", "com.google.Chrome"]);
  });

  it("an entry that does not parse refuses with desktop-app-list-invalid", () => {
    expect(() => tree("company.thebrowser.Browser,not a bundle id")).toThrow(
      /^desktop-app-list-invalid: /,
    );
  });

  it("an entry off BROWX_DESKTOP_APPS refuses with desktop-setting-invalid", () => {
    expect(() => tree("com.microsoft.edgemac")).toThrow(
      /^desktop-setting-invalid: BROWX_DESKTOP_AX_TREE_APPS names "com.microsoft.edgemac", which is not on BROWX_DESKTOP_APPS/,
    );
    expect(() =>
      axTreeAppsFrom({ BROWX_DESKTOP_AX_TREE_APPS: "com.google.Chrome" }, "macos", []),
    ).toThrow(/^desktop-setting-invalid: /);
  });

  it("reads the other platforms in their own form", () => {
    const linux = desktopAppsFrom({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" }, "linux");
    expect(
      axTreeAppsFrom({ BROWX_DESKTOP_AX_TREE_APPS: "exe:/usr/bin/a" }, "linux", linux),
    ).toHaveLength(1);
    expect(() =>
      axTreeAppsFrom({ BROWX_DESKTOP_AX_TREE_APPS: "/usr/bin/a" }, "linux", linux),
    ).toThrow(/^desktop-app-list-invalid: /);
  });
});

describe("BROWX_DESKTOP_AX_ENHANCED_APPS (RFC 0021 Q5)", () => {
  const apps = desktopAppsFrom(
    { BROWX_DESKTOP_APPS: "company.thebrowser.Browser,com.google.Chrome" },
    "macos",
  );
  const treeApps = axTreeAppsFrom(
    { BROWX_DESKTOP_AX_TREE_APPS: "company.thebrowser.Browser" },
    "macos",
    apps,
  );
  const enhanced = (raw: string | undefined) =>
    axEnhancedAppsFrom({ BROWX_DESKTOP_AX_ENHANCED_APPS: raw }, "macos", apps, treeApps).map((id) =>
      formatIdentity(id),
    );

  it("unset and empty give no apps", () => {
    expect(axEnhancedAppsFrom({}, "macos", apps, treeApps)).toEqual([]);
    expect(enhanced(" , ")).toEqual([]);
  });

  it("parses like BROWX_DESKTOP_APPS: trims, drops duplicates, bundle ids without case", () => {
    expect(enhanced(" company.thebrowser.Browser , COMPANY.THEBROWSER.BROWSER ")).toEqual([
      "company.thebrowser.Browser",
    ]);
  });

  it("an entry that does not parse refuses with desktop-app-list-invalid", () => {
    expect(() => enhanced("company.thebrowser.Browser,not a bundle id")).toThrow(
      /^desktop-app-list-invalid: /,
    );
  });

  it("an entry off BROWX_DESKTOP_APPS refuses with desktop-setting-invalid", () => {
    expect(() => enhanced("com.microsoft.edgemac")).toThrow(
      /^desktop-setting-invalid: BROWX_DESKTOP_AX_ENHANCED_APPS names "com.microsoft.edgemac", which is not on BROWX_DESKTOP_APPS/,
    );
    expect(() =>
      axEnhancedAppsFrom(
        { BROWX_DESKTOP_AX_ENHANCED_APPS: "company.thebrowser.Browser" },
        "macos",
        [],
        [],
      ),
    ).toThrow(/^desktop-setting-invalid: /);
  });

  it("an entry on BROWX_DESKTOP_APPS but off BROWX_DESKTOP_AX_TREE_APPS refuses with desktop-setting-invalid", () => {
    expect(() => enhanced("com.google.Chrome")).toThrow(
      /^desktop-setting-invalid: BROWX_DESKTOP_AX_ENHANCED_APPS names "com.google.Chrome", which is not on BROWX_DESKTOP_AX_TREE_APPS/,
    );
  });

  it("reads the other platforms in their own form", () => {
    const linux = desktopAppsFrom({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" }, "linux");
    const linuxTree = axTreeAppsFrom(
      { BROWX_DESKTOP_AX_TREE_APPS: "exe:/usr/bin/a" },
      "linux",
      linux,
    );
    expect(
      axEnhancedAppsFrom(
        { BROWX_DESKTOP_AX_ENHANCED_APPS: "exe:/usr/bin/a" },
        "linux",
        linux,
        linuxTree,
      ),
    ).toHaveLength(1);
    expect(() =>
      axEnhancedAppsFrom(
        { BROWX_DESKTOP_AX_ENHANCED_APPS: "/usr/bin/a" },
        "linux",
        linux,
        linuxTree,
      ),
    ).toThrow(/^desktop-app-list-invalid: /);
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

  it("refuses a permabanned BROWX_DESKTOP_APP and accepts explicit requestedId", () => {
    const permaban = desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: "exe:/usr/bin/b" }, "linux");
    expect(() =>
      desktopTargetFrom({ BROWX_DESKTOP_APP: "exe:/usr/bin/b" }, "linux", apps, { permaban }),
    ).toThrow(/^desktop-app-default-not-listed: /);
    expect(
      formatIdentity(desktopTargetFrom({}, "linux", [], { requestedId: "exe:/usr/bin/c" })),
    ).toBe("exe:/usr/bin/c");
    expect(() => desktopTargetFrom({}, "linux", [], { requestedId: "not-an-id" })).toThrow(
      /^desktop-app-id-invalid: /,
    );
  });
});

describe("BROWX_DESKTOP_PERMABAN (RFC 0025 sections 1.2, 3.4, 3.5)", () => {
  it("unset and empty give no bans", () => {
    expect(desktopPermabanFrom({}, "macos")).toEqual([]);
    expect(desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: " , " }, "macos")).toEqual([]);
  });

  it("parses, trims and drops duplicates without case on macOS and Windows", () => {
    const mac = desktopPermabanFrom(
      { BROWX_DESKTOP_PERMABAN: " com.example.bank , COM.EXAMPLE.BANK, com.example.mail " },
      "macos",
    ).map(formatIdentity);
    expect(mac).toEqual(["com.example.bank", "com.example.mail"]);

    const win = desktopPermabanFrom(
      { BROWX_DESKTOP_PERMABAN: "path:C:\\App\\a.exe,path:c:\\app\\a.exe" },
      "windows",
    ).map(formatIdentity);
    expect(win).toEqual(["path:C:\\App\\a.exe"]);
  });

  it("refuses any unparseable entry with desktop-setting-invalid (fail closed)", () => {
    expect(() =>
      desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: "com.example.bank,not-a-bundle" }, "macos"),
    ).toThrow(/^desktop-setting-invalid: BROWX_DESKTOP_PERMABAN/);
    expect(() =>
      desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: "exe:/usr/bin/*" }, "linux"),
    ).toThrow(/^desktop-setting-invalid: BROWX_DESKTOP_PERMABAN/);
    for (const badWin of [
      "path:C:\\Apps\\..\\bank.exe",
      "path:C:\\PROGRA~1\\Bank\\bank.exe",
      "path:C:\\Apps\\bank.exe.",
      "path:C:\\Apps \\bank.exe",
      "path:C:\\Windows\\System32\\cmd.exe::$DATA",
      "path:C:\\Apps\\bank.exe:stream",
      "path:C:foo",
    ]) {
      expect(() => desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: badWin }, "windows")).toThrow(
        /^desktop-setting-invalid: BROWX_DESKTOP_PERMABAN/,
      );
    }
  });

  it("deduplicates canonicalized Windows and Linux path aliases", () => {
    expect(
      desktopPermabanFrom(
        { BROWX_DESKTOP_PERMABAN: "path:C:\\Apps\\.\\bank.exe,path:c:\\apps\\\\bank.exe" },
        "windows",
      ).map(formatIdentity),
    ).toEqual(["path:C:\\Apps\\bank.exe"]);
    expect(
      desktopPermabanFrom(
        { BROWX_DESKTOP_PERMABAN: "exe:/usr//bin/./bank,exe:/usr/bin/bank" },
        "linux",
      ).map(formatIdentity),
    ).toEqual(["exe:/usr/bin/bank"]);
  });
});

describe("BROWX_DESKTOP_APPS_SOURCE (RFC 0025 section 3.5)", () => {
  const apps = desktopAppsFrom(
    { BROWX_DESKTOP_APPS: "com.example.mail,com.example.notes" },
    "macos",
  );

  it("unset and empty give no file-sourced ids", () => {
    expect(desktopAppsSourceFrom({}, "macos", apps)).toEqual([]);
    expect(desktopAppsSourceFrom({ BROWX_DESKTOP_APPS_SOURCE: " , " }, "macos", apps)).toEqual([]);
  });

  it("parses and deduplicates ids that are on BROWX_DESKTOP_APPS", () => {
    const src = desktopAppsSourceFrom(
      { BROWX_DESKTOP_APPS_SOURCE: " com.example.notes , COM.EXAMPLE.NOTES " },
      "macos",
      apps,
    ).map(formatIdentity);
    expect(src).toEqual(["com.example.notes"]);
  });

  it("fails closed with desktop-setting-invalid on unparseable or unlisted entries", () => {
    expect(() =>
      desktopAppsSourceFrom({ BROWX_DESKTOP_APPS_SOURCE: "not-a-bundle" }, "macos", apps),
    ).toThrow(/^desktop-setting-invalid: BROWX_DESKTOP_APPS_SOURCE/);
    expect(() =>
      desktopAppsSourceFrom({ BROWX_DESKTOP_APPS_SOURCE: "com.example.unlisted" }, "macos", apps),
    ).toThrow(/^desktop-setting-invalid: BROWX_DESKTOP_APPS_SOURCE/);
  });
});

describe("BROWX_DESKTOP_APPS_EXPIRES (RFC 0025 section 3.5)", () => {
  it("unset and empty give an empty map", () => {
    expect(desktopAppsExpiresFrom({}, "macos").size).toBe(0);
    expect(desktopAppsExpiresFrom({ BROWX_DESKTOP_APPS_EXPIRES: " , " }, "macos").size).toBe(0);
  });

  it("parses id=unix-seconds pairs into unix ms, accepting 0 and past timestamps", () => {
    const map = desktopAppsExpiresFrom(
      {
        BROWX_DESKTOP_APPS_EXPIRES: "company.thebrowser.Browser=1700000000,com.apple.Terminal=0",
      },
      "macos",
    );
    expect(map.get(desktopIdentityKey(parseIdentity("macos", "COMPANY.THEBROWSER.BROWSER")))).toBe(
      1_700_000_000_000,
    );
    expect(map.get(desktopIdentityKey(parseIdentity("macos", "com.apple.Terminal")))).toBe(0);
  });

  it.each([
    ["missing equals", "company.thebrowser.Browser"],
    ["empty id", "=1700000000"],
    ["bad identity", "not-a-bundle=1700000000"],
    ["non-integer timestamp", "company.thebrowser.Browser=1700.5"],
    ["negative timestamp", "company.thebrowser.Browser=-10"],
    ["alpha timestamp", "company.thebrowser.Browser=never"],
    ["overflow timestamp", "company.thebrowser.Browser=999999999999999999"],
    ["duplicate id differing in case", "com.apple.Terminal=100,COM.APPLE.TERMINAL=200"],
  ])("fails closed with desktop-setting-invalid on %s", (_label, value) => {
    expect(() => desktopAppsExpiresFrom({ BROWX_DESKTOP_APPS_EXPIRES: value }, "macos")).toThrow(
      /^desktop-setting-invalid: BROWX_DESKTOP_APPS_EXPIRES/,
    );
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
      BROWX_DESKTOP_APPS_SOURCE: "exe:/usr/bin/a",
      BROWX_DESKTOP_APPS_EXPIRES: "exe:/usr/bin/a=1700000000",
      BROWX_DESKTOP_PERMABAN: "exe:/usr/bin/b",
      BROWX_DESKTOP_APP: "exe:/usr/bin/a",
      BROWX_DESKTOP_MAX_INPUTS: "1",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
      BROWX_DESKTOP_AX_TREE_APPS: "exe:/usr/bin/a",
      BROWX_DESKTOP_AX_ENHANCED_APPS: "exe:/usr/bin/a",
    });
    expect(JSON.stringify(layer).toLowerCase()).not.toContain("desktop");
    expect(Object.keys(BUILTIN_DEFAULTS).some((k) => k.toLowerCase().includes("desktop"))).toBe(
      false,
    );
  });
});
