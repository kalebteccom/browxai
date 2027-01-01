// Lint for the shared string catalogs (RFC 0024 sections 6.4 and 7, rule E10;
// RFC 0025 section 5.3).
//
// - en and es hold the same keys, and each es string has its en string's
//   placeholders;
// - every key is read by code, named by the doctor findings registry, or listed
//   in src/i18n/catalog-pending.json with the RFC slice that will read it, and a
//   pending key that code now reads must leave that list;
// - no string holds a path, an environment variable, a tracker id or an em/en
//   dash, and every string passes the copy rules scripts/check-copy-rules.mjs
//   applies to the docs, plus their Spanish counterparts;
// - RFC 0025 desktop prompt, Settings, notice, and agent refusal strings pass
//   section 5.3: zero bundle IDs, zero jargon on person-facing surfaces, zero
//   expiry/renew wording, required {appName} on per-app slots, lowercase Touch
//   ID reasons, per-class length ceilings, and <= 600 chars for the worst-case
//   assembled desktop prompt body.
//
// Fix a failure in the catalog, never here, unless a rule itself is wrong.

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { BANNED_WORDS, CONTRAST_CLOSER } from "../../scripts/check-copy-rules.mjs";
import { DESKTOP_EN, type DesktopMessageKey } from "../../src/i18n/catalog-desktop-en.js";
import { DESKTOP_ES } from "../../src/i18n/catalog-desktop-es.js";
import { EN, type MessageKey } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";
import { interpolate, placeholdersOf, type Catalog } from "../../src/i18n/translate.js";
import { BANNER_MAX_WIDTH } from "../../src/cli/ui/banner.js";
import { parseFindingsRegistry } from "../../src/doctor/findings-registry.js";
import { readCachedFile, walkCachedTsSources } from "./_source-cache.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const rel = (p: string): string => relative(ROOT, p).split("\\").join("/");
const CATALOGS: Record<"en" | "es", Catalog> = { en: EN, es: ES };
const KEYS = Object.keys(EN) as MessageKey[];
const DESKTOP_KEYS = Object.keys(DESKTOP_EN) as DesktopMessageKey[];
const DESKTOP_KEY_SET = new Set<string>(DESKTOP_KEYS);

const PENDING = JSON.parse(
  readFileSync(join(ROOT, "src/i18n/catalog-pending.json"), "utf8"),
) as Record<string, string>;

const REGISTRY = parseFindingsRegistry(
  readFileSync(join(ROOT, "src/doctor/findings.json"), "utf8"),
);

/** Catalog keys the findings registry names: titles, bodies, CLI instructions. */
function registryKeys(): Set<string> {
  const keys = new Set<string>();
  for (const f of REGISTRY.findings) {
    keys.add(f.text.title);
    keys.add(f.text.body);
    if (f.fix.cli !== null && "instruction" in f.fix.cli) keys.add(f.fix.cli.instruction);
  }
  return keys;
}

/** Every quoted dotted literal in production source outside the catalogs. A
 *  literal `base` counts for `base.one` and `base.other`, the forms `tn` reads. */
function codeReferences(): Set<string> {
  const literal = /["'`]([a-z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)+)["'`]/g;
  const refs = new Set<string>();
  for (const file of walkCachedTsSources(join(ROOT, "src"))) {
    const path = rel(file);
    if (path.endsWith(".test.ts") || /^src\/i18n\/catalog-[a-z-]+\.ts$/.test(path)) continue;
    for (const m of readCachedFile(file).matchAll(literal)) {
      refs.add(m[1]!);
      refs.add(`${m[1]}.one`);
      refs.add(`${m[1]}.other`);
    }
  }
  const installerPath = join(ROOT, "scripts/install.sh");
  for (const m of readCachedFile(installerPath).matchAll(literal)) {
    refs.add(m[1]!);
  }
  const launcherDir = join(ROOT, "macos/launcher");
  for (const entry of readdirSync(launcherDir)) {
    if (!entry.endsWith(".swift") || entry.endsWith("-check.swift")) continue;
    for (const m of readCachedFile(join(launcherDir, entry)).matchAll(literal)) {
      refs.add(m[1]!);
    }
  }
  const walkCs = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === "bin" || entry.name === "obj" || entry.name === "Strings") continue;
        walkCs(join(dir, entry.name));
      } else if (entry.name.endsWith(".cs") && !entry.name.endsWith(".generated.cs")) {
        for (const m of readCachedFile(join(dir, entry.name)).matchAll(literal)) {
          refs.add(m[1]!);
        }
      }
    }
  };
  for (const winDir of [
    join(ROOT, "windows/Browxai.Core"),
    join(ROOT, "windows/Browxai.Platform.Windows"),
    join(ROOT, "windows/Browxai.App"),
  ]) {
    walkCs(winDir);
  }
  return refs;
}

