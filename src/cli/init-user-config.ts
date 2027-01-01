// `browxai init`: add the browxai entry to a client's user-level config file. It
// prints the change, then writes it. A file that exists is merged, never replaced
// wholesale, and its old contents are kept in `<config>.browxai-bak`. This is the
// only code in init that touches a file outside the project. It runs by default for
// each client init finds, and `--no-write-user-config` or `--no-write` stops it.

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
import { basename, dirname, join } from "node:path";
import {
  CLIENT_LABELS,
  codexToml,
  userConfigPath,
  type ClientId,
  type ClientSystem,
  type ServerEntry,
} from "./init-clients.js";
import { getEnvValue } from "./init-windows.js";

export type UserConfigPlan =
  | { kind: "add"; path: string; before: string; after: string }
  | { kind: "present"; path: string }
  | { kind: "refuse"; message: string };

/** Files larger than this are not diffed in-process, so they are not edited. */
const MAX_LINES = 3000;

export function planUserConfig(
  id: ClientId,
  entry: ServerEntry,
  sys: ClientSystem,
  read: (path: string) => string | undefined = readIfExists,
): UserConfigPlan {
  const label = CLIENT_LABELS[id];
  if (id === "claude-code") {
    return {
      kind: "refuse",
      message: `${label} keeps user settings in a file browxai does not edit. Run the \`claude mcp add-json\` line printed above instead.`,
    };
  }
  const path = userConfigPath(id, sys);
  if (!path && id === "codex") {
    const codexHome = getEnvValue(sys.env, "CODEX_HOME", sys.platform)?.trim() ?? "";
    return {
      kind: "refuse",
      message: `CODEX_HOME is a relative path (${codexHome}). Set it to an absolute path, or add the entry by hand.`,
    };
  }
  if (!path) {
    return {
      kind: "refuse",
      message: `No user-level config location is known for ${label} on this OS.`,
    };
  }
  const before = read(path) ?? "";
  if (before.split("\n").length > MAX_LINES) {
    return {
      kind: "refuse",
      message: `${path} is too large to show a diff. Add the entry by hand.`,
    };
  }
  if (id === "codex") {
    if (/^\s*\[\s*mcp_servers\s*\.\s*"?browxai"?\s*[\].]/m.test(before))
      return { kind: "present", path };
    // Any other mention of browxai (an inline table, a dotted key, a comment) or
    // an inline `mcp_servers = {...}` can make an appended table a duplicate key.
    // This is a line scan, not a TOML parser, so those files are left to the user.
    if (/browxai/i.test(before) || /^\s*["']?mcp_servers["']?\s*=/m.test(before)) {
      return {
        kind: "refuse",
        message: `${path} already mentions browxai or sets mcp_servers inline. Add this by hand:\n\n${codexToml(entry)}`,
      };
    }
    const sep = before === "" ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    return { kind: "add", path, before, after: `${before}${sep}${codexToml(entry)}\n` };
  }
  let doc: Record<string, unknown> = {};
  if (before.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(before);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("not an object");
      doc = parsed as Record<string, unknown>;
    } catch {
      return {
        kind: "refuse",
        message: `${path} is not plain JSON (a comment or a trailing comma will do it). Fix it, or add the entry by hand.`,
      };
    }
  }
  const servers = doc.mcpServers;
  if (
    servers !== undefined &&
    (typeof servers !== "object" || servers === null || Array.isArray(servers))
  ) {
    return {
      kind: "refuse",
      message: `"mcpServers" in ${path} is not an object. Add the entry by hand.`,
    };
  }
  if (servers && "browxai" in servers) return { kind: "present", path };
  doc.mcpServers = { ...servers, browxai: entry };
  return { kind: "add", path, before, after: JSON.stringify(doc, null, 2) + "\n" };
}

/** The two file-system steps of a write that a caller can replace. `sync` flushes
 *  a temp file to disk before `rename` moves it over the target. A flush can take
 *  seconds on a busy disk, so a test that is not about durability passes a no-op. */
export interface UserConfigIo {
  rename?: typeof renameSync;
  sync?: (fd: number) => void;
  /** Target OS for permission and rename-retry guards. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Optional pause between transient Windows rename retries (tests can pass a no-op). */
  sleep?: (ms: number) => void;
}

