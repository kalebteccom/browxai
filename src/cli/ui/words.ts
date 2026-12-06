// The output layer's own words, from the CLI catalog: the status words the
// renderers print where a glyph does not fit, and the label before a `next`
// line. Commands bring their own text; these are the only strings the layer adds.

import type { Lang } from "../../i18n/locale.js";
import { createTranslator } from "../../i18n/translate.js";

export interface UiWords {
  readonly ok: string;
  readonly warn: string;
  readonly fail: string;
  /** The label before the one thing to do, `next:` in English. */
  readonly next: string;
}

/** The words for `lang`. */
export function uiWords(lang: Lang): UiWords {
  const { t } = createTranslator(lang);
  return {
    ok: t("ui.status.ok"),
    warn: t("ui.status.warn"),
    fail: t("ui.status.fail"),
    next: t("ui.next"),
  };
}

/** The English words, the default when a style names none. */
export const EN_UI_WORDS: UiWords = uiWords("en");
