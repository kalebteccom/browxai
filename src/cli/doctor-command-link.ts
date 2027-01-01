// Probe `PATH` entries into `CommandLinkInput` so `browxai doctor --fix`
// can run the pure `decideCommandLink` rule and descriptor-checked
// `writeCommandLink` writer (RFC 0024 section 9).

import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import {
  decideCommandLink,
  isBrowxaiLinkTarget,
  linuxTarballInstallDirs,
  type CommandAtEntry,
  type CommandLinkInput,
  type CommandLinkOutcome,
  type DirOwner,
  type LinkTargetKind,
  type PathEntryFacts,
} from "../setup/command-link.js";
import {
  COMMAND_NAME,
  writeCommandLink,
  type CommandLinkWriteResult,
} from "../setup/command-link-write.js";

const S_ISVTX = 0o1000;
const HOMEBREW_BINS = new Set(["/opt/homebrew/bin", "/usr/local/bin"]);

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function ownerOf(st: Stats, me: number): DirOwner {
  if (st.uid === me) return "user";
  if (st.uid === 0) return "root";
  return "other";
}

function ancestorWritableByOther(resolvedDir: string, me: number): boolean {
  let current = dirname(resolvedDir);
  let child: Stats;
  try {
    child = statSync(resolvedDir);
  } catch {
    return true;
  }
  const ownedByMeOrRoot = (uid: number): boolean => uid === me || uid === 0;
  for (;;) {
    let st: Stats;
    try {
      st = statSync(current);
    } catch {
      return true;
    }
    if (!ownedByMeOrRoot(st.uid)) return true;
    if ((st.mode & 0o022) !== 0) {
      const stickyOk = (st.mode & S_ISVTX) !== 0 && ownedByMeOrRoot(child.uid);
      if (!stickyOk) return true;
    }
    const parent = dirname(current);
    if (parent === current || current === parse(current).root) return false;
    child = st;
    current = parent;
  }
}

