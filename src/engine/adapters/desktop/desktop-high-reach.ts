// The built-in high-reach app list (RFC 0016 G4). A desktop session on one of
// these reaches far past the app itself: a terminal is shell access, a browser
// has its own engines and its own `byob_action` hold, a password manager holds
// every credential, a settings app changes the OS.
//
// The operator cannot shorten this list. They can list one of these apps exactly
// on BROWX_DESKTOP_APPS, and then every session open on it still asks a person
// through `native_desktop_app` (G3). An app here that is not listed is refused.
//
// Matching, per form:
//   macOS bundle id     exact, without regard to case
//   Windows `path:`     the image file name, without regard to case
//   Windows `aumid:`    the package family name (before `!`), without regard to case
//   Linux `exe:`        the executable's file name
//   Linux `desktop:`    the desktop file id without `.desktop`
//
// File names match wherever the binary lives, because the same terminal is
// installed in more than one place. The lists are starting points: an app that
// is missing here is still held by the allowlist, and S2 and later slices add
// entries as they meet them.

import type { DesktopPlatform } from "../../desktop-types.js";
import { identityMatchKey, type DesktopIdentity } from "./desktop-identity.js";

export type HighReachCategory =
  | "terminal"
  | "script-editor"
  | "browser"
  | "password-manager"
  | "system-settings"
  | "installer"
  | "remote-access"
  | "security"
  | "file-manager";

type Table = Readonly<Record<HighReachCategory, readonly string[]>>;

const MACOS: Table = {
  terminal: [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "dev.warp.Warp-Stable",
    "dev.warp.Warp-Preview",
    "net.kovidgoyal.kitty",
    "org.alacritty",
    "com.github.wez.wezterm",
    "com.mitchellh.ghostty",
    "co.zeit.hyper",
    "org.tabby",
  ],
  "script-editor": [
    "com.apple.ScriptEditor2",
    "com.apple.Automator",
    "com.apple.shortcuts",
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    "com.todesktop.230313mzl4w4u92",
    "dev.zed.Zed",
    "dev.zed.Zed-Preview",
    "com.apple.dt.Xcode",
  ],
  browser: [
    "com.apple.Safari",
    "com.google.Chrome",
    "com.google.Chrome.beta",
    "com.google.Chrome.dev",
    "com.google.Chrome.canary",
    "org.mozilla.firefox",
    "org.mozilla.firefoxdeveloperedition",
    "org.mozilla.nightly",
    "org.torproject.torbrowser",
    "com.microsoft.edgemac",
    "com.microsoft.edgemac.Beta",
    "com.microsoft.edgemac.Dev",
    "com.microsoft.edgemac.Canary",
    "com.brave.Browser",
    "com.brave.Browser.beta",
    "com.brave.Browser.nightly",
    "org.chromium.Chromium",
    "company.thebrowser.Browser",
    "com.vivaldi.Vivaldi",
    "com.operasoftware.Opera",
    "com.kagi.kagimacOS",
    "com.duckduckgo.macos.browser",
  ],
  "password-manager": [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "me.proton.pass.electron",
    "com.dashlane.dashlanephonefinal",
    "com.dashlane.Dashlane",
  ],
  // System Settings itself is on the built-in block list (desktop-permaban.ts).
  "system-settings": ["com.apple.ActivityMonitor"],
  installer: ["com.apple.installer", "com.apple.AppStore", "com.apple.DiskUtility"],
  "remote-access": [
    "com.apple.ScreenSharing",
    "com.apple.RemoteDesktop",
    "com.teamviewer.TeamViewer",
    "com.microsoft.rdc.macos",
    "com.philandro.anydesk",
    "com.carriez.RustDesk",
    "tv.parsec.www",
  ],
  security: ["com.apple.DirectoryUtility", "com.apple.Console"],
  // Finder opens any file, and opening a `.command` file runs a shell script.
  "file-manager": ["com.apple.finder"],
};

/** Structural macOS Info.plist `LSApplicationCategoryType` UTIs that fail safe
 *  as high-reach even when a bundle ID is not listed in `MACOS` above.
 *  Strictly excludes `public.app-category.utilities` (which covers Calculator
 *  and other non-high-reach apps). */
export const MACOS_HIGH_REACH_APP_CATEGORIES: Readonly<Record<string, HighReachCategory>> = {
  "public.app-category.developer-tools": "script-editor",
};

