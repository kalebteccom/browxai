// Inspect and safely update MCP client configs for `browxai doctor` and
// `browxai doctor --fix` (RFC 0024 sections 5.2 and 5.4).
//
// Inspection is read-only and never throws: missing, malformed or oversized
// files are simply skipped. Rewrites (`client-repair`, `client-use-bridge`)
// reuse the atomic temp-file + `.browxai-bak` backup discipline of
// `init-user-config.ts`, refuse unsafe or ambiguous configs, and only run
// after interactive confirmation in `doctor-fix.ts`.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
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
const MAX_BYTES = 512 * 1024;

export interface ParsedClientEntry {
  readonly id: ClientId;
  readonly path: string;
  readonly command: string;
  readonly args: readonly string[];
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
    }
  | { readonly kind: "unchanged"; readonly id: ClientId; readonly path: string }
  | { readonly kind: "refuse"; readonly id: ClientId; readonly message: string };

function readBounded(path: string): string | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function claudeCodeConfigPath(sys: ClientSystem): string {
  return join(sys.home, ".claude.json");
}

function parseJsonEntry(raw: string): { command: string; args: string[] } | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
  const servers = (doc as Record<string, unknown>).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return undefined;
  const entry = (servers as Record<string, unknown>).browxai;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.command !== "string" || rec.command.trim() === "") return undefined;
  const args = Array.isArray(rec.args)
    ? rec.args.filter((a): a is string => typeof a === "string")
    : [];
  return { command: rec.command, args };
}

const CODEX_SECTION_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*"?browxai"?\s*\]\s*(?:#.*)?$/;
const ANY_TOML_HEADER = /^\s*\[/;

/** Find `[mcp_servers.browxai]` line span in a Codex `config.toml`. */
function codexSectionBounds(lines: readonly string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((l) => CODEX_SECTION_HEADER.test(l));
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (ANY_TOML_HEADER.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function parseCodexEntry(raw: string): { command: string; args: string[] } | undefined {
  const lines = raw.split(/\r?\n/);
  const bounds = codexSectionBounds(lines);
  if (!bounds) return undefined;
  const section = lines.slice(bounds.start + 1, bounds.end);
  let command: string | undefined;
  let args: string[] = [];
  for (const line of section) {
    const cmdMatch = /^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (cmdMatch) {
      try {
        command = JSON.parse(`"${cmdMatch[1]}"`) as string;
      } catch {
        command = cmdMatch[1];
      }
    }
    const argsMatch = /^\s*args\s*=\s*(\[.*\])\s*(?:#.*)?$/.exec(line);
    if (argsMatch) {
      try {
        const parsed: unknown = JSON.parse(argsMatch[1]!);
        if (Array.isArray(parsed)) {
          args = parsed.filter((a): a is string => typeof a === "string");
        }
      } catch {
        /* leave args empty on unparseable array */
      }
    }
  }
  return command ? { command, args } : undefined;
}

const NODE_BASENAME = /^node(?:\.exe)?$/i;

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
  read: (path: string) => string | undefined = readBounded,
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
    const parsed = format === "toml" ? parseCodexEntry(raw) : parseJsonEntry(raw);
    if (!parsed) continue;
    entries.push({ id, path, command: parsed.command, args: parsed.args });
    connected.push(id);
    if (isStaleClientEntry(parsed, (p) => sys.exists(p))) {
      stale.push(id);
    } else if (isOwnServerEntry(parsed)) {
      ownServer.push(id);
    }
  }

  return { connected, stale, ownServer, entries };
}

/** Plan a safe in-place replacement of an existing `browxai` entry in a client's user config. */
export function planClientEntryUpdate(
  id: ClientId,
  entry: ServerEntry,
  sys: ClientSystem,
  read: (path: string) => string | undefined = readBounded,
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
    const bounds = codexSectionBounds(lines);
    if (!bounds) {
      return {
        kind: "refuse",
        id,
        message: `No [mcp_servers.browxai] section found for ${label}.`,
      };
    }
    const replacement = codexToml(entry).split("\n");
    const tail = lines.slice(bounds.end);
    const sep = tail.length > 0 && tail[0] !== "" ? [""] : [];
    const nextLines = [...lines.slice(0, bounds.start), ...replacement, ...sep, ...tail];
    const after = nextLines.join("\n").replace(/\n*$/, "\n");
    if (after === before) return { kind: "unchanged", id, path };
    return { kind: "update", id, path, before, after };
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
  doc.mcpServers = { ...(servers as Record<string, unknown>), browxai: entry };
  const after = JSON.stringify(doc, null, 2) + "\n";
  if (after === before) return { kind: "unchanged", id, path };
  return { kind: "update", id, path, before, after };
}

function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  let dangling = false;
  try {
    dangling = lstatSync(path).isSymbolicLink();
  } catch {
    /* absent */
  }
  if (dangling) throw new Error("config path is a dangling symbolic link");
  return join(realpathSync(dirname(path)), basename(path));
}

function existingMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function writeNew(
  path: string,
  data: string | Buffer,
  mode: number,
  sync: (fd: number) => void,
): void {
  const fd = openSync(path, "wx", mode);
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fchmodSync(fd, mode);
    sync(fd);
  } finally {
    closeSync(fd);
  }
}

function replaceVia(
  path: string,
  data: string | Buffer,
  mode: number,
  io: Required<UserConfigIo>,
): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeNew(tmp, data, mode, io.sync);
    io.rename(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Atomically write a planned client entry update, keeping `<config>.browxai-bak`. */
export function applyClientEntryUpdate(
  plan: Extract<ClientRewritePlan, { kind: "update" }>,
  io: UserConfigIo = {},
): void {
  const steps: Required<UserConfigIo> = {
    rename: io.rename ?? renameSync,
    sync: io.sync ?? fsyncSync,
  };
  mkdirSync(dirname(plan.path), { recursive: true });
  const target = realTarget(plan.path);
  const mode = existingMode(target);
  if (mode !== undefined) replaceVia(`${target}.browxai-bak`, readFileSync(target), mode, steps);
  replaceVia(target, plan.after, mode ?? 0o600, steps);
}