function canWriteDir(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function probeCommandAt(
  dir: string,
  ownRealPaths: readonly string[],
  runtimeDirs: readonly string[],
  installDirs: readonly string[],
): CommandAtEntry {
  const full = join(dir, COMMAND_NAME);
  let st: Stats;
  try {
    st = lstatSync(full);
  } catch {
    return { kind: "none" };
  }
  if (!st.isSymbolicLink()) return { kind: "file" };
  const raw = readlinkSync(full);
  const absTarget = isAbsolute(raw) ? raw : resolve(dir, raw);
  let targetExists = false;
  let targetReal = absTarget;
  try {
    statSync(full);
    targetExists = true;
    targetReal = realpathSync(full);
  } catch {
    targetExists = false;
  }
  let targetKind: LinkTargetKind;
  if (ownRealPaths.includes(targetReal) || ownRealPaths.includes(absTarget)) {
    targetKind = "this";
  } else if (isBrowxaiLinkTarget(absTarget, [...runtimeDirs], installDirs)) {
    targetKind = "browxai";
  } else {
    targetKind = "foreign";
  }
  return { kind: "link", target: absTarget, targetExists, targetKind };
}

function probeOneEntry(
  entry: string,
  me: number,
  ownRealPaths: readonly string[],
  runtimeDirs: readonly string[],
  installDirs: readonly string[],
): PathEntryFacts {
  if (entry === "" || !entry.startsWith("/")) {
    return {
      entry,
      exists: false,
      isDirectory: false,
      resolved: entry,
      owner: "other",
      mode: 0,
      writable: false,
      ancestorWritableByOther: false,
      homebrewBin: false,
      command: { kind: "none" },
    };
  }
  let st: Stats;
  try {
    st = statSync(entry);
  } catch {
    return {
      entry,
      exists: false,
      isDirectory: false,
      resolved: entry,
      owner: "other",
      mode: 0,
      writable: false,
      ancestorWritableByOther: false,
      homebrewBin: HOMEBREW_BINS.has(entry),
      command: { kind: "none" },
    };
  }
  if (!st.isDirectory()) {
    return {
      entry,
      exists: true,
      isDirectory: false,
      resolved: realOr(entry),
      owner: ownerOf(st, me),
      mode: st.mode & 0o777,
      writable: false,
      ancestorWritableByOther: false,
      homebrewBin: false,
      command: { kind: "none" },
    };
  }
  const resolved = realOr(entry);
  return {
    entry,
    exists: true,
    isDirectory: true,
    resolved,
    owner: ownerOf(st, me),
    mode: st.mode & 0o777,
    writable: canWriteDir(resolved),
    ancestorWritableByOther: ancestorWritableByOther(resolved, me),
    homebrewBin: HOMEBREW_BINS.has(resolved) || HOMEBREW_BINS.has(entry),
    command: probeCommandAt(resolved, ownRealPaths, runtimeDirs, installDirs),
  };
}

export interface CommandLinkProbeParams {
  readonly pathValue: string | undefined;
  readonly home: string;
  readonly ownRealPaths: readonly string[];
  readonly workspace?: string;
  readonly bundle?: string;
  readonly caskManaged?: boolean;
  readonly runtimeDirs?: readonly string[];
  /** Linux release tarball install directories. Default: the one the installer
   *  uses for this user (`$XDG_DATA_HOME/browxai` or `<home>/.local/share/browxai`). */
  readonly installDirs?: readonly string[];
}

/** Probe PATH and run `decideCommandLink`. */
export function evaluateCommandLink(params: CommandLinkProbeParams): CommandLinkOutcome {
  const me = process.getuid?.() ?? -1;
  const rawEntries = (params.pathValue ?? "").split(":");
  const runtimeDirs = params.runtimeDirs ?? [];
  const installDirs = params.installDirs ?? linuxTarballInstallDirs(process.env, params.home);
  const input: CommandLinkInput = {
    entries: rawEntries.map((e) =>
      probeOneEntry(e, me, params.ownRealPaths, runtimeDirs, installDirs),
    ),
    home: realOr(params.home),
    ...(params.workspace ? { workspace: realOr(params.workspace) } : {}),
    ...(params.bundle ? { bundle: realOr(params.bundle) } : {}),
    caskManaged: params.caskManaged ?? false,
  };
  return decideCommandLink(input);
}

/** Ensure `~/.local/bin` exists (0755) without following symlinks before writing
 *  the fallback command link. */
export function writeFallbackCommandLink(
  fallbackDir: string,
  target: string,
  runtimeDirs?: string[],
): CommandLinkWriteResult {
  const path = join(fallbackDir, COMMAND_NAME);
  if (!isAbsolute(fallbackDir) || resolve(fallbackDir) !== fallbackDir || !isAbsolute(target)) {
    return { ok: false, refusal: "relative-path", path };
  }
  const chain: string[] = [];
  for (let p = fallbackDir; ; p = dirname(p)) {
    chain.unshift(p);
    if (p === dirname(p)) break;
  }
  const refusalForStatError = (err: unknown): CommandLinkWriteResult | undefined => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") return { ok: false, refusal: "not-directory", path };
    if (code === "ELOOP") return { ok: false, refusal: "symlink-in-path", path };
    if (code === "EACCES" || code === "EPERM") return { ok: false, refusal: "not-writable", path };
    return undefined;
  };
  for (const p of chain) {
    let st: Stats;
    try {
      st = lstatSync(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        try {
          mkdirSync(p, { mode: 0o755 });
          continue;
        } catch (mkErr) {
          const mkCode = (mkErr as NodeJS.ErrnoException).code;
          if (mkCode === "EACCES" || mkCode === "EPERM") {
            return { ok: false, refusal: "not-writable", path };
          }
          if (mkCode !== "EEXIST") throw mkErr;
          try {
            st = lstatSync(p);
          } catch (reErr) {
            const refused = refusalForStatError(reErr);
            if (refused) return refused;
            throw reErr;
          }
        }
      } else {
        const refused = refusalForStatError(e);
        if (refused) return refused;
        throw e;
      }
    }
    if (st.isSymbolicLink()) return { ok: false, refusal: "symlink-in-path", path };
    if (!st.isDirectory()) return { ok: false, refusal: "not-directory", path };
  }
  return writeCommandLink({ dir: fallbackDir, target, runtimeDirs });
}
