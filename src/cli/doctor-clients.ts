// Inspect and safely update MCP client configs for `browxai doctor` and
// `browxai doctor --fix` (RFC 0024 sections 5.2 and 5.4).
//
// Inspection is read-only and never throws: missing, malformed or oversized
// files are simply skipped. Rewrites (`client-repair`, `client-use-bridge`)
// preserve the existing `browxai` entry's `env`, verify the file did not
// change between plan and apply (TOCTOU guard), write a non-overwriting
// exclusive backup (`<config>.browxai-bak`, `.1`, ...), and replace the
// target atomically via a sibling temp file.

import { fsyncSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { renameSyncWithRetry } from "../util/win32-fs.js";
import {
  claudeCodeConfigPath,
  codexBrowxaiSpans,
  existingFileMode,
  extractStringEnv,
  otherCodexLines,
  parseCodexClientEntry,
  parseCodexEnvFromSpans,
  parseJsonClientEntry,
  plainRecord,
  readBoundedClientConfig,
  replaceConfigAtomically,
  resolveRealConfigTarget,
  rewriteCodexLines,
  writeExclusiveConfigBackup,
} from "./doctor-clients-helpers.js";
import {
  CLIENT_LABELS,
  codexToml,
  userConfigPath,
  type ClientId,
  type ClientSystem,
  type ServerEntry,
} from "./init-clients.js";
import type { UserConfigIo } from "./init-user-config.js";

const MAX_LINES = 3000;
const NODE_BASENAME = /^node(?:\.exe)?$/i;

/** Raised when a client config file changed on disk between planning and apply. */
export class ClientConfigChangedError extends Error {
  readonly code = "client-config-changed";
  constructor() {
    super("client config changed on disk before writing");
    this.name = "ClientConfigChangedError";
  }
}

export interface ParsedClientEntry {
  readonly id: ClientId;
  readonly path: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface ClientConfigSnapshot {
  readonly connected: ClientId[];
  readonly stale: ClientId[];
  readonly ownServer: ClientId[];
  readonly entries: readonly ParsedClientEntry[];
}

export type ClientRewritePlan =
  | {
      readonly kind: "update";
      readonly id: ClientId;
      readonly path: string;
      readonly before: string;
      readonly after: string;
      /** The planned `browxai` entry (with preserved `env`), for redacted previews. */
      readonly entry: ServerEntry;
    }
  | { readonly kind: "unchanged"; readonly id: ClientId; readonly path: string }
  | { readonly kind: "refuse"; readonly id: ClientId; readonly message: string };

/** True when a client entry points at an absolute command or script path that no longer exists. */
export function isStaleClientEntry(
  entry: { command: string; args: readonly string[] },
  exists: (path: string) => boolean,
): boolean {
  const cmd = entry.command.trim();
  if (isAbsolute(cmd) && !exists(cmd)) return true;
  if (NODE_BASENAME.test(basename(cmd))) {
    const script = entry.args[0]?.trim();
    if (script && isAbsolute(script) && !exists(script)) return true;
  }
  return false;
}

/** True when a client entry launches its own server instead of connecting via `bridge`. */
export function isOwnServerEntry(entry: { command: string; args: readonly string[] }): boolean {
  return !entry.args.includes("bridge");
}

/** Inspect user-level MCP client configs for connected, stale, and own-server browxai entries. */
export function inspectClientConfigs(
  sys: ClientSystem,
  read: (path: string) => string | undefined = readBoundedClientConfig,
): ClientConfigSnapshot {
  const connected: ClientId[] = [];
  const stale: ClientId[] = [];
  const ownServer: ClientId[] = [];
  const entries: ParsedClientEntry[] = [];

  const targets: ReadonlyArray<readonly [ClientId, string | undefined, "json" | "toml"]> = [
    ["claude-code", claudeCodeConfigPath(sys), "json"],
    ["cursor", userConfigPath("cursor", sys), "json"],
    ["codex", userConfigPath("codex", sys), "toml"],
    ["claude-desktop", userConfigPath("claude-desktop", sys), "json"],
  ];

  for (const [id, path, format] of targets) {
    if (!path) continue;
    const raw = read(path);
    if (raw === undefined) continue;
    const parsed = format === "toml" ? parseCodexClientEntry(raw) : parseJsonClientEntry(raw);
    if (!parsed) continue;
    entries.push({ id, path, command: parsed.command, args: parsed.args, env: parsed.env });
    connected.push(id);
    if (isStaleClientEntry(parsed, (p) => sys.exists(p))) {
      stale.push(id);
    } else if (isOwnServerEntry(parsed)) {
      ownServer.push(id);
    }
  }

  return { connected, stale, ownServer, entries };
}

/** Plan a safe in-place replacement of an existing `browxai` entry in a client's user config,
 *  preserving any existing `env` variables on the `browxai` entry. */
export function planClientEntryUpdate(
  id: ClientId,
  entry: ServerEntry,
  sys: ClientSystem,
  read: (path: string) => string | undefined = readBoundedClientConfig,
): ClientRewritePlan {
  const label = CLIENT_LABELS[id];
  if (id === "claude-code") {
    return {
      kind: "refuse",
      id,
      message: `${label} keeps user settings in a file browxai does not edit. Update it with \`claude mcp add\`.`,
    };
  }
  const path = userConfigPath(id, sys);
  if (!path) {
    return {
      kind: "refuse",
      id,
      message: `No writable user config path is available for ${label}.`,
    };
  }
  const before = read(path);
  if (before === undefined) {
    return { kind: "refuse", id, message: `Could not read the config for ${label}.` };
  }
  if (before.split("\n").length > MAX_LINES) {
    return { kind: "refuse", id, message: `Config for ${label} is too large to update safely.` };
  }
  if (id === "codex") {
    if (/^\s*["']?mcp_servers["']?\s*=/m.test(before)) {
      return {
        kind: "refuse",
        id,
        message: `Config for ${label} sets mcp_servers inline and cannot be rewritten safely.`,
      };
    }
    const lines = before.split("\n");
    const spans = codexBrowxaiSpans(lines);
    if (!spans) {
      return {
        kind: "refuse",
        id,
        message: `No [mcp_servers.browxai] section found for ${label}.`,
      };
    }
    const existingEnv = parseCodexEnvFromSpans(lines, spans);
    const merged: ServerEntry = { ...entry, env: { ...existingEnv, ...entry.env } };
    const section = [...codexToml(merged).split("\n"), ...otherCodexLines(lines, spans.main)];
    const after = rewriteCodexLines(lines, spans, section);
    if (after === before) return { kind: "unchanged", id, path };
    return { kind: "update", id, path, before, after, entry: merged };
  }

  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(before);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    doc = parsed as Record<string, unknown>;
  } catch {
    return { kind: "refuse", id, message: `Config for ${label} is not plain JSON.` };
  }
  const servers = doc.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { kind: "refuse", id, message: `"mcpServers" in ${label} config is not an object.` };
  }
  const serverMap = servers as Record<string, unknown>;
  const prevRaw = serverMap.browxai;
  const prev = plainRecord(prevRaw);
  const merged: ServerEntry = { ...entry, env: { ...extractStringEnv(prev.env), ...entry.env } };
  // Settings the client reads and browxai does not write, and env values that are
  // not strings, stay as they are.
  const env = { ...plainRecord(prev.env), ...merged.env };
  doc.mcpServers = { ...serverMap, browxai: { ...prev, ...merged, env } };
  const after = JSON.stringify(doc, null, 2) + "\n";
  if (after === before) return { kind: "unchanged", id, path };
  return { kind: "update", id, path, before, after, entry: merged };
}

/** Atomically write a planned client entry update after verifying the file has
 *  not changed since planning, creating a non-overwriting backup first. */
export function applyClientEntryUpdate(
  plan: Extract<ClientRewritePlan, { kind: "update" }>,
  io: UserConfigIo = {},
): void {
  const steps: Required<Pick<UserConfigIo, "rename" | "sync">> = {
    rename: io.rename ?? ((from, to) => renameSyncWithRetry(String(from), String(to))),
    sync: io.sync ?? fsyncSync,
  };
  mkdirSync(dirname(plan.path), { recursive: true });
  const target = resolveRealConfigTarget(plan.path);
  let current: string;
  try {
    current = readFileSync(target, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ClientConfigChangedError();
    throw e;
  }
  if (current !== plan.before) throw new ClientConfigChangedError();
  const mode = existingFileMode(target) ?? 0o600;
  writeExclusiveConfigBackup(target, Buffer.from(current, "utf8"), mode, steps.sync);
  replaceConfigAtomically(target, plan.after, mode, steps);
}
