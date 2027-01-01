// Characters Windows refuses in a file name. A name that holds one fails to
// write on NTFS, and on a Windows-shared folder, whatever system wrote it.
// eslint-disable-next-line no-control-regex
const WINDOWS_ILLEGAL_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;

// Windows reserved device names (case-insensitive, with or without an
// extension, including spaces before the first dot).
const WINDOWS_RESERVED_NAME = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\s*\.|$)/i;

// Trailing dots and spaces are rejected or silently stripped by Windows.
const WINDOWS_TRAILING_DOT_OR_SPACE = /[. ]+$/;

/** The on-disk form of a name:
 *  - each of `<>:"/\|?*` and control characters `\x00-\x1f` becomes `_`
 *    (a masked name `<NAME>` becomes `_NAME_`).
 *  - trailing dots and spaces are stripped (including any exposed by a cut).
 *  - Windows reserved device names (`CON`, `CONIN$`, `CONOUT$`, `PRN`, `AUX`,
 *    `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without extension) receive a
 *    leading `_`.
 *  Callers keep the original form for every value they return. */
export function toDiskName(name: string): string {
  const safe = name.replace(WINDOWS_ILLEGAL_CHARS, "_").replace(WINDOWS_TRAILING_DOT_OR_SPACE, "");
  return WINDOWS_RESERVED_NAME.test(safe) ? `_${safe}` : safe;
}

/** Sanitize an identifier (e.g. `sessionId`) for safe embedding in a default
 *  artifact filename or directory name across POSIX and Windows. Strips path
 *  separators, `..`, Windows-illegal chars (`:` / `<>|?*"`), trailing dots/spaces,
 *  and neutralizes Windows reserved device names. */
export function safePathId(raw: string, fallback = "default"): string {
  const cleaned = toDiskName(raw.replace(/\.\.+/g, "_").replace(/[^A-Za-z0-9._-]/g, "_"));
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}
