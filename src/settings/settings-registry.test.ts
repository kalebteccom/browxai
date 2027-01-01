import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  SettingsRegistryError,
  doesSettingChangeWiden,
  evaluateSettingChange,
  gateForSettingChange,
  loadSettingsRegistry,
  parseSettingsRegistry,
  settingPaneDisplayName,
  strictestGate,
  validateSettingsRegistry,
  type SettingsRegistry,
} from "./settings-registry.js";
import {
  MAX_SETTING_LIST_ITEMS,
  MAX_SETTING_STRING_LENGTH,
  SETTING_VALIDATORS,
  normalizeSettingDirPath,
  serializeSettingForEnv,
  validateSettingValue,
} from "./settings-validators.js";

const TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "registry.json"), "utf8");
const fresh = (): SettingsRegistry => JSON.parse(TEXT) as SettingsRegistry;

function problemsAfter(edit: (r: SettingsRegistry) => void): string[] {
  const r = fresh();
  edit(r);
  return validateSettingsRegistry(r);
}

describe("settings registry loader and validator", () => {
  it("validates and loads the checked-in registry.json cleanly", () => {
    expect(validateSettingsRegistry(JSON.parse(TEXT))).toEqual([]);
    const loaded = loadSettingsRegistry();
    expect(loaded.version).toBe(1);
    expect(loaded.entries.length).toBe(125);
    expect(loaded.entries.filter((e) => e.status === "settable")).toHaveLength(81);
    expect(loaded.entries.filter((e) => e.status === "hard-line")).toHaveLength(12);
    expect(loaded.entries.filter((e) => e.status === "not-app")).toHaveLength(18);
    expect(loaded.entries.filter((e) => e.status === "not-a-setting")).toHaveLength(14);
  });

  it("every named validator is referenced by at least one settable entry", () => {
    const used = new Set(
      loadSettingsRegistry()
        .entries.map((e) => e.validator)
        .filter(Boolean),
    );
    expect([...used].sort()).toEqual([...SETTING_VALIDATORS].sort());
  });

  const refused: ReadonlyArray<readonly [string, (r: SettingsRegistry) => void, RegExp]> = [
    ["unknown top-level field", (r) => Object.assign(r, { extra: 1 }), /unknown field "extra"/],
    ["version other than 1", (r) => Object.assign(r, { version: 2 }), /version: must be 1/],
    [
      "unknown entry field",
      (r) => Object.assign(r.entries[0]!, { bogus: true }),
      /unknown field "bogus"/,
    ],
    ["duplicate id", (r) => (r.entries[1]!.id = r.entries[0]!.id), /duplicate id/],
    ["duplicate env", (r) => (r.entries[1]!.env = r.entries[0]!.env), /duplicate env/],
    [
      "duplicate configKey",
      (r) => (r.entries[1]!.configKey = r.entries[0]!.configKey),
      /duplicate configKey/,
    ],
    [
      "duplicate fileKey",
      (r) => (r.entries[1]!.fileKey = r.entries[0]!.fileKey),
      /duplicate fileKey/,
    ],
    ["invalid entry id format", (r) => (r.entries[0]!.id = "bad-id"), /must match area\.name/],
    ["invalid env name", (r) => (r.entries[0]!.env = "NOT_BROWX"), /BROWX_\*/],
    [
      "entry with neither env nor configKey",
      (r) => {
        r.entries[0]!.env = null;
        r.entries[0]!.configKey = null;
      },
      /must name an env variable or a configKey/,
    ],
    [
      "kinds out of canonical order",
      (r) => {
        const ws = r.entries.find((e) => e.env === "BROWX_WORKSPACE")!;
        ws.kind = ["path", "widening"];
      },
      /in that order/,
    ],
    [
      "unknown validator",
      (r) => Object.assign(r.entries[0]!, { validator: "nope" }),
      /unknown validator/,
    ],
    [
      "settable entry missing validator",
      (r) => (r.entries[0]!.validator = null),
      /validator: required for settable/,
    ],
    [
      "widening settable entry with ignore onInvalid",
      (r) => (r.entries[0]!.onInvalid = "ignore"),
      /widening entries must be fail-closed/,
    ],
    [
      "narrowing settable entry with ignore onInvalid",
      (r) => {
        const masked = r.entries.find((e) => e.id === "credentials.requireMaskedInput")!;
        masked.onInvalid = "ignore";
      },
      /narrowing entries must be strictest/,
    ],
    [
      "secret-adjacent entry with export true",
      (r) => {
        const prov = r.entries.find((e) => e.id === "credentials.provider")!;
        prov.export = true;
      },
      /secret and secret-adjacent entries must set export to false/,
    ],
    [
      "hard-line entry missing hardLine metadata",
      (r) => {
        const ro = r.entries.find((e) => e.env === "BROWX_CONFIG_READONLY")!;
        ro.hardLine = null;
      },
      /hardLine: required object/,
    ],
    [
      "settable entry carrying hardLine metadata",
      (r) =>
        (r.entries[0]!.hardLine = {
          rule: "H1",
          reason: "bad",
          showReadOnly: true,
        }),
      /hardLine: must be null/,
    ],
    [
      "hard-line entry with non-none gate",
      (r) => {
        const ro = r.entries.find((e) => e.env === "BROWX_CONFIG_READONLY")!;
        ro.gate = "owner";
      },
      /non-settable entries must use gate "none"/,
    ],
    [
      "default value failing its own validator",
      (r) => {
        const pool = r.entries.find((e) => e.id === "attach.poolMax")!;
        pool.default = 0;
      },
      /fails validator "positive-int"/,
    ],
    [
      "title with double quote rejected",
      (r) => (r.entries[0]!.title = 'Bad "quote"'),
      /plain ASCII text/,
    ],
    [
      "widens order with fewer than two items",
      (r) => (r.entries[0]!.widens = { order: ["only"] }),
      /at least two distinct plain strings/,
    ],
    [
      "non-boolean emptyWidens",
      (r) => Object.assign(r.entries[0]!, { emptyWidens: "yes" }),
      /emptyWidens: must be boolean/,
    ],
    [
      "settable widening entry (BROWX_DESKTOP_AX_ENHANCED_APPS) with gate none and no ownerValues",
      (r) => {
        const ax = r.entries.find((e) => e.env === "BROWX_DESKTOP_AX_ENHANCED_APPS")!;
        ax.gate = "none";
      },
      /settable entry that can widen must set a non-none gate or non-empty ownerValues/,
    ],
    [
      "settable entry with emptyWidens true and gate none",
      (r) => {
        const headless = r.entries.find((e) => e.id === "browser.headless")!;
        headless.emptyWidens = true;
      },
      /settable entry that can widen must set a non-none gate or non-empty ownerValues/,
    ],
    [
      "secret entry moved off hard-line",
      (r) => {
        const key = r.entries.find((e) => e.env === "BROWX_CAPTCHA_API_KEY")!;
        key.status = "not-app";
        key.hardLine = null;
      },
      /secret entries must have status "hard-line"/,
    ],
  ];

  it.each(refused)("refuses %s", (_name, edit, pattern) => {
    expect(problemsAfter(edit).join("\n")).toMatch(pattern);
  });

  it("parseSettingsRegistry collects all problems and rejects malformed JSON", () => {
    const broken = fresh();
    broken.entries[0]!.id = "bad";
    broken.entries[1]!.gate = "owner";
    broken.entries[1]!.onInvalid = "ignore";
    let caught: unknown;
    try {
      parseSettingsRegistry(JSON.stringify(broken));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SettingsRegistryError);
    expect((caught as SettingsRegistryError).problems.length).toBeGreaterThanOrEqual(2);
    expect(() => parseSettingsRegistry("{")).toThrow(/not JSON/);
  });

  it("serialises validated typed values to their expected env strings", () => {
    expect(serializeSettingForEnv(true)).toBe("1");
    expect(serializeSettingForEnv(false)).toBe("0");
    expect(serializeSettingForEnv(1500)).toBe("1500");
    expect(serializeSettingForEnv("chromium")).toBe("chromium");
    expect(serializeSettingForEnv(["a", "b"])).toBe("a,b");
    expect(
      serializeSettingForEnv({ acme: ["https://a.example.com", "https://b.example.com"] }),
    ).toBe("acme=https://a.example.com|https://b.example.com");
    expect(validateSettingValue("positive-int", 8)).toEqual({ ok: true });
    expect(validateSettingValue("positive-int", 0)).toEqual({
      ok: false,
      code: "invalid-positive-int",
    });
  });

  it("classifies widening transitions including emptyWidens and reverse widensExceptions", () => {
    const loaded = loadSettingsRegistry();
    const byId = (id: string) => loaded.entries.find((e) => e.id === id)!;

    const allowed = byId("sites.allowedOrigins");
    expect(doesSettingChangeWiden(allowed, ["https://a.example.com"], [])).toBe(true);
    expect(gateForSettingChange(allowed, ["https://a.example.com"], [])).toBe("sheet");
    expect(doesSettingChangeWiden(allowed, [], ["https://a.example.com"])).toBe(false);
    expect(gateForSettingChange(allowed, [], ["https://a.example.com"])).toBe("none");

    const hooks = byId("approvals.confirmRequired");
    expect(
      doesSettingChangeWiden(
        hooks,
        ["navigate_off_allowlist", "byob_action"],
        ["navigate_off_allowlist"],
      ),
    ).toBe(true);
    expect(
      doesSettingChangeWiden(
        hooks,
        ["navigate_off_allowlist"],
        ["navigate_off_allowlist", "native_device_app"],
      ),
    ).toBe(true);
    expect(
      doesSettingChangeWiden(
        hooks,
        ["navigate_off_allowlist", "native_desktop_app"],
        ["navigate_off_allowlist"],
      ),
    ).toBe(false);

    const credOrigins = byId("credentials.origins");
    expect(
      doesSettingChangeWiden(
        credOrigins,
        { acme: ["https://a.example.com"] },
        { acme: ["https://a.example.com", "https://b.example.com"] },
      ),
    ).toBe(true);
    expect(
      gateForSettingChange(
        credOrigins,
        { acme: ["https://a.example.com", "https://b.example.com"] },
        { acme: ["https://a.example.com"] },
      ),
    ).toBe("none");

    // Case-insensitive bundleIdList comparison (RFC 0023 S4 + RFC 0025).
    const desktopApps = byId("desktop.apps");
    expect(evaluateSettingChange(desktopApps, ["com.example.App"], ["COM.EXAMPLE.APP"])).toEqual({
      widens: false,
      gate: "none",
      ownerItems: [],
    });
    expect(
      evaluateSettingChange(desktopApps, ["com.example.App"], ["COM.EXAMPLE.APP", "com.example.B"]),
    ).toEqual({
      widens: true,
      gate: "owner",
      ownerItems: [],
    });

    // Strictest gate ordering and pane labels.
    expect(strictestGate("none", "sheet")).toBe("sheet");
    expect(strictestGate("sheet", "owner")).toBe("owner");
    expect(strictestGate("owner", "none")).toBe("owner");
    expect(settingPaneDisplayName("desktop-apps")).toBe("Desktop Apps");
    expect(settingPaneDisplayName("approvals")).toBe("Approvals");
  });

  it("enforces string length caps, list item caps, and URL userinfo refusals", () => {
    const exactMax = "a".repeat(MAX_SETTING_STRING_LENGTH);
    const overMax = "a".repeat(MAX_SETTING_STRING_LENGTH + 1);
    expect(validateSettingValue("non-empty-string", exactMax)).toEqual({ ok: true });
    expect(validateSettingValue("non-empty-string", overMax)).toEqual({
      ok: false,
      code: "string-too-long",
    });

    const exactItems = Array.from({ length: MAX_SETTING_LIST_ITEMS }, (_, i) => `k${i}`);
    const overItems = Array.from({ length: MAX_SETTING_LIST_ITEMS + 1 }, (_, i) => `k${i}`);
    expect(validateSettingValue("non-empty-string-list", exactItems)).toEqual({ ok: true });
    expect(validateSettingValue("non-empty-string-list", overItems)).toEqual({
      ok: false,
      code: "too-many-items",
    });

    const overMap: Record<string, string[]> = {};
    for (let i = 0; i <= MAX_SETTING_LIST_ITEMS; i++) {
      overMap[`acct${i}`] = ["https://app.example.com"];
    }
    expect(validateSettingValue("credential-origins-map", overMap)).toEqual({
      ok: false,
      code: "too-many-items",
    });

    expect(validateSettingValue("loopback-url", "http://user@127.0.0.1:9222")).toEqual({
      ok: false,
      code: "url-userinfo-not-allowed",
    });
    expect(validateSettingValue("non-loopback-http-url", "https://user@phone.local:8100")).toEqual({
      ok: false,
      code: "url-userinfo-not-allowed",
    });
    // A URL that carries a password is built from parts, so no credential-shaped literal sits in the source.
    const withPassword = ["http://user", "pw"].join(":") + "@127.0.0.1:9222";
    expect(validateSettingValue("loopback-url", withPassword)).toEqual({
      ok: false,
      code: "url-userinfo-not-allowed",
    });
  });

  it("enforces strict origin-list validation without userinfo, path, trailing slash, query, or fragment", () => {
    const withPasswordOrigin = ["https://user", "pw"].join(":") + "@app.example.com";
    expect(validateSettingValue("origin-list", ["https://user@app.example.com"])).toEqual({
      ok: false,
      code: "url-userinfo-not-allowed",
    });
    expect(validateSettingValue("origin-list", [withPasswordOrigin])).toEqual({
      ok: false,
      code: "url-userinfo-not-allowed",
    });
    for (const bad of [
      "https://app.example.com/foo",
      "https://app.example.com/",
      "https://app.example.com?a=1",
      "https://app.example.com?",
      "https://app.example.com#frag",
      "https://app.example.com#",
    ]) {
      expect(validateSettingValue("origin-list", [bad]), bad).toEqual({
        ok: false,
        code: "invalid-origin",
      });
    }
    expect(
      validateSettingValue("origin-list", [
        "https://app.example.com",
        "https://*.cdn.example.com",
        "http://localhost:3000",
      ]),
    ).toEqual({ ok: true });
  });

  it("normalizes dot-dot paths, blocks macOS Firmlink/Volume aliases, and blocks symlinks into Application Support", () => {
    expect(normalizeSettingDirPath("/tmp/sub/../browxai-work")).toBe("/tmp/browxai-work");
    expect(normalizeSettingDirPath("~/sub/../browxai-work")).toBe("~/browxai-work");
    expect(validateSettingValue("workspace-path", "/tmp/sub/../browxai-work")).toEqual({
      ok: true,
    });
    expect(validateSettingValue("workspace-path", "~/sub/../browxai-work")).toEqual({ ok: true });
    expect(
      validateSettingValue("workspace-path", "~/sub/../Library/Application Support/Browxai"),
    ).toEqual({ ok: false, code: "path-app-support" });
    expect(validateSettingValue("workspace-path", "~/../other/work")).toEqual({
      ok: false,
      code: "path-not-normalized",
    });

    // Build macOS Firmlink and Volume alias paths dynamically so no literal home prefix sits in source.
    const firmlinkAppSupport = [
      "",
      "System",
      "Volumes",
      "Data",
      "Users",
      "alice",
      "Library",
      "Application Support",
      "Browxai",
    ].join("/");
    const firmlinkHome = ["", "System", "Volumes", "Data", "Users", "alice"].join("/");
    const volumeAppSupport = [
      "",
      "Volumes",
      "Macintosh HD",
      "Users",
      "alice",
      "Library",
      "Application Support",
      "Browxai",
      "run",
    ].join("/");
    const volumeHome = ["", "Volumes", "Macintosh HD", "Users", "alice"].join("/");
    expect(validateSettingValue("workspace-path", firmlinkAppSupport)).toEqual({
      ok: false,
      code: "path-app-support",
    });
    expect(validateSettingValue("workspace-path", firmlinkHome)).toEqual({
      ok: false,
      code: "path-too-broad",
    });
    expect(validateSettingValue("workspace-path", volumeAppSupport)).toEqual({
      ok: false,
      code: "path-app-support",
    });
    expect(validateSettingValue("workspace-path", volumeHome)).toEqual({
      ok: false,
      code: "path-too-broad",
    });

    // Root and Linux/non-Users home roots and Application Support trees must also fail closed.
    expect(validateSettingValue("workspace-path", "/root")).toEqual({
      ok: false,
      code: "path-too-broad",
    });
    expect(validateSettingValue("workspace-path", "/var/root")).toEqual({
      ok: false,
      code: "path-too-broad",
    });
    expect(
      validateSettingValue("workspace-path", "/root/Library/Application Support/Browxai"),
    ).toEqual({
      ok: false,
      code: "path-app-support",
    });
    expect(
      validateSettingValue("workspace-path", "/home/alice/Library/Application Support/Browxai"),
    ).toEqual({
      ok: false,
      code: "path-app-support",
    });
    expect(
      validateSettingValue("workspace-path", "/var/root/Library/Application Support/Browxai"),
    ).toEqual({
      ok: false,
      code: "path-app-support",
    });
    expect(validateSettingValue("workspace-path", "/root/browxai-work")).toEqual({ ok: true });

    // Real on-disk symlink (both existing ancestor and dangling leaf) pointing into Application Support.
    const tmp = mkdtempSync(join(tmpdir(), "browxai-path-sym-"));
    try {
      const appSupportTarget = join(homedir(), "Library", "Application Support", "Browxai");
      const linkToExistingOrDangling = join(tmp, "sneaky-app-support");
      symlinkSync(appSupportTarget, linkToExistingOrDangling);
      expect(validateSettingValue("workspace-path", linkToExistingOrDangling)).toEqual({
        ok: false,
        code: "path-app-support",
      });
      expect(
        validateSettingValue("workspace-path", join(linkToExistingOrDangling, "nested")),
      ).toEqual({
        ok: false,
        code: "path-app-support",
      });
      const safeDir = join(tmp, "safe-work");
      mkdirSync(safeDir);
      expect(validateSettingValue("workspace-path", safeDir)).toEqual({ ok: true });

      // 17-hop dangling symlink chain must fail closed (never silently skip App Support check).
      const chainBase = join(tmp, "chain");
      mkdirSync(chainBase);
      for (let i = 0; i < 17; i++) {
        const next =
          i === 16 ? join(chainBase, "nonexistent-leaf") : join(chainBase, `hop-${i + 1}`);
        symlinkSync(next, join(chainBase, `hop-${i}`));
      }
      expect(validateSettingValue("workspace-path", join(chainBase, "hop-0"))).toEqual({
        ok: false,
        code: "path-not-normalized",
      });

      // Symlink loop must fail closed.
      const loopA = join(tmp, "loop-a");
      const loopB = join(tmp, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      expect(validateSettingValue("workspace-path", loopA)).toEqual({
        ok: false,
        code: "path-not-normalized",
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("accepts valid Windows drive-absolute paths only on win32 and refuses broad, unnormalized, or AppData browxai paths", () => {
    const win = { platform: "win32" as const };
    expect(
      validateSettingValue("absolute-path", "C:\\Program Files\\browxai\\tool.exe", win),
    ).toEqual({ ok: true });
    expect(validateSettingValue("absolute-path", "C:\\", win)).toEqual({
      ok: false,
      code: "path-too-broad",
    });
    expect(validateSettingValue("absolute-path", "C:\\a\\..\\b", win)).toEqual({
      ok: false,
      code: "path-not-normalized",
    });
    expect(validateSettingValue("workspace-path", "C:\\Users\\alice\\browxai-work", win)).toEqual({
      ok: true,
    });
    expect(validateSettingValue("profile-dir-path", "D:\\profiles\\qa", win)).toEqual({
      ok: true,
    });
    expect(validateSettingValue("workspace-path", "C:\\Users\\alice", win)).toEqual({
      ok: false,
      code: "path-too-broad",
    });
    expect(validateSettingValue("workspace-path", "C:\\", win)).toEqual({
      ok: false,
      code: "path-too-broad",
    });
    expect(normalizeSettingDirPath("C:\\Users\\alice\\sub\\..\\work", "win32")).toBe(
      "C:\\Users\\alice\\work",
    );

    // POSIX platforms must never accept Windows drive-absolute paths.
    for (const posix of ["darwin", "linux"] as const) {
      expect(
        validateSettingValue("absolute-path", "C:\\Program Files\\browxai\\tool.exe", {
          platform: posix,
        }),
        posix,
      ).toEqual({ ok: false, code: "path-not-absolute" });
      expect(
        validateSettingValue("workspace-path", "C:\\Users\\alice\\browxai-work", {
          platform: posix,
        }),
        posix,
      ).toEqual({ ok: false, code: "path-not-absolute" });
      expect(
        validateSettingValue("profile-dir-path", "D:\\profiles\\qa", { platform: posix }),
        posix,
      ).toEqual({ ok: false, code: "path-not-absolute" });
      expect(normalizeSettingDirPath("C:\\Users\\alice\\work", posix), posix).toBeNull();
    }

    // AppData/Local/browxai and AppData/Roaming/browxai (case-insensitive, / or \) must be refused.
    for (const appDataPath of [
      "C:\\Users\\alice\\AppData",
      "C:\\Users\\alice\\AppData\\Local",
      "C:\\Users\\alice\\AppData\\Roaming",
      "C:\\Users\\alice\\AppData\\Local\\Browxai",
      "C:\\Users\\alice\\AppData\\Local\\browxai\\run",
      "C:\\Users\\alice\\AppData\\Roaming\\browxai",
      "C:\\Users\\alice\\APPDATA\\ROAMING\\BROWXAI\\profiles",
      "C:/Users/alice/AppData/Local/browxai",
      "C:/Users/alice/AppData/Roaming/Browxai/data",
    ]) {
      expect(validateSettingValue("workspace-path", appDataPath, win), appDataPath).toEqual({
        ok: false,
        code: "path-app-support",
      });
      expect(validateSettingValue("profile-dir-path", appDataPath, win), appDataPath).toEqual({
        ok: false,
        code: "path-app-support",
      });
    }
    expect(
      validateSettingValue("workspace-path", "~/AppData/Local/Browxai", { platform: "linux" }),
    ).toEqual({ ok: false, code: "path-app-support" });
    expect(
      validateSettingValue("workspace-path", "~/AppData/Roaming/browxai", { platform: "darwin" }),
    ).toEqual({ ok: false, code: "path-app-support" });
    expect(
      validateSettingValue("workspace-path", "C:\\Users\\alice\\AppData\\Local\\OtherWork", win),
    ).toEqual({ ok: true });
  });

  it("handles Object.prototype keys in credentials.origins without crashing or mutating prototypes", () => {
    const loaded = loadSettingsRegistry();
    const credOrigins = loaded.entries.find((e) => e.id === "credentials.origins")!;
    for (const key of ["toString", "constructor", "valueOf", "hasOwnProperty", "prototype"]) {
      expect(
        evaluateSettingChange(credOrigins, {}, { [key]: ["https://evil.example.com"] }),
        key,
      ).toEqual({ widens: true, gate: "owner", ownerItems: [] });
    }
    const protoMap = Object.defineProperty({}, "__proto__", {
      value: ["https://evil.example.com"],
      enumerable: true,
    });
    expect(evaluateSettingChange(credOrigins, {}, protoMap)).toEqual({
      widens: true,
      gate: "owner",
      ownerItems: [],
    });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("rejects trailing-dot localhost in non-loopback-http-url and backslash in origin-list", () => {
    for (const loopback of ["http://localhost.:8100", "https://sub.localhost.:8100"]) {
      expect(validateSettingValue("non-loopback-http-url", loopback), loopback).toEqual({
        ok: false,
        code: "loopback-host",
      });
    }
    expect(validateSettingValue("origin-list", ["https://app.example.com\\"])).toEqual({
      ok: false,
      code: "invalid-origin",
    });
  });

  it("fails closed when a dir path exceeds the 256-segment ancestor walk cap", () => {
    const tmp = mkdtempSync(join(tmpdir(), "browxai-path-depth-"));
    try {
      const appSupportTarget = join(homedir(), "Library", "Application Support", "Browxai");
      const link = join(tmp, "link");
      symlinkSync(appSupportTarget, link);
      const deepUnderLink = join(link, ...Array.from({ length: 270 }, () => "d"));
      expect(validateSettingValue("workspace-path", deepUnderLink)).toEqual({
        ok: false,
        code: "path-not-normalized",
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects inherited prototype properties when checking required registry fields", () => {
    const inherited = Object.assign(Object.create({ version: 1 }), { entries: fresh().entries });
    expect(validateSettingsRegistry(inherited).join("\n")).toMatch(/missing field "version"/);
    const r = fresh();
    r.entries[0]!.widens = Object.create({ order: ["a", "b"] });
    expect(validateSettingsRegistry(r).join("\n")).toMatch(/must be a widens keyword/);
  });
});
