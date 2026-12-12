// The server entries `browxai init` writes on Windows.
//
// MCP clients spawn stdio servers without a shell. Under Node 22+ that refuses a
// `.cmd` or `.bat` file (EINVAL, the CVE-2024-27980 fix), and a `cmd.exe` wrap
// flashes a console window. So the entries name `node.exe` and this install's
// `cli.js` directly, never npm's `browxai.cmd`.
//
// Run from the packaged Browxai app, the user-level entries name the app's CLI
// shim, `Resources\bin\browxai.exe`, with the `bridge` argument. That is the entry
// the app itself writes (windows/Browxai.Core/McpClientsWindowsModel.cs), so the
// app's MCP Clients pane reports those clients as connected.

import { win32 } from "node:path";
import type { ClientSystem, ServerEntry } from "./init-clients.js";
import type { InitEntries } from "./init-entries.js";
import {
  dirnameForPlatform,
  hasCmdMetacharacters,
  joinForPlatform,
  normalizeWindowsPath,
  resolveCommandOnPath,
} from "./init-windows.js";

export interface InitServerCommand {
  command: string;
  args: string[];
}

export interface WindowsEntryInputs {
  /** This install's `cli.js`. */
  readonly distCli: string;
  /** The runtime launcher, when init runs from a runtime. */
  readonly launcher?: string;
  /** The node this process runs on. */
  readonly execPath: string;
  /** The env every non-bridge user-level entry carries. */
  readonly env: Record<string, string>;
  readonly system: ClientSystem;
}

export interface WindowsInitEntries extends InitEntries {
  /** The packaged app's CLI shim, when init runs from the app. */
  readonly appShim?: string;
  /** Why the entries skip the `browxai.cmd` on PATH, when there is one. */
  readonly shimNote?: string;
}

export const WINDOWS_NPX_PORTABLE = '{ "command": "cmd", "args": ["/c", "npx", "-y", "browxai"] }';

/** True when `cli.js` sits in the npx cache. NTFS ignores case, so this does too. */
export function isWindowsNpxCachePath(distCli: string): boolean {
  return /[\\/]_npx[\\/]/i.test(distCli);
}

/**
 * The packaged app's CLI shim when `distCli` is the app's own
 * `<package>\Resources\app\dist\cli.js` and both `<package>\Browxai.exe` and
 * `<package>\Resources\bin\browxai.exe` exist. Undefined otherwise. The app
 * resolves the same shim from its own base directory.
 */
export function windowsAppShimFor(
  distCli: string,
  exists: (path: string) => boolean,
): string | undefined {
  const root = /^(.*)\\Resources\\app\\dist\\cli\.js$/i.exec(normalizeWindowsPath(distCli))?.[1];
  if (!root || !/^[A-Za-z]:\\/.test(root)) return undefined;
  const shim = win32.join(root, "Resources", "bin", "browxai.exe");
  return exists(shim) && exists(win32.join(root, "Browxai.exe")) ? shim : undefined;
}

function runtimeServer(
  launcher: string,
  execPath: string,
  system: ClientSystem,
): InitServerCommand {
  const lower = launcher.toLowerCase();
  if (lower.endsWith(".exe")) return { command: launcher, args: [] };
  const siblingMjs = joinForPlatform(
    "win32",
    dirnameForPlatform("win32", launcher),
    "browxai-launcher.mjs",
  );
  if (system.exists(siblingMjs)) return { command: execPath, args: [siblingMjs] };
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    if (hasCmdMetacharacters(launcher) || /\s/.test(launcher)) {
      throw new Error(
        `Refusing to wrap Windows batch launcher "${launcher}" in cmd.exe because its path contains spaces or cmd.exe metacharacters (&, |, ^, %, !, <, >, ", (, ), ,, ;, =). Place browxai-launcher.mjs beside it or install to a plain path.`,
      );
    }
    return { command: "cmd", args: ["/d", "/c", launcher] };
  }
  return { command: launcher, args: [] };
}

/** `npx -y browxai` without the `npx.cmd` shim: node.exe and npm's `npx-cli.js`
 *  when npm sits beside node, else a `cmd /c` wrap. */
function npxUserServer(execPath: string, system: ClientSystem): InitServerCommand {
  const npxCli = joinForPlatform(
    "win32",
    dirnameForPlatform("win32", execPath),
    "node_modules",
    "npm",
    "bin",
    "npx-cli.js",
  );
  if (system.exists(npxCli)) return { command: execPath, args: [npxCli, "-y", "browxai"] };
  return { command: "cmd", args: ["/c", "npx", "-y", "browxai"] };
}

/** The `.mcp.json` server and the user-level entry for each client on Windows.
 *  Throws when the only way to start a runtime launcher is an unsafe `cmd.exe` wrap. */
export function windowsInitEntries(i: WindowsEntryInputs): WindowsInitEntries {
  const distCli = normalizeWindowsPath(i.distCli);
  const execPath = normalizeWindowsPath(i.execPath);
  const appShim = windowsAppShimFor(distCli, (p) => i.system.exists(p));
  if (i.launcher && !appShim) {
    const server = runtimeServer(normalizeWindowsPath(i.launcher), execPath, i.system);
    return { form: "launcher", project: server, forClient: () => ({ ...server, env: i.env }) };
  }
  const project: InitServerCommand = { command: execPath, args: [distCli] };
  const user = isWindowsNpxCachePath(distCli) ? npxUserServer(execPath, i.system) : project;
  const bridge: ServerEntry | undefined = appShim
    ? { command: appShim, args: ["bridge"], env: {} }
    : undefined;
  const pathShim = resolveCommandOnPath(i.system, "browxai", { includeExtensionless: false });
  const shimNote =
    pathShim?.kind === "cmd"
      ? `The entries above run node.exe with cli.js and skip ${pathShim.path}: an MCP client starts its server without a shell, and Node refuses to start a .cmd file that way.`
      : undefined;
  return {
    form: "node",
    project,
    forClient: () => bridge ?? { ...user, env: i.env },
    ...(appShim ? { appShim } : {}),
    ...(shimNote ? { shimNote } : {}),
  };
}
