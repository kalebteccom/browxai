// App identity per OS (RFC 0016 section 2.1): the string the allowlist matches.
//
//   macOS     a bundle identifier, compared without regard to case
//   Windows   `aumid:<AppUserModelID>` or `path:<full image path>`
//             (paths canonicalized; both compared without regard to case)
//   Linux     `exe:<absolute path>` (canonicalized, exact case) or
//             `desktop:<desktop file id>` (exact)
//
// A pid alone is never an identity, and neither is a window title: the app's
// content sets the title. Nothing here accepts a wildcard or a prefix. An entry
// that does not parse in this OS's form is an error, never a skipped entry.
//
// Path forms canonicalize `.` and duplicate separators (`\\` / `//`) and reject
// parent segments (`..`), trailing separators/dots, Windows trailing-dot or
// trailing-space segments, forward slashes inside Windows paths, colons past
// the drive prefix (NTFS alternate data streams such as `::$DATA` or `:stream`),
// drive-relative paths (`C:foo`), and Windows 8.3 short-name segments (such as
// `PROGRA~1`) fail closed so an alias can never dodge a permaban or obtain a
// fresh cooldown bucket.

import type { DesktopPlatform } from "../../desktop-types.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";

export type DesktopIdentityForm = "bundle" | "aumid" | "path" | "exe" | "desktop";

export interface DesktopIdentity {
  platform: DesktopPlatform;
  form: DesktopIdentityForm;
  /** The value after the form prefix, or the whole bundle id on macOS. */
  value: string;
}

/** Reverse-DNS: at least two dot-separated labels of letters, digits and dashes. */
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
/** MSIX/AppxManifest ASCII AUMID: `<PackageName>_<PublisherId>!<AppId>`.
 *  PackageName is `[A-Za-z0-9.-]+`, PublisherId is 13 ASCII alphanumerics
 *  (accepting both lowercase and uppercase so case folding is uniform), and
 *  Application/@Id (`ST_ApplicationId`) is `[A-Za-z0-9.]+`. Matches C#
 *  `OperatorChannelProtocol.WindowsAumidPattern`. */
const AUMID = /^[A-Za-z0-9.-]+_[A-Za-z0-9]{13}![A-Za-z0-9.]+$/;
/** A drive-letter absolute path (`^[A-Za-z]:\\`). UNC paths, drive-relative
 *  paths (`C:foo`), forward slashes, and any `:` past index 1 (NTFS ADS
 *  `::$DATA` / `:stream`) are refused. */
const WINDOWS_PATH = /^[A-Za-z]:\\[^*?"<>|/:]+$/;
/** Windows 8.3 short-name segment (e.g. `PROGRA~1`, `MYAPP~1.EXE`). */
const WINDOWS_SHORT_NAME = /~\d+(?:\.[^.]+)?$/;
/** A desktop file id, `org.gnome.Calculator.desktop`. */
const DESKTOP_FILE_ID = /^[A-Za-z0-9._-]+\.desktop$/;

/** Fold ASCII uppercase letters (`A`..`Z`) to lowercase (`a`..`z`) only,
 *  leaving every other code unit unchanged so non-ASCII Unicode case quirks
 *  (such as Kelvin sign U+212A, Turkish dotted/dotless I, or long s U+017F)
 *  can never fold into ASCII. Matches C# `OperatorChannelProtocol.ToAsciiLower`. */
export function toAsciiLower(value: string): string {
  let out = "";
  let changed = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) {
      if (!changed) {
        out = value.slice(0, i);
        changed = true;
      }
      out += String.fromCharCode(code + 0x20);
    } else if (changed) {
      out += value[i];
    }
  }
  return changed ? out : value;
}

/** True when `value` contains any ASCII control character (0x00-0x1f or 0x7f). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const FORMS: Readonly<Record<DesktopPlatform, readonly DesktopIdentityForm[]>> = {
  macos: ["bundle"],
  windows: ["aumid", "path"],
  linux: ["exe", "desktop"],
};

const FORM_HELP: Readonly<Record<DesktopPlatform, string>> = {
  macos: "a bundle id such as `com.example.mail`",
  windows: "`aumid:<AppUserModelID>` or `path:<C:\\full\\path\\app.exe>`",
  linux: "`exe:</absolute/path>` or `desktop:<id>.desktop`",
};

function invalid(platform: DesktopPlatform, raw: string, why: string): DesktopError {
  return new DesktopError(
    DESKTOP_EXTRA_CODES.listInvalid,
    `"${raw}" is not an app identity on ${platform}: ${why}. Write it as ${FORM_HELP[platform]}, ` +
      "exactly. No wildcard and no prefix match.",
  );
}

/** Canonicalize a Windows `path:` value, collapsing `.` and duplicate `\\`.
 *  Returns null (fail closed) on UNC paths, forward slashes, `..`, trailing
 *  separator or `.`, trailing dot/space on any segment, or 8.3 short names. */
function canonicalizeWindowsPath(value: string): string | null {
  if (hasControlChar(value) || !WINDOWS_PATH.test(value)) return null;
  if (value.endsWith("\\")) return null;
  const drive = value.slice(0, 2);
  const rawSegments = value.slice(3).split("\\");
  const last = rawSegments[rawSegments.length - 1];
  if (last === "" || last === "." || last === "..") return null;
  const out: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    if (seg.endsWith(".") || seg.endsWith(" ")) return null;
    if (WINDOWS_SHORT_NAME.test(seg)) return null;
    out.push(seg);
  }
  if (out.length === 0) return null;
  return `${drive}\\${out.join("\\")}`;
}

