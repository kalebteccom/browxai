// Which language the CLI speaks (RFC 0024 section 6.4). The first source that
// is set decides, in this order:
//
//   1. the `--lang` flag;
//   2. the setup record's `language` field, when the record was read and valid;
//   3. `LC_ALL`, `LC_MESSAGES`, `LANG`, in POSIX order;
//   4. English.
//
// Any `es` or `es_*` value selects Spanish and anything else selects English, so
// an unknown or malformed value never throws and never prints a warning. Pure:
// the caller passes the flag, the record's field and the environment.

/** The languages the CLI catalogs carry. */
export const LANGS = ["en", "es"] as const;
export type Lang = (typeof LANGS)[number];

/** The language every missing value falls back to. */
export const DEFAULT_LANG: Lang = "en";

/** The environment the resolution reads. Pass `process.env` or a fixture. */
export type LocaleEnv = Readonly<Record<string, string | undefined>>;

/** Locale variables in the order POSIX gives them precedence. */
export const LOCALE_ENV_VARS = ["LC_ALL", "LC_MESSAGES", "LANG"] as const;

export interface LangSources {
  /** The `--lang` value as given, or undefined when the flag is absent. */
  readonly flag?: string;
  /** The setup record's `language` value. Undefined when the record is absent,
   *  was ignored, or holds no language. */
  readonly record?: Lang;
  readonly env: LocaleEnv;
}

/** Where the chosen language came from, for `--verbose` and the tests. */
export type LangSource = "flag" | "record" | (typeof LOCALE_ENV_VARS)[number] | "default";

export interface ResolvedLang {
  readonly lang: Lang;
  readonly source: LangSource;
}

/**
 * The language a locale tag selects: `es`, `es_MX.UTF-8`, `es-419` and `ES`
 * select Spanish; everything else, `C` and `POSIX` included, selects English.
 */
export function langFromTag(tag: string): Lang {
  const base = tag
    .trim()
    .toLowerCase()
    .split(/[_.@-]/, 1)[0];
  return base === "es" ? "es" : "en";
}

/** True when `value` holds something a person set, so it decides. An empty
 *  locale variable is unset in POSIX terms and passes to the next one. */
const isSet = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== "";

/** The language for these sources and which one decided it. */
export function resolveLang(sources: LangSources): ResolvedLang {
  if (isSet(sources.flag)) return { lang: langFromTag(sources.flag), source: "flag" };
  if (sources.record !== undefined) return { lang: sources.record, source: "record" };
  for (const name of LOCALE_ENV_VARS) {
    const value = sources.env[name];
    if (isSet(value)) return { lang: langFromTag(value), source: name };
  }
  return { lang: DEFAULT_LANG, source: "default" };
}
