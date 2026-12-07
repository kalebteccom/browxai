import { describe, expect, it, vi } from "vitest";
import { EN } from "./catalog-en.js";
import { ES } from "./catalog-es.js";
import {
  CatalogMissError,
  createTranslator,
  interpolate,
  placeholdersOf,
  type Catalog,
} from "./translate.js";

/** Small catalogs for the policy cases. `es` lacks `only.en`. */
const FIXTURE: Readonly<Record<"en" | "es", Catalog>> = {
  en: {
    "greet.name": "Hello, {name}.",
    "only.en": "English only",
    "items.one": "{count} item",
    "items.other": "{count} items",
  },
  es: {
    "greet.name": "Hola, {name}.",
    "items.one": "{count} elemento",
    "items.other": "{count} elementos",
  },
};

/** A translator over the fixture with a key type the fixture does not satisfy. */
function fixtureT(lang: "en" | "es", strict: boolean, onFallback?: (k: string) => void) {
  const tr = createTranslator(lang, { strict, catalogs: FIXTURE, onFallback });
  return {
    t: (key: string, params?: Record<string, string | number>) =>
      tr.t(key as keyof typeof EN, params),
    tn: (base: string, count: number) => tr.tn(base as "doctor.attention", count),
  };
}

describe("interpolate", () => {
  it("fills named placeholders, repeated ones included", () => {
    expect(interpolate("{a} and {b} and {a}", { a: "x", b: 2 }, () => {})).toBe("x and 2 and x");
  });

  it("inserts values as they are and never scans them again", () => {
    expect(interpolate("Hi {name}", { name: "{other} $1 %s" }, () => {})).toBe("Hi {other} $1 %s");
  });

  it("leaves braces that are not a placeholder alone", () => {
    expect(interpolate("{} { x } {1a} {ok}", { ok: "y" }, () => {})).toBe("{} { x } {1a} y");
  });

  it("reports a missing param and keeps the placeholder", () => {
    const missing: string[] = [];
    expect(interpolate("{a}{b}", { a: "1" }, (n) => missing.push(n))).toBe("1{b}");
    expect(missing).toEqual(["b"]);
  });
});

describe("placeholdersOf", () => {
  it("lists distinct names, sorted", () => {
    expect(placeholdersOf("{b} {a} {b} {}")).toEqual(["a", "b"]);
    expect(placeholdersOf("none")).toEqual([]);
  });
});

describe("createTranslator: shipped catalogs", () => {
  it("speaks each language", () => {
    expect(createTranslator("en").t("ui.status.warn")).toBe("warn");
    expect(createTranslator("es").t("ui.status.warn")).toBe("aviso");
  });

  it("fills a param in both languages", () => {
    const params = { provider: "op" };
    expect(createTranslator("en").t("doctor.fix.install-credentials-provider", params)).toBe(
      EN["doctor.fix.install-credentials-provider"].replace("{provider}", "op"),
    );
    expect(createTranslator("es").t("doctor.fix.install-credentials-provider", params)).toBe(
      ES["doctor.fix.install-credentials-provider"].replace("{provider}", "op"),
    );
  });

  it("picks the plural form by count, 0 taking the other form", () => {
    const en = createTranslator("en");
    expect(en.tn("doctor.attention", 1)).toBe("1 thing needs attention");
    expect(en.tn("doctor.attention", 2)).toBe("2 things need attention");
    expect(en.tn("doctor.attention", 0)).toBe("0 things need attention");
    const es = createTranslator("es");
    expect(es.tn("doctor.attention", 1)).toBe("1 cosa necesita tu atención");
    expect(es.tn("doctor.attention", 3)).toBe("3 cosas necesitan tu atención");
  });

  it("is strict under the test runner", () => {
    expect(() => createTranslator("en").t("doctor.fix.install-credentials-provider")).toThrow(
      CatalogMissError,
    );
  });
});

describe("createTranslator: missing-key policy", () => {
  it("falls back to English for a missing Spanish value and says so", () => {
    const heard = vi.fn();
    expect(fixtureT("es", false, heard).t("only.en")).toBe("English only");
    expect(heard).toHaveBeenCalledWith("only.en", "es");
  });

  it("throws for a missing Spanish value in strict mode", () => {
    expect(() => fixtureT("es", true).t("only.en")).toThrow(/has no es value/);
  });

  it("returns the key for a key in no catalog, and throws when strict", () => {
    expect(fixtureT("en", false).t("no.such")).toBe("no.such");
    expect(() => fixtureT("en", true).t("no.such")).toThrow(/in no catalog/);
  });

  it("keeps a placeholder with no param, and throws when strict", () => {
    expect(fixtureT("en", false).t("greet.name")).toBe("Hello, {name}.");
    expect(() => fixtureT("en", true).t("greet.name")).toThrow(/needs the param \{name\}/);
  });

  it("does not throw outside strict mode, whatever is missing", () => {
    const { t, tn } = fixtureT("es", false);
    expect(t("greet.name", { name: "Ana" })).toBe("Hola, Ana.");
    expect(tn("items", 1)).toBe("1 elemento");
    expect(tn("items", 5)).toBe("5 elementos");
  });
});
