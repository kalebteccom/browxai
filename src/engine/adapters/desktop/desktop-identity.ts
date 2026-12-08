// App identity per OS (RFC 0016 section 2.1): the string the allowlist matches.
//
//   macOS     a bundle identifier, compared without regard to case
//   Windows   `aumid:<AppUserModelID>` (exact) or `path:<full image path>`
//             (compared without regard to case)
//   Linux     `exe:<absolute path>` or `desktop:<desktop file id>` (exact)
//
// A pid alone is never an identity, and neither is a window title: the app's
// content sets the title. Nothing here accepts a wildcard or a prefix. An entry
// that does not parse in this OS's form is an error, never a skipped entry.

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
/** No space, no wildcard. `Package_PublisherId!App`. */
const AUMID = /^[^\s*?]+![^\s*?]+$/;
/** A drive-letter absolute path. A UNC path names another machine and is refused. */
const WINDOWS_PATH = /^[A-Za-z]:\\[^*?"<>|]+$/;
/** A desktop file id, `org.gnome.Calculator.desktop`. */
const DESKTOP_FILE_ID = /^[A-Za-z0-9._-]+\.desktop$/;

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

function linuxPathOk(value: string): boolean {
  return value.startsWith("/") && !value.includes("*") && !value.split("/").includes("..");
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
  const ok =
    (form === "aumid" && AUMID.test(value)) ||
    (form === "path" && WINDOWS_PATH.test(value)) ||
    (form === "exe" && linuxPathOk(value)) ||
    (form === "desktop" && DESKTOP_FILE_ID.test(value));
  if (!ok) throw invalid(platform, raw, `the ${form} value does not parse`);
  return { platform, form, value };
}

/** The identity as the allowlist and the helper write it. */
export function formatIdentity(id: DesktopIdentity): string {
  return id.form === "bundle" ? id.value : `${id.form}:${id.value}`;
}

/** Whether two identities name the same app. Bundle ids and Windows paths
 *  compare without regard to case, as the OS does; everything else is exact. */
export function sameIdentity(a: DesktopIdentity, b: DesktopIdentity): boolean {
  if (a.platform !== b.platform || a.form !== b.form) return false;
  if (a.form === "bundle" || a.form === "path") {
    return a.value.toLowerCase() === b.value.toLowerCase();
  }
  return a.value === b.value;
}

/** Canonical map key matching `sameIdentity`: bundle ids and Windows paths are
 *  lowercased, everything else stays exact. Two identities have the same key
 *  iff `sameIdentity(a, b)` is true. */
export function desktopIdentityKey(id: DesktopIdentity): string {
  const normalized = id.form === "bundle" || id.form === "path" ? id.value.toLowerCase() : id.value;
  return `${id.platform}:${id.form}:${normalized}`;
}

/** The last path segment of a `path:` or `exe:` identity, lowercased: what the
 *  high-reach list matches on, since the same terminal can be installed in more
 *  than one place. */
export function identityBasename(id: DesktopIdentity): string {
  const parts = id.value.split(id.form === "path" ? "\\" : "/");
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/** The key a built-in list (high-reach, the block list) looks an identity up
 *  by, lowercased: a macOS bundle id, a Windows `path:` image file name or an
 *  `aumid:` package family name (before `!`), a Linux `exe:` file name or a
 *  `desktop:` file id without `.desktop`. File names match wherever the binary
 *  lives, because the same program is installed in more than one place. */
export function identityMatchKey(id: DesktopIdentity): string {
  if (id.form === "bundle") return id.value.toLowerCase();
  if (id.form === "aumid") return (id.value.split("!")[0] ?? "").toLowerCase();
  if (id.form === "desktop") return id.value.replace(/\.desktop$/, "").toLowerCase();
  return identityBasename(id);
}
