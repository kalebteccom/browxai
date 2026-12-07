// Message lookup over the CLI catalogs (RFC 0024 section 6.4).
//
// `t(key, params)` returns the string for one key in the chosen language with its
// named placeholders filled: `{client}` takes `params.client`. Values go in as
// they are and the result is never scanned again, so a value holding `{x}` stays
// literal. There is no printf and no format string from person input.
//
// Missing-key policy. A Spanish value that is missing falls back to English, and
// `onFallback` hears about it so `--verbose` can log it. A key in neither
// catalog returns the key itself, and a placeholder with no param stays as
// written. In strict mode, the default under the test runner, each of those
// throws, so a test fails on the spot. The catalog types make the first two
// unreachable for code that passes a literal key; the runtime policy covers
// catalogs passed in and keys built at run time.
//
// Plurals are kept minimal and explicit: a counted message has two keys,
// `<base>.one` and `<base>.other`, and `tn(base, count)` picks `.one` for a count
// of exactly 1 and `.other` for every other count, 0 included. English and
// Spanish share that rule. `{count}` is filled from the count.

import { EN, type MessageKey } from "./catalog-en.js";
import { ES } from "./catalog-es.js";
import { DEFAULT_LANG, type Lang } from "./locale.js";

/** A catalog: stable keys to strings with named placeholders. */
export type Catalog = Readonly<Record<string, string>>;

/** Named placeholder values. */
export type Params = Readonly<Record<string, string | number>>;

/** A key whose `.one` and `.other` forms both exist, named without the suffix. */
export type PluralBase = {
  [K in MessageKey]: K extends `${infer B}.one`
    ? `${B}.other` extends MessageKey
      ? B
      : never
    : never;
}[MessageKey];

export interface Translator {
  readonly lang: Lang;
  /** The message for `key` with `params` filled in. */
  readonly t: (key: MessageKey, params?: Params) => string;
  /** The `.one` or `.other` form of `base` for `count`, with `{count}` filled. */
  readonly tn: (base: PluralBase, count: number, params?: Params) => string;
}

export interface TranslatorOptions {
  /** Throw on a missing value, key or param. Defaults to true under the test
   *  runner and false everywhere else. */
  readonly strict?: boolean;
  /** Called when a value falls back to English. */
  readonly onFallback?: (key: string, lang: Lang) => void;
  /** The catalogs to read. Defaults to the shipped ones; tests pass their own. */
  readonly catalogs?: Readonly<Record<Lang, Catalog>>;
}

/** The catalogs the CLI ships. */
export const CATALOGS: Readonly<Record<Lang, Catalog>> = { en: EN, es: ES };

/** A named placeholder: `{name}`, a letter then letters and digits. */
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

/** The distinct placeholder names in `text`, sorted. */
export function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]!))].sort();
}

/** Thrown in strict mode for a missing value, key or param. */
export class CatalogMissError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogMissError";
  }
}

/** True under vitest, which sets `VITEST`. */
const underTestRunner = (): boolean => process.env.VITEST !== undefined;

/** Fill `{name}` placeholders in one pass. */
export function interpolate(
  text: string,
  params: Params | undefined,
  onMissing: (name: string) => void,
): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params?.[name];
    if (value === undefined) {
      onMissing(name);
      return whole;
    }
    return String(value);
  });
}

/** A translator for `lang`. */
export function createTranslator(lang: Lang, options: TranslatorOptions = {}): Translator {
  const strict = options.strict ?? underTestRunner();
  const catalogs = options.catalogs ?? CATALOGS;
  const miss = (message: string): void => {
    if (strict) throw new CatalogMissError(message);
  };

  const lookup = (key: string): string => {
    const own = catalogs[lang][key];
    if (own !== undefined) return own;
    const fallback = catalogs[DEFAULT_LANG][key];
    if (fallback === undefined) {
      miss(`catalog key "${key}" is in no catalog`);
      return key;
    }
    miss(`catalog key "${key}" has no ${lang} value`);
    options.onFallback?.(key, lang);
    return fallback;
  };

  const t = (key: string, params?: Params): string =>
    interpolate(lookup(key), params, (name) => miss(`"${key}" needs the param {${name}}`));

  return {
    lang,
    t,
    tn: (base, count, params) =>
      t(`${base}.${count === 1 ? "one" : "other"}`, { ...params, count }),
  };
}
