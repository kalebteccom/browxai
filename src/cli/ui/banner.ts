// The product banner. The tty renderer prints it at the top of an interactive
// command; the plain and json renderers never do. The art is held to six lines
// and 50 columns, and a terminal narrower than that gets one line instead.

import { EN } from "../../i18n/catalog-en.js";
import { paint } from "./style.js";

/** The word mark. Five lines, 46 columns at the widest. */
export const BANNER_ART: readonly string[] = [
  String.raw` _                                          _`,
  String.raw`| |__   _ __   ___  __      ____  __  __ _ (_)`,
  String.raw`| '_ \ | '__| / _ \ \ \ /\ / /\ \/ / / _${"`"} || |`,
  String.raw`| |_) || |   | (_) | \ V  V /  >  < | (_| || |`,
  String.raw`|_.__/ |_|    \___/   \_/\_/  /_/\_\ \__,_||_|`,
];

/** The banner never takes more than this many columns. */
export const BANNER_MAX_WIDTH = 50;

/** One line under the art and the version, in English. The output layer passes
 *  the catalog's line for the language in use. */
export const TAGLINE: string = EN["ui.banner.tagline"];

/**
 * The banner lines for a terminal `columns` wide: the art, then
 * `browxai <version>` and the tagline. Narrower than the banner, it is the
 * version line alone.
 */
export function renderBanner(
  version: string,
  columns: number,
  colour: boolean,
  tagline: string = TAGLINE,
): string[] {
  const versionLine = `browxai ${version}`;
  if (columns < BANNER_MAX_WIDTH) return [paint(versionLine, "bold", colour)];
  return [
    ...BANNER_ART.map((line) => paint(line, "cyan", colour)),
    paint(versionLine, "bold", colour),
    paint(tagline, "dim", colour),
  ];
}
