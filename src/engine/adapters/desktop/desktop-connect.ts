// Per-OS connector table for the three desktop-app engine kinds (RFC 0016).
//
// Each OS owns one row here so each platform slice edits only its own line:
//   - macos-app: connects to the macOS Desktop Helper Unix socket, starting the
//     signed helper inside Browxai.app when the socket is gone.
//   - linux-app: spawns and connects to the verified Linux desktop helper.
//   - windows-app: connects to the Windows Desktop Helper named pipe.

import type { DesktopEngineKind } from "../../desktop-types.js";
import { connectLinuxHelper } from "./connect-linux.js";
import { connectMacosHelper } from "./connect-macos.js";
import { connectWindowsHelper } from "./connect-windows.js";
import { defaultMacosHelperAutoStart } from "./macos-helper-bundle.js";
import type { DesktopConnector } from "./desktop-launch.js";

const CONNECTORS: Readonly<Record<DesktopEngineKind, DesktopConnector>> = {
  "macos-app": () => connectMacosHelper({ autoStart: defaultMacosHelperAutoStart() }),
  "linux-app": () => connectLinuxHelper(),
  "windows-app": () => connectWindowsHelper(),
};

/** Return the helper connector for `kind`. */
export function connectorFor(kind: DesktopEngineKind): DesktopConnector {
  return CONNECTORS[kind];
}
