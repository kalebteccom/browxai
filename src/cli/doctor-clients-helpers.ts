// Pure config-file parsing, Codex TOML rewriting, and atomic backup/replace
// filesystem helpers for `doctor-clients.ts`.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { rmSyncWithRetry } from "../util/win32-fs.js";
import type { ClientSystem } from "./init-clients.js";
import type { UserConfigIo } from "./init-user-config.js";

const MAX_BYTES = 512 * 1024;
const MAX_BACKUP_SUFFIX = 99;

const CODEX_SECTION_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*"?browxai"?\s*\]\s*(?:#.*)?$/;
const CODEX_ENV_SUBTABLE_HEADER =
  /^\s*\[\s*mcp_servers\s*\.\s*"?browxai"?\s*\.\s*"?env"?\s*\]\s*(?:#.*)?$/;
const ANY_TOML_HEADER = /^\s*\[/;

export interface LineSpan {
  readonly start: number;
  readonly end: number;
}

export interface ParsedRawClientEntry {
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
}

export function readBoundedClientConfig(path: string): string | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function claudeCodeConfigPath(sys: ClientSystem): string {
  return join(sys.home, ".claude.json");
}

/** `raw` when it is a plain JSON object, else an empty one. */
export function plainRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function extractStringEnv(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(plainRecord(raw))) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function parseJsonClientEntry(raw: string): ParsedRawClientEntry | undefined {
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

function spanEnd(lines: readonly string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (ANY_TOML_HEADER.test(lines[i]!)) return i;
  }
  return lines.length;
}

/** Find `[mcp_servers.browxai]` and every `[mcp_servers.browxai.env]` subtable span. */
export function codexBrowxaiSpans(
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

export function parseCodexEnvFromSpans(
  lines: readonly string[],
  spans: { main: LineSpan; envTables: readonly LineSpan[] },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of lines.slice(spans.main.start + 1, spans.main.end)) {
    Object.assign(env, parseInlineTomlEnv(line));
    const dotted = /^\s*env\s*\.(.*)$/.exec(line);
    const pair = dotted && parseTomlKvLine(dotted[1]!);
    if (pair) env[pair[0]] = pair[1];
  }
  for (const sub of spans.envTables) {
    for (const line of lines.slice(sub.start + 1, sub.end)) {
      const pair = parseTomlKvLine(line);
      if (pair) env[pair[0]] = pair[1];
    }
  }
  return env;
}

export function parseCodexClientEntry(raw: string): ParsedRawClientEntry | undefined {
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

/** How many more `[` than `]` a TOML line opens, outside strings and comments. */
function openBrackets(line: string): number {
  const bare = line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "").replace(/#.*$/, "");
  return bare.split("[").length - bare.split("]").length;
}

/** The lines of the `browxai` section that set anything but `command`, `args` and
 *  `env`, which the rewrite replaces. A value can span lines inside brackets. */
export function otherCodexLines(lines: readonly string[], main: LineSpan): string[] {
  const kept: string[] = [];
  let open = 0;
  for (const line of lines.slice(main.start + 1, main.end)) {
    if (open > 0 || /^\s*(?:command|args|env)\s*[=.]/.test(line)) {
      open = Math.max(0, open + openBrackets(line));
    } else {
      kept.push(line);
    }
  }
  while (kept[0]?.trim() === "") kept.shift();
  while (kept.at(-1)?.trim() === "") kept.pop();
  return kept;
}

export function rewriteCodexLines(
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

export function resolveRealConfigTarget(path: string): string {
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

export function existingFileMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function writeNewFile(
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
export function writeExclusiveConfigBackup(
  target: string,
  data: Buffer,
  mode: number,
  sync: (fd: number) => void,
): string {
  const base = `${target}.browxai-bak`;
  for (let n = 0; n <= MAX_BACKUP_SUFFIX; n++) {
    const candidate = n === 0 ? base : `${base}.${n}`;
    try {
      writeNewFile(candidate, data, mode, sync);
      return candidate;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
  }
  const fallback = `${base}.${Date.now()}-${randomBytes(4).toString("hex")}`;
  writeNewFile(fallback, data, mode, sync);
  return fallback;
}

export function replaceConfigAtomically(
  path: string,
  data: string | Buffer,
  mode: number,
  io: Required<Pick<UserConfigIo, "rename" | "sync">>,
): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeNewFile(tmp, data, mode, io.sync);
    io.rename(tmp, path);
  } catch (e) {
    rmSyncWithRetry(tmp, { recursive: false, force: true });
    throw e;
  }
}
