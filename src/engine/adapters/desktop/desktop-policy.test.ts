// The desktop policy layer (RFC 0016 G1, G3, G4, G11, G12, D13, D15): the
// high-reach list, the app verdict table, the rate limits, the snapshot budget
// and the pid lease. Pure decisions, no desktop.

import { describe, expect, it } from "vitest";
import type { DesktopPlatform } from "../../desktop-types.js";
import {
  BROWXAI_SELF_BUNDLE_IDS,
  DESKTOP_HIGH_REACH_EXPIRY_DAYS,
  desktopAppVerdict,
  isBrowxaiSelf,
  isDesktopRememberable,
} from "./desktop-app-policy.js";
import { desktopAppsExpiresFrom, desktopAppsFrom, desktopPermabanFrom } from "./desktop-config.js";
import { DEFAULT_TREE_BUDGET, effectiveTreeBudget, treeCeilingFrom } from "./desktop-budget.js";
import { SessionDesktopGuard } from "./desktop-guard.js";
import {
  highReachCategory,
  highReachEntries,
  type HighReachCategory,
} from "./desktop-high-reach.js";
import { parseIdentity } from "./desktop-identity.js";
import { DesktopLeaseTable } from "./desktop-lease.js";
import { DEFAULT_DESKTOP_LIMITS, DesktopRateLimiter } from "./desktop-limits.js";

describe("the high-reach list (G4)", () => {
  it.each([
    ["macos", "com.apple.Terminal", "terminal"],
    ["macos", "COM.GOOGLE.CHROME", "browser"],
    ["macos", "Company.TheBrowser.Browser", "browser"],
    ["macos", "com.apple.keychainaccess", "password-manager"],
    ["macos", "com.apple.ActivityMonitor", "system-settings"],
    ["macos", "com.apple.finder", "file-manager"],
    ["macos", "COM.APPLE.FINDER", "file-manager"],
    ["windows", "path:C:\\Windows\\System32\\cmd.exe", "terminal"],
    ["windows", "path:D:\\tools\\PowerShell\\pwsh.exe", "terminal"],
    ["windows", "aumid:Microsoft.WindowsTerminal_8wekyb3d8bbwe!App", "terminal"],
    ["windows", "path:C:\\Windows\\regedit.exe", "system-settings"],
    ["windows", "path:C:\\Windows\\System32\\mstsc.exe", "remote-access"],
    ["linux", "exe:/usr/bin/konsole", "terminal"],
    ["linux", "exe:/opt/firefox/firefox", "browser"],
    ["linux", "desktop:org.gnome.Settings.desktop", "system-settings"],
    ["linux", "exe:/usr/bin/pkexec", "security"],
  ] as const)("%s %s is %s", (platform, raw, category) => {
    expect(highReachCategory(parseIdentity(platform, raw))).toBe(category);
  });

  it.each([
    ["macos", "com.example.mail"],
    // On the built-in block list, so no longer on this one.
    ["macos", "com.apple.systempreferences"],
    ["linux", "exe:/usr/libexec/polkit-gnome-authentication-agent-1"],
    ["windows", "path:C:\\Program Files\\Contoso\\mail.exe"],
    ["linux", "exe:/usr/bin/gnome-calculator"],
  ] as const)("%s %s is not high-reach", (platform, raw) => {
    expect(highReachCategory(parseIdentity(platform, raw))).toBeUndefined();
  });

  it("every OS names the categories RFC 0016 G4 lists", () => {
    const required: HighReachCategory[] = [
      "terminal",
      "browser",
      "password-manager",
      "system-settings",
      "installer",
      "remote-access",
    ];
    for (const platform of ["macos", "windows", "linux"] as DesktopPlatform[]) {
      const table = highReachEntries(platform);
      for (const c of required) expect(table[c].length, `${platform} ${c}`).toBeGreaterThan(0);
    }
  });
});