const WIN32_RENAME_RETRIES = 4;
const WIN32_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function syncSleep(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/** Write the planned file: to a random sibling temp file first, then rename over
 *  the target. On macOS and Linux the new file keeps the old one's mode, 0600
 *  when there was none. On Windows no mode or ACL is copied: the new file and its
 *  backup take the ACL their directory passes down.
 *  A symlinked config stays a symlink: the file it points at is replaced. The
 *  previous contents are kept in `<config>.browxai-bak`. */
export function applyUserConfig(
  plan: Extract<UserConfigPlan, { kind: "add" }>,
  io: UserConfigIo = {},
): void {
  const steps: Required<UserConfigIo> = {
    rename: io.rename ?? renameSync,
    sync: io.sync ?? fsyncSync,
    platform: io.platform ?? process.platform,
    sleep: io.sleep ?? syncSleep,
  };
  mkdirSync(dirname(plan.path), { recursive: true });
  const target = realTarget(plan.path);
  // The diff may have waited on a confirmation, and clients rewrite these files.
  if ((readIfExists(target) ?? "") !== plan.before) {
    throw Object.assign(new Error(`${plan.path} changed since it was read. Run this again.`), {
      code: "client-config-changed",
    });
  }
  const mode = existingMode(target);
  if (mode !== undefined) replaceVia(`${target}.browxai-bak`, readFileSync(target), mode, steps);
  replaceVia(target, plan.after, mode ?? 0o600, steps);
}

/** The file a write to `path` should replace: the path itself, or the end of
 *  its symlink chain. A symlink to nothing is refused. */
function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  // Nothing resolves at `path`. Either there is no file, or a symlink to nothing.
  let dangling = false;
  try {
    dangling = lstatSync(path).isSymbolicLink();
  } catch {
    /* no entry at all */
  }
  if (dangling) throw new Error(`${path} is a symlink to a file that does not exist`);
  return join(realpathSync(dirname(path)), basename(path));
}

function renameWithWindowsRetry(from: string, to: string, io: Required<UserConfigIo>): void {
  if (io.platform !== "win32") {
    io.rename(from, to);
    return;
  }
  let attempt = 0;
  for (;;) {
    try {
      io.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (!code || !WIN32_RENAME_RETRY_CODES.has(code) || attempt >= WIN32_RENAME_RETRIES) {
        throw e;
      }
      attempt++;
      io.sleep(25 * attempt);
    }
  }
}

/** Write `data` to a new temp file next to `path`, then rename it over `path`.
 *  The temp file is removed if anything fails. */
function replaceVia(
  path: string,
  data: string | Buffer,
  mode: number,
  io: Required<UserConfigIo>,
): void {
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeNew(tmp, data, mode, io.sync, io.platform);
    renameWithWindowsRetry(tmp, path, io);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Permission bits of an existing file, or undefined when there is none. */
function existingMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Create `path`, which must not exist yet, with exactly `mode`. */
function writeNew(
  path: string,
  data: string | Buffer,
  mode: number,
  sync: (fd: number) => void,
  platform: NodeJS.Platform,
): void {
  const fd = openSync(path, "wx", mode);
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    // The umask can strip bits from the mode given to open; set it exactly on POSIX.
    // On Windows NTFS, fchmodSync only flips the read-only attribute from synthetic bits.
    if (platform !== "win32") fchmodSync(fd, mode);
    sync(fd);
  } finally {
    closeSync(fd);
  }
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** A unified-style diff with two lines of context. */
export function lineDiff(before: string, after: string, path: string): string {
  const a = before === "" ? [] : before.replace(/\n$/, "").split("\n");
  const b = after.replace(/\n$/, "").split("\n");
  // Longest common subsequence table, filled from the end.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const rows: { tag: " " | "+" | "-"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({ tag: " ", text: a[i]! });
      i++;
      j++;
    } else if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      rows.push({ tag: "+", text: b[j]! });
      j++;
    } else {
      rows.push({ tag: "-", text: a[i]! });
      i++;
    }
  }
  const keep = rows.map((r, k) =>
    r.tag !== " " ? true : rows.slice(Math.max(0, k - 2), k + 3).some((n) => n.tag !== " "),
  );
  const out = [`--- ${before === "" ? "(new file)" : path}`, `+++ ${path}`];
  let gap = false;
  rows.forEach((r, k) => {
    if (!keep[k]) {
      gap = true;
      return;
    }
    if (gap) out.push("  ...");
    gap = false;
    out.push(`${r.tag} ${r.text}`);
  });
  return out.join("\n");
}
