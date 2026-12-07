import { describe, expect, it } from "vitest";
import { langFromTag, resolveLang, type LangSources, type ResolvedLang } from "./locale.js";

describe("resolveLang: the order of RFC 0024 section 6.4", () => {
  // flag, record, LC_ALL, LC_MESSAGES, LANG -> lang, source
  const rows: ReadonlyArray<readonly [LangSources, ResolvedLang]> = [
    [{ env: {} }, { lang: "en", source: "default" }],
    [
      { flag: "es", env: {} },
      { lang: "es", source: "flag" },
    ],
    [
      { flag: "en", record: "es", env: { LANG: "es_ES.UTF-8" } },
      { lang: "en", source: "flag" },
    ],
    [
      { flag: "es", record: "en", env: { LC_ALL: "en_US" } },
      { lang: "es", source: "flag" },
    ],
    [
      { record: "es", env: { LC_ALL: "en_US.UTF-8" } },
      { lang: "es", source: "record" },
    ],
    [
      { record: "en", env: { LANG: "es_ES.UTF-8" } },
      { lang: "en", source: "record" },
    ],
    [
      { env: { LC_ALL: "es_MX.UTF-8", LC_MESSAGES: "en_US", LANG: "en_US" } },
      { lang: "es", source: "LC_ALL" },
    ],
    [
      { env: { LC_ALL: "en_GB", LC_MESSAGES: "es_ES", LANG: "es_ES" } },
      { lang: "en", source: "LC_ALL" },
    ],
    [{ env: { LC_MESSAGES: "es_AR", LANG: "en_US" } }, { lang: "es", source: "LC_MESSAGES" }],
    [{ env: { LANG: "es_ES.UTF-8" } }, { lang: "es", source: "LANG" }],
    [{ env: { LANG: "de_DE.UTF-8" } }, { lang: "en", source: "LANG" }],
    // An empty variable is unset in POSIX terms and passes to the next one.
    [{ env: { LC_ALL: "", LC_MESSAGES: " ", LANG: "es" } }, { lang: "es", source: "LANG" }],
    // An empty flag sets nothing.
    [
      { flag: "", record: "es", env: {} },
      { lang: "es", source: "record" },
    ],
    // An unknown flag value still decides, as English, and nothing throws.
    [
      { flag: "fr", record: "es", env: { LANG: "es_ES" } },
      { lang: "en", source: "flag" },
    ],
    [
      { flag: "klingon!!", env: {} },
      { lang: "en", source: "flag" },
    ],
    [{ env: { LANG: "C" } }, { lang: "en", source: "LANG" }],
    [{ env: { LC_ALL: "POSIX", LANG: "es_ES" } }, { lang: "en", source: "LC_ALL" }],
  ];

  it.each(rows)("%j resolves to %j", (sources, expected) => {
    expect(resolveLang(sources)).toEqual(expected);
  });
});

describe("langFromTag", () => {
  it.each(["es", "ES", "es_ES", "es_MX.UTF-8", "es-419", "es@euro", " es_AR "])(
    "%s selects Spanish",
    (tag) => expect(langFromTag(tag)).toBe("es"),
  );

  it.each(["en", "en_US.UTF-8", "C", "POSIX", "C.UTF-8", "pt_BR", "est", "e", "", "../../x"])(
    "%j selects English",
    (tag) => expect(langFromTag(tag)).toBe("en"),
  );
});