/** Spanish filler words and contrast closers, the counterparts of the docs rules. */
const BANNED_WORDS_ES = /\b(?:robust[oa]s?|exhaustiv[oa]s?|crucial(?:es)?|sin fisuras)\b/i; // slop-ok: the lint's own word list
const CONTRAST_CLOSER_ES = /\b(?:en lugar de|en vez de|no solo|no solamente|no simplemente)\b/i;

/** Text any catalog string must never hold, each with the rule it breaks. */
const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ["absolute path", /(?:^|[\s"'(=])\/(?!\/)[\w.-]+\//],
  ["Windows path", /\b[A-Za-z]:\\|%[A-Z_]+%|\\\\[A-Za-z0-9._-]+\\/],
  ["home path", /~[/\\]/],
  ["app bundle path", /\.app\/Contents/],
  ["build output path", /\bdist\//],
  ["environment variable", /\bBROWX_|\$[A-Z_]{2,}/],
  ["em/en dash", /[\u2013\u2014\u2015]/],
  [
    "tracker id",
    /\b(?:W-[A-Z]\d+|Round-?\d+|ask\s*#\d+|(?!SHA-)[A-Z]{2,}-\d+|R\d+-#\d+|T-\d+|R-\d+)\b|#\d+\b|\b(?:PS|[SGQE])\d+(?:\.\d+)?\b/,
  ],
  ["RFC reference", /\bRFC\s*\d+\b/i],
  ["banned word", BANNED_WORDS],
  ["contrast closer", CONTRAST_CLOSER],
  ["banned word (es)", BANNED_WORDS_ES],
  ["contrast closer (es)", CONTRAST_CLOSER_ES],
];

/** Extra forbidden shapes for all RFC 0025 keys (prompt.*, settings.*, agent.*). */
const RFC0025_FORBIDDEN_SHAPES: ReadonlyArray<readonly [string, RegExp]> = [
  ["reverse-DNS bundle id", /\b[a-z0-9-]+(?:\.[a-z0-9-]+){2,}\b/i],
  [
    "expiry/renew wording",
    /\b(?:expir(?:e|es|ed|ing|y|ation)|renew(?:al|s|ed|ing)?|caduc(?:a|an|ó|ado|ada|ar|idad)|venc(?:e|en|ió|ido|ida|er|imiento)|renov(?:ar|ación))\b/i,
  ],
];

/** RFC 0025 section 5.3 jargon deny-list for person-facing prompt.* and settings.*
 *  slots (en + es). agent.* slots are exempt per section 5.3. */
const RFC0025_FORBIDDEN_JARGON: ReadonlyArray<readonly [string, RegExp]> = [
  ["jargon: web accessibility tree", /\bweb accessibility tree\b/i],
  ["jargon: accessibility tree", /\baccessibility tree\b/i],
  ["jargon: byob", /\bbyob(?:_action)?\b/i],
  ["jargon: high-reach", /\bhigh[- ]reach\b/i],
  ["jargon: origin", /\borigin(?: rules)?\b/i],
  ["jargon: operator", /\boperator(?: channel)?\b/i],
  ["jargon: session", /\bsessions?\b/i],
  ["jargon: daemon", /\bdaemons?\b/i],
  ["jargon: allowlist", /\ballowlists?\b/i],
  ["jargon: bundle id", /\bbundle id\b/i],
  ["jargon: identifier", /\bidentifiers?\b/i],
  ["jargon: capability", /\bcapabilit(?:y|ies)\b/i],
  ["jargon: native-desktop", /\bnative-desktop\b/i],
  ["jargon: hook", /\b(?:confirm )?hooks?\b/i],
  ["jargon: MCP", /\bMCP\b/],
  ["jargon: socket", /\bsockets?\b/i],
  ["jargon: token", /\btokens?\b/i],
  ["jargon: TCC", /\bTCC\b/],
  ["jargon: helper", /\bhelpers?\b/i],
  ["jargon: permaban", /\bpermabans?\b/i],
  [
    "jargon (es): árbol de accesibilidad",
    /(?<![\p{L}\p{N}_])árbol de accesibilidad(?![\p{L}\p{N}_])/iu,
  ],
  ["jargon (es): canal del operador", /(?<![\p{L}\p{N}_])canal del operador(?![\p{L}\p{N}_])/iu],
  ["jargon (es): operador", /(?<![\p{L}\p{N}_])operador(?:es)?(?![\p{L}\p{N}_])/iu],
  ["jargon (es): sesión", /(?<![\p{L}\p{N}_])sesi(?:ón|ones)(?![\p{L}\p{N}_])/iu],
  ["jargon (es): lista de permitidos", /(?<![\p{L}\p{N}_])lista de permitidos(?![\p{L}\p{N}_])/iu],
  ["jargon (es): identificador", /(?<![\p{L}\p{N}_])identificador(?:es)?(?![\p{L}\p{N}_])/iu],
  ["jargon (es): demonio", /(?<![\p{L}\p{N}_])demonios?(?![\p{L}\p{N}_])/iu],
  ["jargon (es): capacidad", /(?<![\p{L}\p{N}_])capacidad(?:es)?(?![\p{L}\p{N}_])/iu],
  ["jargon (es): gancho", /(?<![\p{L}\p{N}_])ganchos?(?![\p{L}\p{N}_])/iu],
];

/** Person-facing desktop/settings keys that describe one specific app and must
 *  hold `{appName}` (RFC 0025 section 5.3). */
const PER_APP_SLOTS: ReadonlySet<DesktopMessageKey> = new Set([
  "prompt.desktop.ask.open.title",
  "prompt.desktop.ask.launch.title",
  "prompt.desktop.ask.open.body",
  "prompt.desktop.ask.launch.body",
  "prompt.desktop.risk.browser",
  "prompt.desktop.risk.terminal",
  "prompt.desktop.risk.scriptEditor",
  "prompt.desktop.risk.passwordManager",
  "prompt.desktop.risk.systemTool",
  "prompt.desktop.risk.installer",
  "prompt.desktop.risk.remoteAccess",
  "prompt.desktop.risk.security",
  "prompt.desktop.risk.fileManager",
  "prompt.desktop.risk.unsigned",
  "prompt.desktop.risk.unknown",
  "prompt.desktop.risk.axTree",
  "prompt.desktop.risk.backgroundInput",
  "prompt.desktop.always.label",
  "prompt.desktop.always.help",
  "prompt.desktop.always.helpHighReach",
  "prompt.desktop.authReason.once.open",
  "prompt.desktop.authReason.once.launch",
  "prompt.desktop.authReason.always",
  "prompt.desktop.persistFailed",
  "prompt.desktop.persistSaved",
  "prompt.desktop.alwaysUsed",
  "settings.desktopApps.allow.add.title",
  "settings.desktopApps.allow.add.body",
  "settings.desktopApps.allow.add.bodyHighReach",
  "settings.desktopApps.allow.add.conflictNote",
  "settings.desktopApps.allow.remove.title",
  "settings.desktopApps.allow.remove.body",
  "settings.desktopApps.allow.remove.envStillActive",
  "settings.desktopApps.default.title",
  "settings.desktopApps.default.body",
  "settings.desktopApps.ban.add.title",
  "settings.desktopApps.ban.add.body",
  "settings.desktopApps.ban.add.overridesAllow",
  "settings.desktopApps.ban.remove.title",
  "settings.desktopApps.ban.remove.body",
  "settings.desktopApps.authReason.allowAdd",
  "settings.desktopApps.authReason.banRemove",
  "settings.desktopApps.authReason.confirmMigrated",
  "settings.axTree.row.onHint",
  "settings.axTree.sheet.title",
  "settings.axTree.sheet.offTitle",
  "settings.axTree.sheet.reach",
  "settings.axTree.sheet.caveat",
  "settings.axTree.sheet.passwordNote",
  "settings.axTree.authReason",
]);

const FORBIDDEN_IDENTITY_PLACEHOLDERS = new Set(["identity", "bundleId", "appId", "id"]);

type SlotClass =
  | "title"
  | "titleWithApp"
  | "checkbox"
  | "bodyLine"
  | "button"
  | "shortTag"
  | "touchId"
  | "notice"
  | "agent";

const SLOT_LIMITS: Readonly<Record<SlotClass, number>> = {
  title: 60,
  titleWithApp: 80,
  checkbox: 80,
  bodyLine: 140,
  button: 20,
  shortTag: 24,
  touchId: 80,
  notice: 120,
  agent: 400,
};

const BUTTON_KEYS = new Set<string>([
  "prompt.button.deny",
  "prompt.button.allow",
  "prompt.desktop.alwaysUsed.action",
  "settings.desktopApps.sealBroken.button",
  "settings.axTree.sheet.learnMore",
  "settings.axTree.button.turnOn",
  "settings.axTree.button.turnOff",
]);

const SHORT_TAG_KEYS = new Set<string>([
  "prompt.appNameFallback",
  "prompt.generic.emptyValue",
  "prompt.human.emptyChoice",
  "settings.desktopApps.default.tag",
  "settings.axTree.row.label",
]);

const NOTICE_KEYS = new Set<string>([
  "prompt.human.inputTooLong",
  "prompt.auth.cancelled",
  "prompt.auth.failed",
  "prompt.auth.unavailable",
  "prompt.desktop.persistFailed",
  "prompt.desktop.persistSaved",
  "prompt.desktop.alwaysUsed",
]);

function classifyDesktopSlot(key: DesktopMessageKey): SlotClass {
  if (key.startsWith("agent.")) return "agent";
  if (/\.authReason(?:\.|$)/.test(key)) return "touchId";
  if (key === "prompt.desktop.always.label") return "checkbox";
  if (
    BUTTON_KEYS.has(key) ||
    key.startsWith("prompt.human.button.") ||
    key.startsWith("settings.capability.button.") ||
    /\.(?:cancel|confirm)$/.test(key)
  ) {
    return "button";
  }
  if (
    SHORT_TAG_KEYS.has(key) ||
    key.startsWith("prompt.desktop.category.") ||
    key.startsWith("prompt.auth.noun.") ||
    /\.(?:envTag|conflictTag)$/.test(key)
  ) {
    return "shortTag";
  }
  if (/\.(?:title|offTitle)$/.test(key)) {
    return placeholdersOf(DESKTOP_EN[key]).includes("appName") ? "titleWithApp" : "title";
  }
  if (
    NOTICE_KEYS.has(key) ||
    key.startsWith("prompt.abandon.") ||
    key.startsWith("prompt.human.abandon.")
  ) {
    return "notice";
  }
  return "bodyLine";
}

function worstCaseParams(
  lang: "en" | "es",
  appNameLength = 60,
): Readonly<Record<string, string | number>> {
  const catalog = CATALOGS[lang];
  const longestCategory = DESKTOP_KEYS.filter((k) =>
    k.startsWith("prompt.desktop.category."),
  ).reduce((max, k) => (catalog[k]!.length > max.length ? catalog[k]! : max), "");
  const longestNoun = DESKTOP_KEYS.filter((k) => k.startsWith("prompt.auth.noun.")).reduce(
    (max, k) => (catalog[k]!.length > max.length ? catalog[k]! : max),
    "",
  );
  return {
    appName: "A".repeat(appNameLength),
    apps: "A".repeat(40),
    developerName: "D".repeat(40),
    agentName: "G".repeat(64),
    settingsPlace: catalog["settings.desktopApps.settingsPlace"]!,
    riskClass: longestCategory,
    category: longestCategory,
    noun: longestNoun,
    summary: "S".repeat(60),
    message: "M".repeat(60),
    tool: "desktop_app_launch_extra",
    check: "navigate_off_list_ok",
    featureName: "Desktop apps",
    featureNames: "Desktop apps and web reading",
    count: 999,
    max: 10000,
    minutes: 10,
    date: "Dec 31, 2026",
    identity: "I".repeat(60),
    verb: "launch",
    code: "desktop-app-prompt-cooldown",
  };
}

function renderWorstCase(key: DesktopMessageKey, lang: "en" | "es", appNameLength = 60): string {
  const template = CATALOGS[lang][key]!;
  return interpolate(template, worstCaseParams(lang, appNameLength), (name) => {
    throw new Error(`No worst-case fixture param for {${name}} in ${lang}:${key}`);
  });
}

describe("CLI catalogs: parity", () => {
  it("es has every en key and no other", () => {
    expect(Object.keys(ES).sort()).toEqual([...KEYS].sort());
  });

  it("each es string has exactly its en string's placeholders", () => {
    const mismatched = KEYS.filter(
      (k) => placeholdersOf(ES[k]).join() !== placeholdersOf(EN[k]).join(),
    );
    expect(mismatched).toEqual([]);
  });

  it("keys follow dotted conventions and values are trimmed, non-empty text", () => {
    for (const key of KEYS) {
      if (DESKTOP_KEY_SET.has(key)) {
        expect(key).toMatch(/^[a-z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)+$/);
      } else {
        expect(key).toMatch(/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/);
      }
    }
    for (const [lang, catalog] of Object.entries(CATALOGS))
      for (const [key, value] of Object.entries(catalog))
        expect(value, `${lang} ${key}`).toMatch(/^\S(?:[\s\S]*\S)?$/);
  });

  it("plural keys come in .one and .other pairs that both use {count}", () => {
    for (const key of KEYS.filter((k) => /\.(one|other)$/.test(k))) {
      const base = key.replace(/\.(one|other)$/, "");
      expect(KEYS, key).toContain(`${base}.one`);
      expect(KEYS, key).toContain(`${base}.other`);
      expect(placeholdersOf(EN[key]), key).toContain("count");
    }
  });

  it("the banner tagline fits the banner in every language", () => {
    for (const catalog of Object.values(CATALOGS))
      expect(catalog["ui.banner.tagline"]!.length).toBeLessThanOrEqual(BANNER_MAX_WIDTH);
  });
});

describe("CLI catalogs: every key has a reader", () => {
  const registry = registryKeys();
  const code = codeReferences();

  it("holds every key the findings registry names", () => {
    expect([...registry].filter((k) => !(k in EN))).toEqual([]);
  });

  it("has no key that code, the registry and the pending list all leave unread", () => {
    const unread = KEYS.filter((k) => !registry.has(k) && !code.has(k) && !(k in PENDING));
    expect(unread).toEqual([]);
  });

  it("lists only real, still-unread keys as pending, each with its slice", () => {
    for (const [key, slice] of Object.entries(PENDING)) {
      expect(KEYS, `pending key ${key}`).toContain(key);
      expect(slice, key).toMatch(/^RFC (?:0024 S\d+|0025 P\d+)$/);
      const read = registry.has(key) || code.has(key);
      expect(read, `${key} is read now; drop it from the pending list`).toBe(false);
    }
  });

  it("the code scan sees the keys the output layer reads", () => {
    expect(code.has("ui.banner.tagline")).toBe(true);
    expect(code.has("ui.status.warn")).toBe(true);
  });
});

describe("CLI catalogs: copy rules", () => {
  it.each(["en", "es"] as const)(
    "%s strings hold no path, id, em/en dash or banned phrase",
    (lang) => {
      const hits: string[] = [];
      for (const [key, value] of Object.entries(CATALOGS[lang]))
        for (const [rule, pattern] of FORBIDDEN)
          if (pattern.test(value)) hits.push(`${key}: ${rule}`);
      expect(hits).toEqual([]);
    },
  );

  it("the rules catch what they name", () => {
    const caught = (text: string): string[] =>
      FORBIDDEN.filter(([, p]) => p.test(text)).map(([rule]) => rule);
    expect(caught("Open /Users/me/x")).toContain("absolute path");
    expect(caught("in ~/.local/bin")).toContain("home path");
    expect(caught("open \\\\server\\share\\file")).toContain("Windows path");
    expect(caught("set BROWX_WORKSPACE")).toContain("environment variable");
    expect(caught("a \u2014 b")).toContain("em/en dash");
    expect(caught("a \u2013 b")).toContain("em/en dash");
    expect(caught("see BRO-12")).toContain("tracker id");
    expect(caught("see RFC 0025")).toContain("RFC reference");
    expect(caught("fast rather than slow")).toContain("contrast closer");
    expect(caught("rápido en lugar de lento")).toContain("contrast closer (es)");
    expect(caught("The download doesn't match its SHA-256.")).toEqual([]);
    expect(caught("Install Google Chrome from google.com/chrome.")).toEqual([]);
  });
});

describe("RFC 0025 desktop/prompt/settings catalogs (Section 5.3)", () => {
  it("contains all 229 desktop/prompt/settings/agent keys with 1:1 en/es parity", () => {
    expect(DESKTOP_KEYS.length).toBe(229);
    expect(Object.keys(DESKTOP_ES).sort()).toEqual([...DESKTOP_KEYS].sort());
  });

  it.each(["en", "es"] as const)(
    "%s RFC 0025 strings hold zero bundle IDs and zero expiry/renew wording",
    (lang) => {
      const hits: string[] = [];
      for (const key of DESKTOP_KEYS) {
        const value = CATALOGS[lang][key]!;
        for (const [rule, pattern] of RFC0025_FORBIDDEN_SHAPES) {
          if (pattern.test(value)) hits.push(`${key}: ${rule}`);
        }
      }
      expect(hits).toEqual([]);
    },
  );

  it.each(["en", "es"] as const)(
    "%s person-facing prompt.* and settings.* strings hold zero technical jargon",
    (lang) => {
      const hits: string[] = [];
      for (const key of DESKTOP_KEYS) {
        if (key.startsWith("agent.")) continue; // agent.* exempt per RFC 0025 section 5.3
        const value = CATALOGS[lang][key]!;
        for (const [rule, pattern] of RFC0025_FORBIDDEN_JARGON) {
          if (pattern.test(value)) hits.push(`${key}: ${rule}`);
        }
      }
      expect(hits).toEqual([]);
    },
  );

  it("every per-app slot holds {appName} and no person-facing slot holds an identity placeholder", () => {
    for (const key of PER_APP_SLOTS) {
      expect(placeholdersOf(EN[key]), `en ${key}`).toContain("appName");
      expect(placeholdersOf(ES[key]), `es ${key}`).toContain("appName");
    }
    for (const key of DESKTOP_KEYS) {
      if (key.startsWith("agent.")) continue;
      for (const placeholder of placeholdersOf(EN[key])) {
        expect(
          FORBIDDEN_IDENTITY_PLACEHOLDERS.has(placeholder),
          `${key} uses forbidden identity placeholder {${placeholder}}`,
        ).toBe(false);
      }
    }
  });

  it.each(["en", "es"] as const)(
    "%s Touch ID reason slots start with a lowercase letter and omit a trailing period",
    (lang) => {
      const touchIdKeys = DESKTOP_KEYS.filter((k) => classifyDesktopSlot(k) === "touchId");
      expect(touchIdKeys.length).toBeGreaterThan(0);
      for (const key of touchIdKeys) {
        const value = CATALOGS[lang][key]!;
        expect(value, `${lang} ${key}`).toMatch(/^[a-záéíóúñ]/);
        expect(value.endsWith("."), `${lang} ${key}`).toBe(false);
      }
    },
  );

  it.each(["en", "es"] as const)(
    "%s every RFC 0025 slot stays within its worst-case rendered length limit",
    (lang) => {
      const violations: string[] = [];
      for (const key of DESKTOP_KEYS) {
        const slotClass = classifyDesktopSlot(key);
        // EN keeps the strict RFC 0025 20-char button ceiling; ES allows 24 chars
        // for verb-consistent "Desactivar y reiniciar" (22 chars).
        const limit = lang === "es" && slotClass === "button" ? 24 : SLOT_LIMITS[slotClass];
        const rendered60 = renderWorstCase(key, lang, 60);
        if (rendered60.length > limit) {
          violations.push(`${key} (${slotClass}): ${rendered60.length} > ${limit}`);
        }
        if (slotClass === "titleWithApp" || slotClass === "checkbox") {
          const rendered40 = renderWorstCase(key, lang, 40);
          if (rendered40.length > 60) {
            violations.push(`${key} (${slotClass} @40): ${rendered40.length} > 60`);
          }
        }
      }
      expect(violations).toEqual([]);
    },
  );

  it.each(["en", "es"] as const)(
    "%s worst-case assembled desktop prompt body stays <= 600 chars for every risk class",
    (lang) => {
      const riskKeys = DESKTOP_KEYS.filter(
        (k) =>
          k.startsWith("prompt.desktop.risk.") &&
          k !== "prompt.desktop.risk.axTree" &&
          k !== "prompt.desktop.risk.backgroundInput",
      );
      expect(riskKeys.length).toBe(11);

      for (const riskKey of riskKeys) {
        for (const extraRisk of [
          "prompt.desktop.risk.axTree",
          "prompt.desktop.risk.backgroundInput",
        ] as const) {
          const bodyLines = [
            renderWorstCase("prompt.desktop.ask.open.body", lang, 60),
            renderWorstCase("prompt.desktop.signer.identifiedDeveloper", lang, 60),
            renderWorstCase("prompt.desktop.actionLine.open", lang, 60),
            renderWorstCase(riskKey, lang, 60),
            renderWorstCase(extraRisk, lang, 60),
            renderWorstCase("prompt.agentNameLine", lang, 60),
            renderWorstCase("prompt.authLine", lang, 60),
          ];
          const body = bodyLines.join("\n");
          expect(
            body.length,
            `${lang} worst-case desktop prompt body (${riskKey} + ${extraRisk}) = ${body.length}`,
          ).toBeLessThanOrEqual(600);
        }
      }
    },
  );

  it.each(["en", "es"] as const)(
    "%s no person-facing desktop string calls the no-prompt list an allow list",
    (lang) => {
      // The list holds apps that open without asking. Every other app is still allowed.
      const allowWording =
        /\b(?:always[- ]allow(?:ed)?|permanent allow|permitir siempre|siempre permitid[oa]s?)\b/i;
      const hits = DESKTOP_KEYS.filter(
        (k) => !k.startsWith("agent.") && allowWording.test(CATALOGS[lang][k]!),
      );
      expect(hits).toEqual([]);
      expect(CATALOGS[lang]["settings.desktopApps.allow.title"]).toBe(
        lang === "en" ? "Apps that open without asking" : "Apps que se abren sin preguntar",
      );
    },
  );

  it("Section 5.3 lint rules catch bundle IDs, jargon, and expiry wording", () => {
    const caughtShape = (text: string): string[] =>
      RFC0025_FORBIDDEN_SHAPES.filter(([, p]) => p.test(text)).map(([r]) => r);
    const caughtJargon = (text: string): string[] =>
      RFC0025_FORBIDDEN_JARGON.filter(([, p]) => p.test(text)).map(([r]) => r);

    expect(caughtShape("Open com.apple.Terminal")).toContain("reverse-DNS bundle id");
    expect(caughtShape("Allow expires in 30 days")).toContain("expiry/renew wording");
    expect(caughtShape("El permiso caduca en 30 días")).toContain("expiry/renew wording");
    expect(caughtJargon("Starts a daemon session over MCP")).toEqual(
      expect.arrayContaining(["jargon: daemon", "jargon: session", "jargon: MCP"]),
    );
    expect(caughtJargon("El demonio abre una sesión en el árbol de accesibilidad")).toEqual(
      expect.arrayContaining([
        "jargon (es): demonio",
        "jargon (es): sesión",
        "jargon (es): árbol de accesibilidad",
      ]),
    );
  });

  it("preserves ES terminology, cross-platform neutrality, and TPM reset microcopy", () => {
    const ayudanteHits = KEYS.filter((k) => /\bayudante\b/i.test(ES[k]));
    expect(ayudanteHits).toEqual([]);
    expect(ES["settings.capability.button.turnOffRestart"]).toBe("Desactivar y reiniciar");
    expect(ES["settings.axTree.button.turnOff"]).toBe("Desactivar");

    for (const key of [
      "prompt.scope.native_desktop_app.title",
      "prompt.scope.authReason.native_desktop_app",
      "settings.axTree.disabled.notRunning",
      "settings.axTree.disabled.unsupported",
    ] as const) {
      expect(EN[key], `en ${key}`).not.toMatch(/\bMac\b/i);
      expect(ES[key], `es ${key}`).not.toMatch(/\bMac\b/i);
    }

    expect(EN["windows.settings.tpm-reset.body"]).toMatch(/\bpermanently deletes\b/i);
    expect(ES["windows.settings.tpm-reset.body"]).toMatch(/\beliminan permanentemente\b/i);
    expect(EN["windows.settings.tpm-reset.bans-note"]).not.toMatch(/until you save them again/i);
    expect(ES["windows.settings.tpm-reset.bans-note"]).not.toMatch(
      /hasta que las vuelvas a guardar/i,
    );
    expect(EN["windows.settings.tpm-reset.confirm"]).toBe("Delete keys and reset");
    expect(ES["windows.settings.tpm-reset.confirm"]).toBe("Eliminar claves y restablecer");
  });
});