describe("desktopAppVerdict (G1, G3, G4)", () => {
  const apps = desktopAppsFrom(
    { BROWX_DESKTOP_APPS: "com.example.mail,com.apple.Terminal" },
    "macos",
  );
  const verdict = (verb: "open" | "launch" | "quit", raw: string, list = apps) =>
    desktopAppVerdict(verb, parseIdentity("macos", raw), list, "macos");

  it("an empty list refuses every verb", () => {
    for (const verb of ["open", "launch", "quit"] as const) {
      expect(verdict(verb, "com.example.mail", [])).toMatchObject({
        kind: "refuse",
        code: "desktop-app-not-allowlisted",
      });
    }
  });

  it("listed and not high-reach: allowed", () => {
    for (const verb of ["open", "launch", "quit"] as const) {
      expect(verdict(verb, "com.example.mail")).toEqual({
        kind: "allow",
        identity: "com.example.mail",
      });
    }
  });

  it("listed and high-reach: a person at every open and launch, quit allowed", () => {
    // The category rides the verdict, so the open and the launch prompt carry the same one.
    // The `why` names the verb the person is asked about.
    expect(verdict("open", "com.apple.Terminal")).toEqual({
      kind: "confirm",
      identity: "com.apple.Terminal",
      why: "on the built-in high-reach list (terminal), so every session open asks a person",
      category: "terminal",
    });
    expect(verdict("launch", "com.apple.Terminal")).toEqual({
      kind: "confirm",
      identity: "com.apple.Terminal",
      why: "on the built-in high-reach list (terminal), so every launch asks a person",
      category: "terminal",
    });
    expect(verdict("quit", "com.apple.Terminal")).toMatchObject({ kind: "allow" });
  });

  it("not listed and high-reach: refused for every verb", () => {
    for (const verb of ["open", "launch", "quit"] as const) {
      expect(verdict(verb, "com.google.Chrome")).toMatchObject({
        kind: "refuse",
        code: "desktop-app-high-reach",
      });
    }
  });

  it("not listed otherwise: a person for open and launch, quit refused", () => {
    expect(verdict("open", "com.example.notes")).toMatchObject({
      kind: "confirm",
      why: "not on BROWX_DESKTOP_APPS",
    });
    expect(verdict("launch", "com.example.notes")).toEqual({
      kind: "confirm",
      identity: "com.example.notes",
      why: "not on BROWX_DESKTOP_APPS",
    });
    expect(verdict("quit", "com.example.notes")).toMatchObject({
      kind: "refuse",
      code: "desktop-app-not-allowlisted",
    });
  });
});

describe("desktopAppVerdict: Browxai itself (desktop-app-self)", () => {
  const SELF = [
    "com.kalebtec.browxai",
    "COM.KALEBTEC.BROWXAI.DESKTOP-HELPER",
    "com.kalebtec.browxai.node",
    "com.kalebtec.browxai.fixture-macos",
  ];
  const listed = desktopAppsFrom(
    { BROWX_DESKTOP_APPS: "com.kalebtec.browxai,com.kalebtec.browxai.desktop-helper" },
    "macos",
  );

  it("names exactly the app and its helper", () => {
    expect(BROWXAI_SELF_BUNDLE_IDS).toEqual([
      "com.kalebtec.browxai",
      "com.kalebtec.browxai.desktop-helper",
    ]);
  });

  it.each(SELF)("%s is refused for every verb, listed or not", (raw) => {
    for (const list of [[], listed]) {
      for (const verb of ["open", "launch", "quit"] as const) {
        const v = desktopAppVerdict(verb, parseIdentity("macos", raw), list, "macos");
        expect(v, `${verb} with ${list.length} listed`).toMatchObject({
          kind: "refuse",
          code: "desktop-app-self",
        });
        expect(v.kind === "refuse" && v.error).toMatch(/^desktop-app-self: .*Browxai itself/);
      }
    }
  });

  it("matches the family only: the id itself or the id plus a dot", () => {
    for (const raw of ["com.kalebtec.fixture-macos", "com.kalebtec.browxaix"]) {
      expect(isBrowxaiSelf(parseIdentity("macos", raw)), raw).toBe(false);
    }
    expect(isBrowxaiSelf(parseIdentity("linux", "exe:/usr/bin/com.kalebtec.browxai"))).toBe(false);
    expect(isBrowxaiSelf(parseIdentity("linux", "exe:/opt/b/browxai-desktop-helper"))).toBe(true);
  });

  it("names the app, never the identity, and keeps the identity in detail", () => {
    const v = desktopAppVerdict(
      "open",
      parseIdentity("macos", "com.kalebtec.browxai"),
      [],
      "macos",
    );
    expect(v).toMatchObject({
      kind: "refuse",
      detail: { identity: "com.kalebtec.browxai", list: "built-in", listed: false },
    });
    expect(v.kind === "refuse" && v.error).not.toContain("com.kalebtec");
  });

  it("a guard never reports Browxai itself as listed", () => {
    const guard = new SessionDesktopGuard("macos", listed, DEFAULT_DESKTOP_LIMITS);
    expect(guard.listed("com.kalebtec.browxai")).toBe(false);
    expect(guard.listed("com.kalebtec.browxai.desktop-helper")).toBe(false);
    expect(guard.verdict("open", "com.kalebtec.browxai")).toMatchObject({
      code: "desktop-app-self",
    });
  });
});