/** Structural high-reach category inferred from a macOS bundle's
 *  `LSApplicationCategoryType` Info.plist value, or undefined. */
export function highReachCategoryFromMacosAppCategory(
  raw: string | null | undefined,
): HighReachCategory | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  return MACOS_HIGH_REACH_APP_CATEGORIES[trimmed];
}

/** Windows: image file names for `path:` and package family names for `aumid:`. */
const WINDOWS: Table = {
  terminal: [
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "wt.exe",
    "conhost.exe",
    "bash.exe",
    "wsl.exe",
    "microsoft.windowsterminal_8wekyb3d8bbwe",
    "alacritty.exe",
    "wezterm-gui.exe",
    "warp.exe",
    "hyper.exe",
    "tabby.exe",
  ],
  "script-editor": [
    "powershell_ise.exe",
    "wscript.exe",
    "cscript.exe",
    "mshta.exe",
    "code.exe",
    "code - insiders.exe",
    "cursor.exe",
    "zed.exe",
  ],
  browser: [
    "chrome.exe",
    "msedge.exe",
    "firefox.exe",
    "brave.exe",
    "iexplore.exe",
    "vivaldi.exe",
    "opera.exe",
    "arc.exe",
    "tor.exe",
    "duckduckgo.exe",
  ],
  "password-manager": [
    "1password.exe",
    "bitwarden.exe",
    "keepass.exe",
    "keepassxc.exe",
    "protonpass.exe",
    "dashlane.exe",
  ],
  "system-settings": [
    "control.exe",
    "mmc.exe",
    "regedit.exe",
    "taskmgr.exe",
    "systemsettings.exe",
    "windows.immersivecontrolpanel_cw5n1h2txyewy",
  ],
  installer: [
    "msiexec.exe",
    "winget.exe",
    "appinstaller.exe",
    "msstore.exe",
    "microsoft.windowsstore_8wekyb3d8bbwe",
  ],
  "remote-access": [
    "mstsc.exe",
    "teamviewer.exe",
    "anydesk.exe",
    "msra.exe",
    "rustdesk.exe",
    "parsecd.exe",
  ],
  security: [
    "microsoft.sechealthui_8wekyb3d8bbwe",
    "netplwiz.exe",
    "useraccountcontrolsettings.exe",
    "credwiz.exe",
    "eventvwr.exe",
  ],
  "file-manager": ["explorer.exe"],
};

/** Linux: executable file names for `exe:` and desktop file id stems for `desktop:`. */
const LINUX: Table = {
  terminal: [
    "bash",
    "sh",
    "zsh",
    "fish",
    "gnome-terminal-server",
    "konsole",
    "xterm",
    "alacritty",
    "kitty",
    "tilix",
    "xfce4-terminal",
    "foot",
    "org.gnome.Terminal",
    "org.gnome.Console",
    "org.kde.konsole",
  ],
  "script-editor": [],
  browser: [
    "firefox",
    "firefox-esr",
    "chromium",
    "chromium-browser",
    "google-chrome",
    "brave-browser",
    "epiphany",
    "org.gnome.Epiphany",
  ],
  "password-manager": [
    "keepassxc",
    "seahorse",
    "1password",
    "bitwarden",
    "org.gnome.seahorse.Application",
  ],
  "system-settings": [
    "gnome-control-center",
    "systemsettings",
    "xfce4-settings-manager",
    "org.gnome.Settings",
  ],
  installer: ["gnome-software", "plasma-discover", "synaptic", "org.gnome.Software"],
  "remote-access": ["remmina", "teamviewer", "anydesk", "org.remmina.Remmina"],
  // The polkit authentication agents are on the built-in block list
  // (desktop-permaban.ts).
  security: ["pkexec"],
  "file-manager": [],
};

const TABLES: Readonly<Record<DesktopPlatform, Table>> = {
  macos: MACOS,
  windows: WINDOWS,
  linux: LINUX,
};

/** The high-reach category of an app, or undefined when it is not on the list. */
export function highReachCategory(id: DesktopIdentity): HighReachCategory | undefined {
  const key = identityMatchKey(id);
  const table = TABLES[id.platform];
  for (const category of Object.keys(table) as HighReachCategory[]) {
    if (table[category].some((entry) => entry.toLowerCase() === key)) return category;
  }
  return undefined;
}

/** Every entry for one OS, for doctor and the docs. */
export function highReachEntries(platform: DesktopPlatform): Table {
  return TABLES[platform];
}
