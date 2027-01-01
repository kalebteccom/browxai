// Caps on the page text an ActionResult carries outside `snapshotDelta`, which
// has a token budget of its own. A page picks how many dialogs it opens, how
// many tabs, and how long each name, title and URL is. Without a cap one click
// can put megabytes of page text into the agent's context.
//
// Every cut leaves a mark: a cut string ends in `…`, a cut URL in the ring's
// `…[url cut, sha256:…]`, and a cut list adds a line to `warnings`.

import type { SecretRegistry } from "../util/secrets.js";
import { capMasked, PLAIN_CUT, textCutFor, type TextCut } from "../util/frame-cap.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";
import type { Region, RegionDiff } from "./actionresult-shape.js";
import { type MutationEntry, type NetworkEntry, ringUrl, type WsFrame } from "./network-types.js";
import { cleanPageText, clipText } from "./snapshot-text.js";

/** The most regions `structure.appeared` and `structure.removed` each list. */
export const RESULT_MAX_REGIONS = 20;
/** The most tabs `structure.newTabs` lists. */
export const RESULT_MAX_NEW_TABS = 10;
/** The most characters of a region name or a tab title. */
export const RESULT_MAX_TEXT_CHARS = 200;
/** The most characters of a URL in `newTabs` and `network`. */
export const RESULT_MAX_URL_CHARS = 1024;
/** The most characters of one `responseShape` key. */
const RESULT_MAX_KEY_CHARS = 64;

/** Minimum lookahead slack so built-in API token patterns straddling the head
 *  window are masked before the window is cut. */
const BUILTIN_MASK_SLACK = 256;

/** One line of page text for a result: masked, stripped of control characters
 *  and `[ref=` the way snapshot rows are, then cut to `max`. */
export function resultText(raw: string, cut: TextCut, max = RESULT_MAX_TEXT_CHARS): string {
  const mask = cut.mask ?? ((s: string) => s);
  const combined = (s: string) => redactKnownSecrets(mask(s));
  // Cleaning only ever shortens, so a bounded head is enough to fill `max`.
  // Mask built-in patterns in the head window too, so a token straddling the
  // window boundary (exposed after zero-width stripping) is redacted whole.
  const head = capMasked(raw, max * 4, combined, Math.max(cut.slack, BUILTIN_MASK_SLACK));
  // Masked again after cleaning: a zero-width character can split a value.
  // Built-in token patterns run last so registered `<NAME>` aliases win.
  const clean = redactKnownSecrets(mask(cleanPageText(mask(head.payload))));
  if (clean.length > max) return clipText(clean, max);
  return head.truncated ? `${clean}…` : clean;
}

/** A URL for a result, cut to `RESULT_MAX_URL_CHARS`. */
export function resultUrl(url: string, secrets: SecretRegistry | null = null): string {
  return ringUrl(url, secrets, RESULT_MAX_URL_CHARS).url;
}

/** The first `max` of `items`, with a warning when there were more. */
export function capList<T>(items: T[], max: number, label: string, warnings: string[]): T[] {
  if (items.length <= max) return items;
  warnings.push(`${label} truncated (showing ${max} of ${items.length})`);
  return items.filter((_, i) => i < max);
}

/** `diff` with both region lists and every name in them cut. */
export function capRegions(
  diff: RegionDiff,
  secrets: SecretRegistry | null | undefined,
  warnings: string[],
): RegionDiff {
  const cut = textCutFor(secrets);
  const named = (r: Region): Region =>
    r.name === undefined ? r : { ...r, name: resultText(r.name, cut) };
  const list = (key: "appeared" | "removed"): Region[] =>
    capList(diff[key], RESULT_MAX_REGIONS, `structure.${key}`, warnings).map(named);
  return { ...diff, appeared: list("appeared"), removed: list("removed") };
}

/** A request row for a result. The tap masked its URL. */
export function capRequest(r: NetworkEntry): NetworkEntry {
  if (r.url.length <= RESULT_MAX_URL_CHARS) return r;
  return { ...r, url: resultUrl(r.url), urlChars: r.urlChars ?? r.url.length };
}

/** A mutation row for a result. The tap masked its strings. */
export function capMutation(m: MutationEntry): MutationEntry {
  return {
    ...m,
    urlPattern: resultUrl(m.urlPattern),
    ...(m.responseShape
      ? {
          responseShape: m.responseShape.map((k) => resultText(k, PLAIN_CUT, RESULT_MAX_KEY_CHARS)),
        }
      : {}),
  };
}

/** A WebSocket or SSE frame for a result. The ring cut its payload and masks
 *  what it hands out. */
export function capFrame(f: WsFrame): WsFrame {
  return { ...f, url: resultUrl(f.url) };
}
