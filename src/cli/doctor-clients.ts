// Inspect and safely update MCP client configs for `browxai doctor` and
// `browxai doctor --fix` (RFC 0024 sections 5.2 and 5.4).
//
// Inspection is read-only and never throws: missing, malformed or oversized
// files are simply skipped. Rewrites (`client-repair`, `client-use-bridge`)
// preserve the existing `browxai` entry's `env`, verify the file did not
// change between plan and apply (TOCTOU guard), write a non-overwriting
// exclusive backup (`<config>.browxai-bak`, `.1`, ...), and replace the
// target atomically via a sibling temp file.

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
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { renameSyncWithRetry, rmSyncWithRetry } from "../util/win32-fs.js";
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
const MAX_BACKUP_SUFFIX = 99;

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

function extractStringEnv(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseJsonEntry(
  raw: string,
): { command: string; args: string[]; env: Record<string, string> } | undefined {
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
  return { command: rec.command, args, env: extractStringEnv(rec.env) };
}

const CODEX_SECTION_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*"?browxai"?\s*\]\s*(?:#.*)?$/;
const CODEX_ENV_SUBTABLE_HEADER =
  /^\s*\[\s*mcp_servers\s*\.\s*"?browxai"?\s*\.\s*"?env"?\s*\]\s*(?:#.*)?$/;
const ANY_TOML_HEADER = /^\s*\[/;

interface LineSpan {
  readonly start: number;
  readonly end: number;
}

function spanEnd(lines: readonly string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (ANY_TOML_HEADER.test(lines[i]!)) return i;
  }
  return lines.length;
}

/** Find `[mcp_servers.browxai]` and every `[mcp_servers.browxai.env]` subtable span. */
function codexBrowxaiSpans(
  lines: readonly string[],
): { main: LineSpan; envTables: LineSpan[] } | undefined {
  const start = lines.findIndex((l) => CODEX_SECTION_HEADER.test(l));
  if (start < 0) return undefined;
  const main: LineSpan = { start, end: spanEnd(lines, start) };
  const envTables: LineSpan[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (CODEX_ENV_SUBTABLE_HEADER.test(lines[i]!)) {
      envTables.push({ start: i, end: spanEnd(lines, i) });
    }
  }
  return { main, envTables };
}

function decodeTomlQuoted(inner: string, quote: '"' | "'"): string {
  if (quote === "'") return inner;
  try {
    return JSON.parse(`"${inner}"`) as string;
  } catch {
    return inner;
  }
}

function parseTomlKvLine(line: string): [string, string] | undefined {
  const m =
    /^\s*(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(
      line,
    );
  if (!m) return undefined;
  const key = m[1] !== undefined ? decodeTomlQuoted(m[1], '"') : (m[2] ?? m[3]);
  if (!key) return undefined;
  const val = m[4] !== undefined ? decodeTomlQuoted(m[4], '"') : (m[5] ?? "");
  return [key, val];
}

function parseInlineTomlEnv(line: string): Record<string, string> {
  const m = /^\s*env\s*=\s*\{(.*)\}\s*(?:#.*)?$/.exec(line);
  if (!m) return {};
  const out: Record<string, string> = {};
  const pairRe =
    /(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
  for (const pm of m[1]!.matchAll(pairRe)) {
    const key = pm[1] !== undefined ? decodeTomlQuoted(pm[1], '"') : (pm[2] ?? pm[3]);
    if (!key) continue;
    out[key] = pm[4] !== undefined ? decodeTomlQuoted(pm[4], '"') : (pm[5] ?? "");
  }
  return out;
}

function parseCodexEnvFromSpans(
  lines: readonly string[],
  spans: { main: LineSpan; envTables: readonly LineSpan[] },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of lines.slice(spans.main.start + 1, spans.main.end)) {
    Object.assign(env, parseInlineTomlEnv(line));
  }
  for (const sub of spans.envTables) {
    for (const line of lines.slice(sub.start + 1, sub.end)) {
      const pair = parseTomlKvLine(line);
      if (pair) env[pair[0]] = pair[1];
    }
  }
  return env;
}

function parseCodexEntry(
  raw: string,
): { command: string; args: string[]; env: Record<string, string> } | undefined {
  const lines = raw.split(/\r?\n/);
  const spans = codexBrowxaiSpans(lines);
  if (!spans) return undefined;
  const section = lines.slice(spans.main.start + 1, spans.main.end);
  let command: string | undefined;
  let args: string[] = [];
  for (const line of section) {
    const cmdMatch = /^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (cmdMatch) command = decodeTomlQuoted(cmdMatch[1]!, '"');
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
  return command ? { command, args, env: parseCodexEnvFromSpans(lines, spans) } : undefined;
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

function rewriteCodexLines(
  lines: readonly string[],
  spans: { main: LineSpan; envTables: readonly LineSpan[] },
  replacement: readonly string[],
): string {
  const dropped = (index: number): boolean =>
    (index >= spans.main.start && index < spans.main.end) ||
    spans.envTables.some((s) => index >= s.start && index < s.end);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i === spans.main.start) {
      out.push(...replacement);
      continue;
    }
    if (dropped(i)) continue;
    // Separate the rewritten block cleanly from an immediately following table header.
    if (
      out.length > 0 &&
      i > spans.main.start &&
      ANY_TOML_HEADER.test(lines[i]!) &&
      out[out.length - 1] !== ""
    ) {
      out.push("");
    }
    out.push(lines[i]!);
  }
  return out.join("\n").replace(/\n*$/, "\n");
}

/** Plan a safe in-place replacement of an existing `browxai` entry in a client's user config,
 *  preserving any existing `env` variables on the `browxai` entry. */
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
    const after = rewriteCodexLines(lines, spans, codexToml(merged).split("\n"));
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
  const existingEnv =
    prevRaw && typeof prevRaw === "object" && !Array.isArray(prevRaw)
      ? extractStringEnv((prevRaw as Record<string, unknown>).env)
      : {};
  const merged: ServerEntry = { ...entry, env: { ...existingEnv, ...entry.env } };
  doc.mcpServers = { ...serverMap, browxai: merged };
  const after = JSON.stringify(doc, null, 2) + "\n";
  if (after === before) return { kind: "unchanged", id, path };
  return { kind: "update", id, path, before, after, entry: merged };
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

/** Write a backup atomically with `O_CREAT | O_EXCL` (`wx`), never clobbering an
 *  earlier backup: tries `.browxai-bak`, then `.browxai-bak.1`, `.2`, ... */
function writeExclusiveBackup(
  target: string,
  data: Buffer,
  mode: number,
  sync: (fd: number) => void,
): string {
  const base = `${target}.browxai-bak`;
  for (let n = 0; n <= MAX_BACKUP_SUFFIX; n++) {
    const candidate = n === 0 ? base : `${base}.${n}`;
    try {
      writeNew(candidate, data, mode, sync);
      return candidate;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
  }
  const fallback = `${base}.${Date.now()}-${randomBytes(4).toString("hex")}`;
  writeNew(fallback, data, mode, sync);
  return fallback;
}

function replaceVia(
  path: string,
  data: string | Buffer,
  mode: number,
  io: Required<Pick<UserConfigIo, "rename" | "sync">>,
): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeNew(tmp, data, mode, io.sync);
    io.rename(tmp, path);
  } catch (e) {
    rmSyncWithRetry(tmp, { recursive: false, force: true });
    throw e;
  }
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
  const target = realTarget(plan.path);
  let current: string;
  try {
    current = readFileSync(target, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ClientConfigChangedError();
    throw e;
  }
  if (current !== plan.before) throw new ClientConfigChangedError();
  const mode = existingMode(target) ?? 0o600;
  writeExclusiveBackup(target, Buffer.from(current, "utf8"), mode, steps.sync);
  replaceVia(target, plan.after, mode, steps);
}
