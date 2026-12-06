// Event formatting for the three renderers. Pure: an event and a style in, the
// exact lines out. The output wrapper decides whether they are written.
//
//   tty    [2/6] Command on your PATH
//                ✓ browxai runs in this terminal
//   plain  [2/6] Command on your PATH
//                ok browxai runs in this terminal
//   json   {"event":"step","index":2,"total":6,"title":"Command on your PATH"}

import type { UiEvent } from "./events.js";
import { paint, statusMark, tildify, wrap } from "./style.js";
import type { OutputMode } from "./terminal.js";
import { EN_UI_WORDS, type UiWords } from "./words.js";

/** Everything a formatter needs, decided once per process. */
export interface Style {
  readonly mode: OutputMode;
  readonly colour: boolean;
  readonly glyphs: boolean;
  readonly width: number;
  readonly verbose: boolean;
  readonly home?: string;
  /** The status words and the `next:` label. English when absent. */
  readonly words?: UiWords;
}

/** Lines under a step start under its title: the width of `[2/6] `. */
const BODY = " ".repeat(6);
/** A status line's text and its `next:` line start after the mark. */
const HANG = " ".repeat(8);

function homeless(event: UiEvent, home: string | undefined): UiEvent {
  switch (event.kind) {
    case "step":
      return { ...event, title: tildify(event.title, home) };
    case "ok":
    case "warn":
    case "fail":
      return {
        ...event,
        text: tildify(event.text, home),
        ...(event.next !== undefined ? { next: tildify(event.next, home) } : {}),
      };
    default:
      return { ...event, text: tildify(event.text, home) };
  }
}

function formatJson(event: UiEvent): string[] {
  const { kind, ...fields } = event;
  return [JSON.stringify({ event: kind, ...fields })];
}

function formatPlain(event: UiEvent, words: UiWords): string[] {
  switch (event.kind) {
    case "step":
      return [`[${event.index}/${event.total}] ${event.title}`];
    case "ok":
    case "warn":
    case "fail": {
      const next = event.next !== undefined ? `; ${words.next} ${event.next}` : "";
      return [`${BODY}${words[event.kind]} ${event.text}${next}`];
    }
    case "note":
      return [`${BODY}${event.text}`];
    case "detail":
      return [`${HANG}${event.text}`];
  }
}

function formatTty(event: UiEvent, style: Style, words: UiWords): string[] {
  const { colour, width } = style;
  switch (event.kind) {
    case "step": {
      const counter = paint(`[${event.index}/${event.total}]`, "dim", colour);
      const title = wrap(event.title, width, { first: "", hang: BODY });
      return [`${counter} ${paint(title[0]!, "bold", colour)}`, ...title.slice(1)];
    }
    case "ok":
    case "warn":
    case "fail": {
      const word = words[event.kind];
      const mark = statusMark(event.kind, style.glyphs, colour, word);
      const markWidth = (style.glyphs ? 1 : word.length) + 1;
      const lines = wrap(event.text, width, { first: BODY, hang: HANG }, `${mark} `, markWidth);
      if (event.next === undefined) return lines;
      const next = wrap(event.next, width, { first: HANG, hang: HANG + "  " }, `${words.next} `);
      return [...lines, ...next.map((l) => paint(l, "dim", colour))];
    }
    case "note":
      return wrap(event.text, width, { first: BODY, hang: BODY });
    case "detail":
      return wrap(event.text, width, { first: HANG, hang: HANG }).map((l) =>
        paint(l, "dim", colour),
      );
  }
}

/** The lines one event prints. A `detail` event prints nothing without
 *  `--verbose`. The home directory reads `~` in every mode. */
export function formatEvent(event: UiEvent, style: Style): string[] {
  if (event.kind === "detail" && !style.verbose) return [];
  const shown = homeless(event, style.home);
  if (style.mode === "json") return formatJson(shown);
  const words = style.words ?? EN_UI_WORDS;
  if (style.mode === "plain") return formatPlain(shown, words);
  return formatTty(shown, style, words);
}