describe("desktopAppVerdict: the built-in block list (desktop-app-permabanned)", () => {
  const listed = desktopAppsFrom(
    { BROWX_DESKTOP_APPS: "com.apple.systempreferences,com.example.mail" },
    "macos",
  );

  it("refuses System Settings for every verb before the allowlist, listed or not", () => {
    for (const list of [[], listed]) {
      for (const verb of ["open", "launch", "quit"] as const) {
        const v = desktopAppVerdict(
          verb,
          parseIdentity("macos", "com.apple.systempreferences"),
          list,
          "macos",
        );
        expect(v, `${verb} with ${list.length} listed`).toMatchObject({
          kind: "refuse",
          code: "desktop-app-permabanned",
        });
        expect(v.kind === "refuse" && v.error).toMatch(
          /^desktop-app-permabanned: An agent can't .*System Settings\./,
        );
        expect(v.kind === "refuse" && v.error.includes("BROWX_DESKTOP_APPS")).toBe(list.length > 0);
      }
    }
  });

  it("names an app with no display name as that app", () => {
    const v = desktopAppVerdict(
      "open",
      parseIdentity("macos", "com.apple.SecurityAgent"),
      [],
      "macos",
    );
    expect(v.kind === "refuse" && v.error).toMatch(/open a session on that app\./);
  });

  it("a guard never reports a blocked app as listed", () => {
    const guard = new SessionDesktopGuard("macos", listed, DEFAULT_DESKTOP_LIMITS);
    expect(guard.listed("com.apple.systempreferences")).toBe(false);
    expect(guard.listed("com.example.mail")).toBe(true);
  });
});

