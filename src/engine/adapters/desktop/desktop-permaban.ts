// The built-in block list (RFC 0025 section 2): apps no desktop session may
// open, launch or quit, whatever BROWX_DESKTOP_APPS says. Compiled in, not
// removable, checked before the allowlist and before any prompt.
//
// Two kinds of entry:
//   Browxai's own     its app, helper, bundled runtime and any later process
//                     (refused as `desktop-app-self`)
//   everything else   the surfaces that change what an agent may do: the OS's
//                     store of grants (System Settings), its owner
//                     authentication and consent dialogs, its code-trust
//                     decisions and its sign-in screen (`desktop-app-permabanned`)
//
// Matching uses `identityMatchKey`, compared without case. A `family` entry
// (macOS only) also matches every id that starts with the entry plus ".", so a
// helper that ships later is covered on the day it ships. A family can only
// refuse more. `com.kalebtec.browxaix` is not in the `com.kalebtec.browxai`
// family; `com.kalebtec.browxai.x` is.
//
// test/fixtures/desktop-permabans/seed.json pins this table for the app's
// Swift copy, with the near misses that must not match.

import type { DesktopAppVerb, DesktopPlatform } from "../../desktop-types.js";
import { APPS_ENV } from "./desktop-config.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { formatIdentity, identityMatchKey, type DesktopIdentity } from "./desktop-identity.js";

export interface PermabanEntry {
  /** The match key, in `identityMatchKey`'s form. Compared without case. */
  key: string;
  /** Also matches every id that starts with the key plus ".". macOS only. */
  family: boolean;
  /** Browxai's own process: refused as `desktop-app-self`. */
  self: boolean;
  /** The name a person knows the app by, when it has one. Without it a
   *  refusal says "that app". */
  name?: string;
}

/** The Windows and Linux desktop helper's executable name, as `helperBinaryName`
 *  in helper-layout.ts gives it (a test holds the two together). */
const HELPER_EXE = "browxai-desktop-helper";

const SYSTEM_SETTINGS = "System Settings";

const MACOS: readonly PermabanEntry[] = [
  { key: "com.kalebtec.browxai", family: true, self: true, name: "Browxai" },
  { key: "com.apple.systempreferences", family: false, self: false, name: SYSTEM_SETTINGS },
  { key: "com.apple.settings", family: true, self: false, name: SYSTEM_SETTINGS },
  { key: "com.apple.preference", family: true, self: false, name: SYSTEM_SETTINGS },
  { key: "com.apple.SecurityAgent", family: false, self: false },
  { key: "com.apple.LocalAuthentication.UIAgent", family: false, self: false },
  { key: "com.apple.UserNotificationCenter", family: false, self: false },
  { key: "com.apple.CoreServicesUIAgent", family: false, self: false },
  { key: "com.apple.loginwindow", family: false, self: false },
];

/** `path:` image file names. */
const WINDOWS: readonly PermabanEntry[] = [
  { key: `${HELPER_EXE}.exe`, family: false, self: true, name: "Browxai" },
  { key: "consent.exe", family: false, self: false },
  { key: "CredentialUIBroker.exe", family: false, self: false },
  { key: "LogonUI.exe", family: false, self: false },
];

/** `exe:` file names and `desktop:` file id stems. */
const LINUX: readonly PermabanEntry[] = [
  { key: HELPER_EXE, family: false, self: true, name: "Browxai" },
  { key: "polkit-gnome-authentication-agent-1", family: false, self: false },
  { key: "polkit-kde-authentication-agent-1", family: false, self: false },
  { key: "lxpolkit", family: false, self: false },
  { key: "xdg-desktop-portal-gnome", family: false, self: false },
  { key: "xdg-desktop-portal-kde", family: false, self: false },
];

const TABLES: Readonly<Record<DesktopPlatform, readonly PermabanEntry[]>> = {
  macos: MACOS,
  windows: WINDOWS,
  linux: LINUX,
};

/** Every entry for one OS, for the golden and the docs. */
export function builtInPermabanEntries(platform: DesktopPlatform): readonly PermabanEntry[] {
  return TABLES[platform];
}

/** The block list entry `id` falls under, or undefined. */
export function builtInBan(id: DesktopIdentity): PermabanEntry | undefined {
  const key = identityMatchKey(id);
  return TABLES[id.platform].find((entry) => {
    const root = entry.key.toLowerCase();
    return key === root || (entry.family && key.startsWith(`${root}.`));
  });
}

const VERB_PHRASE: Readonly<Record<DesktopAppVerb, string>> = {
  open: "open a session on",
  launch: "launch",
  quit: "quit",
};

/** The refusal for a blocked app. Its text may reach a person, so it names the
 *  app by its display name and never by identity; the identity rides in
 *  `detail`. `listed` says the operator listed it on BROWX_DESKTOP_APPS. */
export function permabanRefusal(
  entry: PermabanEntry,
  id: DesktopIdentity,
  verb: DesktopAppVerb,
  listed: boolean,
): DesktopError {
  const name = entry.name ?? "that app";
  const why = entry.self
    ? `An agent can't ${VERB_PHRASE[verb]} ${name}. That app is Browxai itself, and an agent ` +
      "never reaches Browxai's own windows."
    : `An agent can't ${VERB_PHRASE[verb]} ${name}. It is on Browxai's built-in block list, ` +
      "which keeps the computer's settings, sign-in and security prompts out of an agent's " +
      "reach. Nobody can take an app off this list.";
  const note = listed ? ` Listing it on ${APPS_ENV} doesn't change this.` : "";
  return new DesktopError(
    entry.self ? DESKTOP_EXTRA_CODES.selfApp : DESKTOP_EXTRA_CODES.permabanned,
    why + note,
    { identity: formatIdentity(id), list: "built-in", listed },
  );
}

/** The refusal for an app on the person's block list (BROWX_DESKTOP_PERMABAN
 *  or the settings file's `desktopPermaban`, RFC 0025 row R3). Names no
 *  identity in prose; the identity rides in `detail` with `list: "person"`.
 *  Overrides Permanent Allow and refuses without any prompt. */
export function personPermabanRefusal(
  id: DesktopIdentity,
  verb: DesktopAppVerb,
  listed: boolean,
): DesktopError {
  const why =
    `An agent can't ${VERB_PHRASE[verb]} that app. It is on the blocked desktop apps list, ` +
    "which overrides every allow and refuses without asking.";
  const note = listed ? ` Listing it on ${APPS_ENV} doesn't change this.` : "";
  return new DesktopError(DESKTOP_EXTRA_CODES.permabanned, why + note, {
    identity: formatIdentity(id),
    list: "person",
    listed,
  });
}
