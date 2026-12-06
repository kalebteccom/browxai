// The per-user directory that holds the first-run setup record (RFC 0024
// section 2.4). It sits outside every workspace: the workspace guard refuses
// tool paths inside it, and only src/setup/ reads or writes the files in it.
//
// macOS uses the Browxai.app support directory whether or not the app is
// installed, so a later app install finds the answers the CLI saved. Linux and
// Windows have no app, and the CLI is the only writer there.

import { posix, win32 } from "node:path";

/** What the directory depends on. Passed in, so a test never reads the real home. */
export interface SetupDirHost {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
}

/** The setup record's directory for `host`. An `XDG_CONFIG_HOME` or `APPDATA`
 *  that is empty or relative is ignored, as the XDG base directory spec says. */
export function setupDirectory(host: SetupDirHost): string {
  if (host.platform === "darwin") {
    return posix.join(host.home, "Library", "Application Support", "Browxai");
  }
  if (host.platform === "win32") {
    const appData = host.env.APPDATA?.trim();
    const base =
      appData && win32.isAbsolute(appData) ? appData : win32.join(host.home, "AppData", "Roaming");
    return win32.join(base, "browxai");
  }
  const xdg = host.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && posix.isAbsolute(xdg) ? xdg : posix.join(host.home, ".config");
  return posix.join(base, "browxai");
}