describe("desktopAppVerdict: RFC 0025 P3 verdict table v2, permaban, expiry and rememberable", () => {
  const mac = (raw: string) => parseIdentity("macos", raw);

  it("person permaban overrides Permanent Allow (file or env) and high-reach with no prompt", () => {
    const apps = desktopAppsFrom(
      { BROWX_DESKTOP_APPS: "com.example.bank,com.apple.Terminal" },
      "macos",
    );
    const permaban = desktopPermabanFrom(
      { BROWX_DESKTOP_PERMABAN: "COM.EXAMPLE.BANK,com.apple.Terminal" },
      "macos",
    );
    for (const appChannel of [false, true]) {
      for (const verb of ["open", "launch", "quit"] as const) {
        const bank = desktopAppVerdict(verb, mac("com.example.bank"), apps, "macos", {
          permaban,
          fileAllows: apps,
          appChannel,
        });
        expect(bank).toMatchObject({
          kind: "refuse",
          code: "desktop-app-permabanned",
          detail: { identity: "com.example.bank", list: "person", listed: true },
        });
        expect(bank.kind === "refuse" && bank.error).not.toContain("com.example.bank");

        const term = desktopAppVerdict(verb, mac("com.apple.Terminal"), apps, "macos", {
          permaban,
          appChannel,
        });
        expect(term).toMatchObject({
          kind: "refuse",
          code: "desktop-app-permabanned",
          detail: { identity: "com.apple.Terminal", list: "person", listed: true },
        });
      }
    }
  });

  it("built-in permaban is strictly additive: omitting it from BROWX_DESKTOP_PERMABAN never unbans it", () => {
    const apps = desktopAppsFrom({ BROWX_DESKTOP_APPS: "com.apple.systempreferences" }, "macos");
    const v = desktopAppVerdict("open", mac("com.apple.systempreferences"), apps, "macos", {
      permaban: [],
      fileAllows: apps,
      appChannel: true,
    });
    expect(v).toMatchObject({
      kind: "refuse",
      code: "desktop-app-permabanned",
      detail: { list: "built-in", listed: true },
    });
  });

  it("isDesktopRememberable obeys every RFC 0025 rule (channel, unsigned, cooldown, R7, R8, R9)", () => {
    expect(isDesktopRememberable({ appChannel: false, source: "none" })).toBe(false);
    expect(isDesktopRememberable({ appChannel: true, source: "none" })).toBe(true);
    expect(isDesktopRememberable({ appChannel: true, source: "none", unsigned: true })).toBe(false);
    expect(isDesktopRememberable({ appChannel: true, source: "none", inCooldown: true })).toBe(
      false,
    );
    // R7: env-listed high-reach hides the box before and after P8.
    expect(
      isDesktopRememberable({
        appChannel: true,
        source: "env",
        category: "browser",
        highReachAlwaysAllow: false,
      }),
    ).toBe(false);
    expect(
      isDesktopRememberable({
        appChannel: true,
        source: "env",
        category: "browser",
        highReachAlwaysAllow: true,
      }),
    ).toBe(false);
    // R8: unlisted high-reach hides the box when highReachAlwaysAllow is false,
    // offers it by default in P8 (and when true) unless unsigned or in cooldown.
    expect(
      isDesktopRememberable({
        appChannel: true,
        source: "none",
        category: "browser",
      }),
    ).toBe(true);
    expect(
      isDesktopRememberable({
        appChannel: true,
        source: "none",
        category: "browser",
        highReachAlwaysAllow: false,
      }),
    ).toBe(false);
    expect(
      isDesktopRememberable({
        appChannel: true,
        source: "none",
        category: "browser",
        highReachAlwaysAllow: true,
      }),
    ).toBe(true);
    expect(
      isDesktopRememberable({
        appChannel: true,
        source: "none",
        category: "browser",
        highReachAlwaysAllow: true,
        unsigned: true,
      }),
    ).toBe(false);
  });

  it("R5 high-reach file allow respects expiry boundary and P8 gate", () => {
    const apps = desktopAppsFrom({ BROWX_DESKTOP_APPS: "company.thebrowser.Browser" }, "macos");
    const expires = desktopAppsExpiresFrom(
      { BROWX_DESKTOP_APPS_EXPIRES: "company.thebrowser.Browser=1000" },
      "macos",
    );
    expect(DESKTOP_HIGH_REACH_EXPIRY_DAYS).toBe(30);

    // Before expiry, pre-P8: prompts without rememberable.
    expect(
      desktopAppVerdict("open", mac("company.thebrowser.Browser"), apps, "macos", {
        fileAllows: apps,
        expires,
        nowMs: 999_999,
        appChannel: true,
        highReachAlwaysAllow: false,
      }),
    ).toMatchObject({ kind: "confirm", category: "browser" });

    // Before expiry, post-P8: allows with audit flag and R5 open notice metadata.
    expect(
      desktopAppVerdict("open", mac("company.thebrowser.Browser"), apps, "macos", {
        fileAllows: apps,
        expires,
        nowMs: 999_999,
        appChannel: true,
        highReachAlwaysAllow: true,
      }),
    ).toEqual({
      kind: "allow",
      identity: "company.thebrowser.Browser",
      openNoticeVia: "always-allow-high-reach",
      audit: true,
      category: "browser",
    });

    // Default P8 (highReachAlwaysAllow omitted): allows with audit and R5 notice metadata.
    expect(
      desktopAppVerdict("open", mac("company.thebrowser.Browser"), apps, "macos", {
        fileAllows: apps,
        appChannel: true,
      }),
    ).toEqual({
      kind: "allow",
      identity: "company.thebrowser.Browser",
      openNoticeVia: "always-allow-high-reach",
      audit: true,
      category: "browser",
    });

    // At exact expiry timestamp (nowMs === 1_000_000): treated as expired, falls through to R8 (no expiryDays in P8).
    const expiredVerdict = desktopAppVerdict(
      "open",
      mac("company.thebrowser.Browser"),
      apps,
      "macos",
      {
        fileAllows: apps,
        expires,
        nowMs: 1_000_000,
        appChannel: true,
        highReachAlwaysAllow: true,
      },
    );
    expect(expiredVerdict).toMatchObject({
      kind: "confirm",
      category: "browser",
      rememberable: true,
      expired: true,
    });
    expect(expiredVerdict.kind === "confirm" && expiredVerdict.expiryDays).toBeUndefined();
  });

  it("SessionDesktopGuard.listed excludes person-permabanned and expired file high-reach entries", () => {
    let now = 999_000;
    const apps = desktopAppsFrom(
      { BROWX_DESKTOP_APPS: "com.example.bank,company.thebrowser.Browser,com.example.mail" },
      "macos",
    );
    const permaban = desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: "com.example.bank" }, "macos");
    const expires = desktopAppsExpiresFrom(
      { BROWX_DESKTOP_APPS_EXPIRES: "company.thebrowser.Browser=1000" },
      "macos",
    );
    const guard = new SessionDesktopGuard("macos", apps, DEFAULT_DESKTOP_LIMITS, () => now, {
      permaban,
      fileAllows: apps,
      expires,
    });
    expect(guard.listed("com.example.bank")).toBe(false);
    expect(guard.listed("com.example.mail")).toBe(true);
    expect(guard.listed("company.thebrowser.Browser")).toBe(true);
    now = 1_000_000;
    expect(guard.listed("company.thebrowser.Browser")).toBe(false);
  });

  it("canonicalizes Windows and Linux path aliases against R3 permaban", () => {
    const winBan = desktopPermabanFrom(
      { BROWX_DESKTOP_PERMABAN: "path:C:\\Apps\\bank.exe" },
      "windows",
    );
    expect(
      desktopAppVerdict(
        "open",
        parseIdentity("windows", "path:c:\\apps\\.\\\\bank.exe"),
        [],
        "windows",
        { permaban: winBan, appChannel: true },
      ),
    ).toMatchObject({
      kind: "refuse",
      code: "desktop-app-permabanned",
      detail: { list: "person" },
    });

    const linBan = desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: "exe:/usr/bin/bank" }, "linux");
    expect(
      desktopAppVerdict("launch", parseIdentity("linux", "exe:/usr//bin/./bank"), [], "linux", {
        permaban: linBan,
        appChannel: true,
      }),
    ).toMatchObject({
      kind: "refuse",
      code: "desktop-app-permabanned",
      detail: { list: "person" },
    });
  });

  it.todo("hides rememberable from live bundle signer inspection once P5 wires unsigned facts");
});

