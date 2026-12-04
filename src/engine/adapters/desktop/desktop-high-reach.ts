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
import { identityBasename, type DesktopIdentity } from "./desktop-identity.js";

export type HighReachCategory =
  | "terminal"
  | "script-editor"
  | "browser"
  | "password-manager"
  | "system-settings"
  | "installer"
  | "remote-access"
  | "security";

type Table = Readonly<Record<HighReachCategory, readonly string[]>>;

const MACOS: Table = {
  terminal: [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "dev.warp.Warp-Stable",
    "net.kovidgoyal.kitty",
    "org.alacritty",
    "com.github.wez.wezterm",
  ],
  "script-editor": ["com.apple.ScriptEditor2", "com.apple.Automator", "com.apple.shortcuts"],
  browser: [
    "com.apple.Safari",
    "com.google.Chrome",
    "org.mozilla.firefox",
    "com.microsoft.edgemac",
    "com.brave.Browser",
    "org.chromium.Chromium",
    "company.thebrowser.Browser",
  ],
  "password-manager": [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "com.1password.1password",
    "com.bitwarden.desktop",
  ],
  "system-settings": ["com.apple.systempreferences", "com.apple.ActivityMonitor"],
  installer: ["com.apple.installer", "com.apple.AppStore", "com.apple.DiskUtility"],
  "remote-access": [
    "com.apple.ScreenSharing",
    "com.apple.RemoteDesktop",
    "com.teamviewer.TeamViewer",
    "com.microsoft.rdc.macos",
  ],
  security: ["com.apple.DirectoryUtility", "com.apple.Console"],
};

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
  ],
  "script-editor": ["powershell_ise.exe", "wscript.exe", "cscript.exe", "mshta.exe"],
  browser: ["chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "iexplore.exe"],
  "password-manager": ["1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe"],
  "system-settings": [
    "control.exe",
    "mmc.exe",
    "regedit.exe",
    "taskmgr.exe",
    "systemsettings.exe",
    "windows.immersivecontrolpanel_cw5n1h2txyewy",
  ],
  installer: ["msiexec.exe", "winget.exe", "appinstaller.exe"],
  "remote-access": ["mstsc.exe", "teamviewer.exe", "anydesk.exe", "msra.exe"],
  security: [
    "microsoft.sechealthui_8wekyb3d8bbwe",
    "netplwiz.exe",
    "useraccountcontrolsettings.exe",
    "credwiz.exe",
  ],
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
  security: ["pkexec", "polkit-gnome-authentication-agent-1"],
};

const TABLES: Readonly<Record<DesktopPlatform, Table>> = {
  macos: MACOS,
  windows: WINDOWS,
  linux: LINUX,
};

/** The key an identity is looked up by, lowercased, per the header's rules. */
function lookupKey(id: DesktopIdentity): string {
  if (id.form === "bundle") return id.value.toLowerCase();
  if (id.form === "aumid") return (id.value.split("!")[0] ?? "").toLowerCase();
  if (id.form === "desktop") return id.value.replace(/\.desktop$/, "").toLowerCase();
  return identityBasename(id);
}

/** The high-reach category of an app, or undefined when it is not on the list. */
export function highReachCategory(id: DesktopIdentity): HighReachCategory | undefined {
  const key = lookupKey(id);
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
