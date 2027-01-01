// The reason a person gives when they cancel a prompt, as the agent sees it.

/** How much of a raw cancel reason is read at all. */
const MAX_ABORT_REASON_INPUT = 800;
/** The longest cancel reason carried into an error, after cleaning. */
const MAX_ABORT_REASON = 200;

/** C0, DEL, C1, soft hyphen, Arabic letter mark, zero-width/bidi format
 *  controls, line/paragraph separators, invisible math/word joiner, BOM, and
 *  Unicode tag characters: none belongs in a one-line reason, and bidi/tag
 *  controls can reorder or smuggle instructions in the agent's transcript. */
export function isHiddenControl(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function sliceSurrogateSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/** A person's cancel reason, made one short line. */
export function abortReason(data: unknown): string {
  // Cut before splitting, so a huge reason costs nothing.
  const raw = typeof data === "string" ? sliceSurrogateSafe(data, MAX_ABORT_REASON_INPUT) : "";
  const printable = Array.from(raw, (ch) =>
    isHiddenControl(ch.codePointAt(0) ?? 0) ? " " : ch,
  ).join("");
  const line = sliceSurrogateSafe(printable.replace(/ +/g, " ").trim(), MAX_ABORT_REASON).trim();
  return line.length > 0 ? line : "the person cancelled the prompt";
}
