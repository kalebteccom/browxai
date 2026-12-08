// Argument parsing and usage text for `browxai setup` (RFC 0024 section 4).

import { DEVICE_KINDS, type DeviceKind } from "../setup/setup-record-schema.js";
import { CLIENT_IDS, type ClientId } from "./init-clients.js";

/** Printed to stdout for `--help` (exit 0, from `cli.ts`) and to stderr when
 *  the arguments are wrong (exit 2). */
export const SETUP_USAGE =
  "usage: browxai setup [--yes] [--device <personal|server>] [--clients <list>] [--lang <en|es>] [--verbose] [--json]\n" +
  "  --yes                       take every default with no prompts (required when stdin is not a terminal)\n" +
  "  --device <personal|server>  choose personal computer or server/VM instead of detecting\n" +
  "  --clients <list>            comma-separated AI tools to connect (claude-code,cursor,codex,claude-desktop), or none\n" +
  "  --lang <en|es>              language for setup output (default: setup record, then locale)\n" +
  "  --verbose                   show paths, diffs, and extra detail\n" +
  "  --json                      print one JSON object per line per event, with no prompts\n";

export interface SetupOpts {
  yes: boolean;
  json: boolean;
  verbose: boolean;
  lang?: string;
  device?: DeviceKind;
  /** Explicit client list from `--clients`, or `"none"` to skip writing client entries. */
  clients?: readonly ClientId[] | "none";
}

function parseDevice(raw: string): DeviceKind | null {
  const val = raw.trim().toLowerCase();
  return (DEVICE_KINDS as readonly string[]).includes(val) ? (val as DeviceKind) : null;
}

function parseClients(raw: string): readonly ClientId[] | "none" | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "none") return "none";
  const parts = trimmed.split(",").map((p) => p.trim().toLowerCase());
  const out: ClientId[] = [];
  for (const part of parts) {
    if (!part || !(CLIENT_IDS as readonly string[]).includes(part)) return null;
    const id = part as ClientId;
    if (!out.includes(id)) out.push(id);
  }
  return out.length > 0 ? out : null;
}

function readFlagValue(
  args: readonly string[],
  index: number,
  prefix: string,
): { value: string; nextIndex: number } | null {
  const arg = args[index]!;
  if (arg.startsWith(`${prefix}=`)) {
    const value = arg.slice(prefix.length + 1);
    return value ? { value, nextIndex: index } : null;
  }
  if (arg === prefix) {
    const next = args[index + 1];
    if (next === undefined || next === "" || next.startsWith("-")) return null;
    return { value: next, nextIndex: index + 1 };
  }
  return null;
}

/** Parse `browxai setup` flags. Returns null on unknown, duplicate, or invalid flags. */
export function parseSetupArgs(args: readonly string[]): SetupOpts | null {
  const opts: SetupOpts = { yes: false, json: false, verbose: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--yes" && !opts.yes) {
      opts.yes = true;
    } else if (a === "--json" && !opts.json) {
      opts.json = true;
    } else if (a === "--verbose" && !opts.verbose) {
      opts.verbose = true;
    } else if ((a === "--lang" || a.startsWith("--lang=")) && opts.lang === undefined) {
      const read = readFlagValue(args, i, "--lang");
      if (!read) return null;
      opts.lang = read.value;
      i = read.nextIndex;
    } else if ((a === "--device" || a.startsWith("--device=")) && opts.device === undefined) {
      const read = readFlagValue(args, i, "--device");
      if (!read) return null;
      const device = parseDevice(read.value);
      if (!device) return null;
      opts.device = device;
      i = read.nextIndex;
    } else if ((a === "--clients" || a.startsWith("--clients=")) && opts.clients === undefined) {
      const read = readFlagValue(args, i, "--clients");
      if (!read) return null;
      const clients = parseClients(read.value);
      if (!clients) return null;
      opts.clients = clients;
      i = read.nextIndex;
    } else {
      return null;
    }
  }
  return opts;
}
