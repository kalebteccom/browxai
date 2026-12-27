// Strings from a file someone else may have written, made safe to print: a
// terminal acts on control characters, so none of them reach it.

/** `text` as one printable line: line breaks and tabs become spaces, every
 *  other C0, DEL or C1 control character is removed. */
export function printableLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\p{Cc}/gu, "");
}

/** `value` as indented JSON with DEL and C1 characters escaped. `JSON.stringify`
 *  escapes the C0 range itself. */
export function printableJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u00${c.charCodeAt(0).toString(16)}`,
  );
}
