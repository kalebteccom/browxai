// Strings from a file someone else may have written, made safe to print: a
// terminal acts on control characters, so none of them reach it.

/** `text` as one printable line: line breaks and tabs become spaces, every
 *  other C0, DEL, C1, format/bidi, or line/paragraph separator control
 *  character is removed. */
export function printableLine(text: string): string {
  return text.replace(/[\r\n\t\u2028\u2029]+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");
}

/** `value` as indented JSON with DEL, C1, line/paragraph separator, and
 *  format/bidi characters escaped. `JSON.stringify` escapes the C0 range
 *  itself. Returns `""` when `JSON.stringify` returns `undefined`. */
export function printableJson(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) return "";
  return json.replace(/[\u007f-\u009f\u2028\u2029\p{Cf}]/gu, (c) => {
    let out = "";
    for (let i = 0; i < c.length; i++) {
      out += `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`;
    }
    return out;
  });
}
