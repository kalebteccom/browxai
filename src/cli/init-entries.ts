// The server entries `browxai init` writes: the workspace `.mcp.json` server and
// the entry each client's user-level config gets (RFC 0024 section 6.3).
//
// When `browxai` on PATH is this install, entries name it by its short command.
// Otherwise they keep the long form: the runtime launcher when init runs from a
// runtime, else `node` and this install's `cli.js`. A desktop app a person opens
// from the Dock or the Start menu does not get the shell's PATH, so Claude Desktop
// and Cursor keep the absolute form whatever PATH says.

import { appWrapperOf } from "./macos-app.js";
import type { ClientId, ServerEntry } from "./init-clients.js";
import { SHORT_COMMAND } from "./short-command.js";

/** Clients started from the desktop, which never see the shell's PATH. */
export const DESKTOP_CLIENTS: readonly ClientId[] = ["cursor", "claude-desktop"];

/** How the entries name browxai. */
export type EntryForm = "short" | "launcher" | "node";

export interface EntryInputs {
  /** This install's `cli.js`. */
  readonly distCli: string;
  /** The runtime launcher, when init runs from a runtime. */
  readonly launcher?: string;
  /** The Browxai app init runs from, when it does. */
  readonly app?: string;
  /** The node this process runs on. */
  readonly execPath: string;
  /** True when the first `browxai` on PATH is this install. */
  readonly onPath: boolean;
  /** The env every non-bridge user-level entry carries. */
  readonly env: Record<string, string>;
}

export interface InitEntries {
  readonly form: EntryForm;
  /** The command and args of the `.mcp.json` servers. */
  readonly project: { command: string; args: string[] };
  /** The user-level entry for one client. */
  readonly forClient: (id: ClientId) => ServerEntry;
}

const NPX_CACHE = /[\\/]_npx[\\/]/;

/** True when `cli.js` sits in the npx cache, which npm may delete. */
export function inNpxCache(distCli: string): boolean {
  return NPX_CACHE.test(distCli);
}

/**
 * The user-level entry when init runs from the Browxai app: the app's `browxai`
 * wrapper by absolute path, because a client started from the desktop does not get
 * the shell's PATH, and the `bridge` subcommand. The wrapper supplies the socket, and
 * a bridge reads no other setting, so `env` is empty.
 */
export function bridgeEntry(app: string): ServerEntry {
  return { command: appWrapperOf(app), args: ["bridge"], env: {} };
}

/** The long-form user-level entry, the one desktop clients always get. A path in
 *  the npx cache is never written; `npx -y browxai` stands in for it. */
function absoluteEntry(i: EntryInputs): ServerEntry {
  if (i.app !== undefined) return bridgeEntry(i.app);
  const server = i.launcher
    ? { command: i.launcher, args: [] }
    : inNpxCache(i.distCli)
      ? { command: "npx", args: ["-y", "browxai"] }
      : { command: i.execPath, args: [i.distCli] };
  return { ...server, env: i.env };
}

function shortEntry(i: EntryInputs): ServerEntry {
  return i.app !== undefined
    ? { command: SHORT_COMMAND, args: ["bridge"], env: {} }
    : { command: SHORT_COMMAND, args: [], env: i.env };
}

/** The entries for these inputs. */
export function initEntries(i: EntryInputs): InitEntries {
  const short = i.onPath && !inNpxCache(i.distCli);
  const form: EntryForm = short ? "short" : i.launcher ? "launcher" : "node";
  const project =
    form === "short"
      ? { command: SHORT_COMMAND, args: [] }
      : form === "launcher"
        ? { command: i.launcher!, args: [] }
        : { command: "node", args: [i.distCli] };
  return {
    form,
    project,
    forClient: (id) => (short && !DESKTOP_CLIENTS.includes(id) ? shortEntry(i) : absoluteEntry(i)),
  };
}
