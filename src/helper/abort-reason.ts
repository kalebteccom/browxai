// The reason a person gives when they cancel a prompt, as the agent sees it.

/** How much of a raw cancel reason is read at all. */
const MAX_ABORT_REASON_INPUT = 800;
/** The longest cancel reason carried into an error, after cleaning. */
const MAX_ABORT_REASON = 200;

/** C0, DEL, C1, the line and paragraph separators, and the bidi embedding,
 *  override and isolate controls: none belongs in a one-line reason, and the
 *  bidi ones can reorder how the agent's transcript shows it. */
function isHiddenControl(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** A person's cancel reason, made one short line. */
export function abortReason(data: unknown): string {
  // Cut before splitting, so a huge reason costs nothing.
  const raw = typeof data === "string" ? data.slice(0, MAX_ABORT_REASON_INPUT) : "";
  const printable = Array.from(raw, (ch) => (isHiddenControl(ch.charCodeAt(0)) ? " " : ch)).join(
    "",
  );
  const line = printable.replace(/ +/g, " ").trim().slice(0, MAX_ABORT_REASON);
  return line.length > 0 ? line : "the person cancelled the prompt";
}
