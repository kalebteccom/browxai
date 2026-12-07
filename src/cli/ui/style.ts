// Text helpers for the human renderers: ANSI colour, status marks, word wrap and
// the home directory shown as `~`. Pure string functions.

export type Paint = "green" | "yellow" | "red" | "cyan" | "dim" | "bold";

const SGR: Readonly<Record<Paint, string>> = {
  green: "32",
  yellow: "33",
  red: "31",
  cyan: "36",
  dim: "2",
  bold: "1",
};

/** Wrap `text` in one SGR colour when `on`, else return it unchanged. */
export function paint(text: string, colour: Paint, on: boolean): string {
  return on ? `\u001b[${SGR[colour]}m${text}\u001b[0m` : text;
}

type Status = "ok" | "warn" | "fail";

const GLYPH: Readonly<Record<Status, string>> = { ok: "✓", warn: "⚠", fail: "✗" };
const STATUS_COLOUR: Readonly<Record<Status, Paint>> = { ok: "green", warn: "yellow", fail: "red" };

/** The status mark: a glyph on a UTF-8 terminal, else the word. The word is the
 *  status name unless the caller passes the catalog's word for it. */
export function statusMark(
  status: Status,
  glyphs: boolean,
  colour: boolean,
  word: string = status,
): string {
  return paint(glyphs ? GLYPH[status] : word, STATUS_COLOUR[status], colour);
}

/**
 * Word-wrap `text` to `width` columns. The first line starts at `firstIndent`
 * spaces plus `lead`, the rest at `hangIndent` spaces. A word longer than a line
 * stays whole on its own line; nothing is cut. `lead` is measured by `leadWidth`
 * since it may hold colour codes.
 */
export function wrap(
  text: string,
  width: number,
  indents: { first: string; hang: string },
  lead = "",
  leadWidth = lead.length,
): string[] {
  const words = text.split(/\s+/).filter((w) => w !== "");
  const lines: string[] = [];
  let line = indents.first + lead;
  let used = indents.first.length + leadWidth;
  let fresh = true;
  for (const word of words) {
    const room = fresh ? 0 : 1;
    if (!fresh && used + room + word.length > width) {
      lines.push(line);
      line = indents.hang + word;
      used = indents.hang.length + word.length;
      continue;
    }
    line += (fresh ? "" : " ") + word;
    used += room + word.length;
    fresh = false;
  }
  lines.push(line);
  return lines;
}

/** Show the home directory as `~`. Only a whole path segment is replaced, so a
 *  home of `/home/al` leaves `/home/alice` alone. */
export function tildify(text: string, home: string | undefined): string {
  if (home === undefined) return text;
  const base = home.replace(/[\\/]+$/, "");
  if (base.length < 2) return text;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`${escaped}(?=[\\\\/]|$|[\\s"'\`),:;])`, "g"), "~");
}
