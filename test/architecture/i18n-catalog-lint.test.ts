// Lint for the CLI string catalogs (RFC 0024 sections 6.4 and 7, rule E10).
//
// - en and es hold the same keys, and each es string has its en string's
//   placeholders;
// - every key is read by code, named by the doctor findings registry, or listed
//   in src/i18n/catalog-pending.json with the RFC slice that will read it, and a
//   pending key that code now reads must leave that list;
// - no string holds a path, an environment variable, a tracker id or an em dash,
//   and every string passes the copy rules scripts/check-copy-rules.mjs applies
//   to the docs, plus their Spanish counterparts.
//
// Fix a failure in the catalog, never here, unless a rule itself is wrong.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { BANNED_WORDS, CONTRAST_CLOSER } from "../../scripts/check-copy-rules.mjs";
import { EN, type MessageKey } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";
import { placeholdersOf, type Catalog } from "../../src/i18n/translate.js";
import { BANNER_MAX_WIDTH } from "../../src/cli/ui/banner.js";
import { parseFindingsRegistry } from "../../src/doctor/findings-registry.js";
import { readCachedFile, walkCachedTsSources } from "./_source-cache.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const rel = (p: string): string => relative(ROOT, p).split("\\").join("/");
const CATALOGS: Record<string, Catalog> = { en: EN, es: ES };
const KEYS = Object.keys(EN) as MessageKey[];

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
  const literal = /["'`]([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+)["'`]/g;
  const refs = new Set<string>();
  for (const file of walkCachedTsSources(join(ROOT, "src"))) {
    const path = rel(file);
    if (path.endsWith(".test.ts") || /^src\/i18n\/catalog-[a-z]+\.ts$/.test(path)) continue;
    for (const m of readCachedFile(file).matchAll(literal)) {
      refs.add(m[1]!);
      refs.add(`${m[1]}.one`);
      refs.add(`${m[1]}.other`);
    }
  }
  return refs;
}

/** Spanish filler words and contrast closers, the counterparts of the docs rules. */
const BANNED_WORDS_ES = /\b(?:robust[oa]s?|exhaustiv[oa]s?|crucial(?:es)?|sin fisuras)\b/i; // slop-ok: the lint's own word list
const CONTRAST_CLOSER_ES = /\b(?:en lugar de|en vez de|no solo|no solamente|no simplemente)\b/i;

/** Text a catalog string must never hold, each with the rule it breaks. */
const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ["absolute path", /(?:^|[\s"'(=])\/(?!\/)[\w.-]+\//],
  ["Windows path", /\b[A-Za-z]:\\|%[A-Z_]+%/],
  ["home path", /~[/\\]/],
  ["app bundle path", /\.app\/Contents/],
  ["build output path", /\bdist\//],
  ["environment variable", /\bBROWX_|\$[A-Z_]{2,}/],
  ["em dash", /[\u2014\u2015]/],
  [
    "tracker id",
    /\b(?:W-[A-Z]\d+|Round-?\d+|ask\s*#\d+|(?!SHA-)[A-Z]{2,}-\d+|R\d+-#\d+|T-\d+|R-\d+)\b|#\d+\b|\b(?:PS|[SGQE])\d+(?:\.\d+)?\b/,
  ],
  ["banned word", BANNED_WORDS],
  ["contrast closer", CONTRAST_CLOSER],
  ["banned word (es)", BANNED_WORDS_ES],
  ["contrast closer (es)", CONTRAST_CLOSER_ES],
];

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

  it("keys are dotted kebab case and values are trimmed, non-empty text", () => {
    for (const key of KEYS) expect(key).toMatch(/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/);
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
      expect(slice, key).toMatch(/^RFC 0024 S\d+$/);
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
  it.each(Object.keys(CATALOGS))(
    "%s strings hold no path, id, em dash or banned phrase",
    (lang) => {
      const hits: string[] = [];
      for (const [key, value] of Object.entries(CATALOGS[lang]!))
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
    expect(caught("set BROWX_WORKSPACE")).toContain("environment variable");
    expect(caught("a \u2014 b")).toContain("em dash");
    expect(caught("see BRO-12")).toContain("tracker id");
    expect(caught("fast rather than slow")).toContain("contrast closer");
    expect(caught("rápido en lugar de lento")).toContain("contrast closer (es)");
    expect(caught("The download doesn't match its SHA-256.")).toEqual([]);
    expect(caught("Install Google Chrome from google.com/chrome.")).toEqual([]);
  });
});