describe("SessionDesktopGuard", () => {
  const apps = desktopAppsFrom({ BROWX_DESKTOP_APPS: "exe:/usr/bin/a" }, "linux");
  const guard = new SessionDesktopGuard("linux", apps, DEFAULT_DESKTOP_LIMITS);

  it("treats an identity that does not parse as off the list", () => {
    expect(guard.listed("exe:/usr/bin/a")).toBe(true);
    expect(guard.listed("not an identity")).toBe(false);
  });

  it("canonical refuses an identity in another OS's form", () => {
    expect(() => guard.canonical("com.example.mail")).toThrow(/^desktop-app-list-invalid: /);
  });
});

describe("DesktopRateLimiter (G11, D13)", () => {
  it("refuses past the per-session limit and does not count the refusal", () => {
    const limiter = new DesktopRateLimiter({ ...DEFAULT_DESKTOP_LIMITS, launch: 2 });
    limiter.take("launch");
    limiter.take("launch");
    expect(() => limiter.take("launch")).toThrow(
      /^desktop-rate-limit: .*BROWX_DESKTOP_MAX_LAUNCHES/,
    );
    expect(() => limiter.take("launch")).toThrow(/desktop-rate-limit/);
  });

  it("refuses more inputs in one second than the per-second limit", () => {
    let t = 0;
    const limiter = new DesktopRateLimiter(
      { ...DEFAULT_DESKTOP_LIMITS, inputsPerSecond: 3 },
      () => t,
    );
    for (let i = 0; i < 3; i++) limiter.take("input");
    expect(() => limiter.take("input")).toThrow(/BROWX_DESKTOP_MAX_INPUTS_PER_SECOND/);
    t = 1_000;
    expect(() => limiter.take("input")).not.toThrow();
  });

  it("zero forbids the action", () => {
    const limiter = new DesktopRateLimiter({ ...DEFAULT_DESKTOP_LIMITS, focus: 0 });
    expect(() => limiter.take("focus")).toThrow(/BROWX_DESKTOP_MAX_FOCUS/);
  });

  it("the defaults are D13's", () => {
    expect(DEFAULT_DESKTOP_LIMITS).toEqual({
      inputsPerSecond: 10,
      input: 5_000,
      launch: 20,
      focus: 60,
    });
  });
});