/** Canonicalize a Linux `exe:` path, collapsing `.` and duplicate `/`.
 *  Returns null (fail closed) on relative paths, wildcards, control chars,
 *  `..`, or trailing `/` or `.` segments. */
function canonicalizeLinuxExe(value: string): string | null {
  if (!value.startsWith("/") || value.includes("*") || hasControlChar(value)) return null;
  if (value.endsWith("/")) return null;
  const rawSegments = value.slice(1).split("/");
  const last = rawSegments[rawSegments.length - 1];
  if (last === "" || last === "." || last === "..") return null;
  const out: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    out.push(seg);
  }
  if (out.length === 0) return null;
  return `/${out.join("/")}`;
}

/** Canonical comparison string for `id`, used by `sameIdentity`,
 *  `desktopIdentityKey` and `identityBasename` so path aliases or case
 *  differences on Windows can never dodge bans or split cooldown buckets.
 *  `bundle`, `aumid` and Windows `path` fold case; Linux `exe` and `desktop`
 *  stay exact. */
function canonicalIdentityValue(id: DesktopIdentity): string {
  if (id.form === "bundle" || id.form === "aumid") return toAsciiLower(id.value);
  if (id.form === "path") return (canonicalizeWindowsPath(id.value) ?? id.value).toLowerCase();
  if (id.form === "exe") return canonicalizeLinuxExe(id.value) ?? id.value;
  return id.value;
}

/** Parse one identity in `platform`'s form, or throw `desktop-app-list-invalid`. */
export function parseIdentity(platform: DesktopPlatform, raw: string): DesktopIdentity {
  const text = raw.trim();
  if (text === "") throw invalid(platform, raw, "it is empty");
  if (platform === "macos") {
    if (!BUNDLE_ID.test(text)) throw invalid(platform, raw, "it is not a bundle id");
    return { platform, form: "bundle", value: text };
  }
  const colon = text.indexOf(":");
  const form = (colon > 0 ? text.slice(0, colon) : "") as DesktopIdentityForm;
  const value = colon > 0 ? text.slice(colon + 1) : "";
  if (!FORMS[platform].includes(form)) throw invalid(platform, raw, "it has no form prefix");
  if (form === "path") {
    const canonical = canonicalizeWindowsPath(value);
    if (canonical === null) throw invalid(platform, raw, "the path value does not parse");
    return { platform, form, value: canonical };
  }
  if (form === "exe") {
    const canonical = canonicalizeLinuxExe(value);
    if (canonical === null) throw invalid(platform, raw, "the exe value does not parse");
    return { platform, form, value: canonical };
  }
  const ok =
    (form === "aumid" && !hasControlChar(value) && AUMID.test(value)) ||
    (form === "desktop" && DESKTOP_FILE_ID.test(value));
  if (!ok) throw invalid(platform, raw, `the ${form} value does not parse`);
  return { platform, form, value };
}

/** The identity as the allowlist and the helper write it. */
export function formatIdentity(id: DesktopIdentity): string {
  return id.form === "bundle" ? id.value : `${id.form}:${id.value}`;
}

/** Whether two identities name the same app. Bundle ids, Windows AUMIDs and
 *  canonical Windows paths compare without regard to case; canonical Linux exe
 *  paths and desktop file ids compare exact. */
export function sameIdentity(a: DesktopIdentity, b: DesktopIdentity): boolean {
  if (a.platform !== b.platform || a.form !== b.form) return false;
  return canonicalIdentityValue(a) === canonicalIdentityValue(b);
}

/** Canonical map key matching `sameIdentity`: bundle ids, Windows AUMIDs and
 *  canonical Windows paths are lowercased, while canonical Linux exe paths and
 *  desktop file ids stay exact. Two identities have the same key iff
 *  `sameIdentity(a, b)` is true. */
export function desktopIdentityKey(id: DesktopIdentity): string {
  return `${id.platform}:${id.form}:${canonicalIdentityValue(id)}`;
}

/** The last path segment of a `path:` or `exe:` identity, lowercased: what the
 *  high-reach list matches on, since the same terminal can be installed in more
 *  than one place. */
export function identityBasename(id: DesktopIdentity): string {
  const canonical = canonicalIdentityValue(id);
  const parts = canonical.split(id.form === "path" ? "\\" : "/");
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/** The key a built-in list (high-reach, the block list) looks an identity up
 *  by, lowercased: a macOS bundle id, a Windows `path:` image file name or an
 *  `aumid:` package family name (before `!`), a Linux `exe:` file name or a
 *  `desktop:` file id without `.desktop`. File names match wherever the binary
 *  lives, because the same program is installed in more than one place. */
export function identityMatchKey(id: DesktopIdentity): string {
  if (id.form === "bundle") return toAsciiLower(id.value);
  if (id.form === "aumid") return toAsciiLower(id.value.split("!")[0] ?? "");
  if (id.form === "desktop") return toAsciiLower(id.value.replace(/\.desktop$/, ""));
  return identityBasename(id);
}