describe("the snapshot budget (D15)", () => {
  it("defaults to one window, 1500 nodes, depth 40, 2000 ms, visible only", () => {
    expect(DEFAULT_TREE_BUDGET).toEqual({
      maxNodes: 1_500,
      maxDepth: 40,
      maxMs: 2_000,
      includeHidden: false,
      scope: "window",
    });
  });

  it("the operator raises the ceiling; a call only lowers it", () => {
    const ceiling = treeCeilingFrom({ BROWX_DESKTOP_MAX_NODES: "5000" });
    expect(ceiling.maxNodes).toBe(5_000);
    expect(effectiveTreeBudget(ceiling, { maxNodes: 9_000 }).maxNodes).toBe(5_000);
    expect(effectiveTreeBudget(ceiling, { maxNodes: 100, maxDepth: 99 })).toMatchObject({
      maxNodes: 100,
      maxDepth: 40,
    });
    expect(effectiveTreeBudget(ceiling, { maxMs: -5 }).maxMs).toBe(0);
  });
});

describe("DesktopLeaseTable (G12)", () => {
  it("one session per pid, naming the holder", () => {
    const leases = new DesktopLeaseTable();
    const release = leases.claim(42, "a", "com.example.mail");
    expect(() => leases.claim(42, "b", "com.example.mail")).toThrow(
      /^desktop-app-leased: .*session "a"/,
    );
    expect(() => leases.claim(42, "a", "com.example.mail")).not.toThrow();
    release();
    expect(leases.holder(42)).toBeUndefined();
    expect(() => leases.claim(42, "b", "com.example.mail")).not.toThrow();
  });

  it("a stale release does not drop another session's lease", () => {
    const leases = new DesktopLeaseTable();
    const releaseA = leases.claim(7, "a", "x.y");
    releaseA();
    leases.claim(7, "b", "x.y");
    releaseA();
    expect(leases.holder(7)).toBe("b");
  });
});
