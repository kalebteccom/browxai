// BROWX_WORKSPACE resolution + subpath helpers. The no-trace contract lives
// or dies here: every write path browxai produces is rooted at this dir,
// never at cwd. Resolved once at startup.

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep, win32 } from "node:path";
import { log } from "./logging.js";
import { atRestKeyFileList } from "./at-rest-keys.js";
import { isInRootRestoreStaging } from "./restore-staging.js";
import { setupDirectory } from "./setup-dir.js";
import {
  expandTilde,
  foldAsciiCase,
  getEnvValue,
  isSameOrWithinPath,
  windowsSystemToolPath,
} from "./win32-fs.js";

const DEFAULT_WORKSPACE = join(homedir(), ".browxai");

/** How a message names a file in the workspace without printing an absolute
 *  home path: `~/.browxai/<name>` for the default workspace, else
 *  `$BROWX_WORKSPACE/<name>`. */
export function workspaceFileLabel(
  root: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const same =
    platform === "darwin" || platform === "win32"
      ? resolve(root).toLowerCase() === DEFAULT_WORKSPACE.toLowerCase()
      : resolve(root) === DEFAULT_WORKSPACE;
  return same ? `~/.browxai/${name}` : `$BROWX_WORKSPACE/${name}`;
}

export interface Workspace {
  /** Absolute path to the workspace root. */
  readonly root: string;
  /** Subdir helper — `workspace.sub("profile")` → `<root>/profile`, created if missing. */
  sub(name: string): string;
  /** The default session's persistent profile directory: `BROWX_DEFAULT_PROFILE`
   *  when set (validated, created 0700), else `<root>/profile`. */
  defaultProfile(): string;
}

const ICACLS_TIMEOUT_MS = 5_000;

/** True when `dir` sits inside `%USERPROFILE%` (falling back to `home`) or
 *  `%LOCALAPPDATA%` on Windows, where NTFS inherits a user-private ACL. */
function isUnderPrivateWin32Root(
  dir: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const userProfile = getEnvValue(env, "USERPROFILE", "win32")?.trim() || home;
  const localAppData = getEnvValue(env, "LOCALAPPDATA", "win32")?.trim();
  const roots = [userProfile, localAppData].filter((r): r is string => Boolean(r));
  return roots.some((root) => isSameOrWithinPath(dir, resolve(root), "win32"));
}

type ExecIcaclsFn = (
  file: string,
  args: readonly string[],
  opts: { stdio: "ignore"; timeout: number; windowsHide: true },
) => unknown;

type ExecWhoamiFn = (
  file: string,
  args: readonly string[],
  opts: { encoding: "utf8"; timeout: number; windowsHide: true },
) => string;

/** A Windows security identifier as `whoami /user` prints it. */
const WIN32_SID_RE = /^S-1-\d+(?:-\d+)+$/;

/** The SID in `whoami.exe /user /fo csv /nh` output
 *  (`"DOMAIN\user","S-1-5-21-..."`), or undefined when there is none. */
export function parseWhoamiUserSid(out: string): string | undefined {
  const line = out.split(/\r?\n/).find((l) => l.trim().length > 0);
  const fields = line?.match(/"([^"]*)"/g)?.map((f) => f.slice(1, -1).trim());
  const sid = fields?.[fields.length - 1];
  return sid !== undefined && WIN32_SID_RE.test(sid) ? sid : undefined;
}

/** The current user's SID, read from System32 `whoami.exe`. The SID comes from
 *  the process token, so an edited `USERNAME` or `USERDOMAIN` cannot redirect
 *  the grant. Undefined when `whoami.exe` fails or prints no SID. */
export function currentWin32UserSid(
  env: Readonly<Record<string, string | undefined>> = process.env,
  exec: ExecWhoamiFn = (file, args, opts) => execFileSync(file, [...args], opts),
): string | undefined {
  try {
    const out = exec(windowsSystemToolPath("whoami.exe", env), ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      timeout: ICACLS_TIMEOUT_MS,
      windowsHide: true,
    });
    return parseWhoamiUserSid(out);
  } catch {
    return undefined;
  }
}

/** Restrict a newly created Windows directory outside `%USERPROFILE%` and
 *  `%LOCALAPPDATA%` to the current user's SID with System32 `icacls.exe`. Best
 *  effort: when the SID cannot be read, `icacls` does not run at all (removing
 *  inheritance without a grant would lock the user out), and when either step
 *  fails the start continues with a warning that gives the command to run. */
function restrictWin32PrivateDir(
  label: string,
  dir: string,
  env: Readonly<Record<string, string | undefined>>,
  warn: (message: string) => void,
  execIcacls: ExecIcaclsFn,
  userSid: () => string | undefined,
): void {
  const sid = userSid();
  if (sid !== undefined) {
    const icaclsPath = windowsSystemToolPath("icacls.exe", env);
    try {
      execIcacls(icaclsPath, [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], {
        stdio: "ignore",
        timeout: ICACLS_TIMEOUT_MS,
        windowsHide: true,
      });
      return;
    } catch {
      /* fall through to the warning */
    }
  }
  warn(
    `${label} ${dir} is outside %USERPROFILE% and %LOCALAPPDATA% and browxai could not ` +
      `restrict its Windows ACL to your user. Browser profiles hold cookies and saved logins. ` +
      `Run icacls "${dir}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`,
  );
}

/** Warn that an existing Windows directory outside the user's profile folders
 *  keeps whatever ACL it has. browxai does not change the ACL of a directory it
 *  did not create. */
function warnExistingWin32Dir(label: string, dir: string, warn: (message: string) => void): void {
  warn(
    `${label} ${dir} is outside %USERPROFILE% and %LOCALAPPDATA% on Windows and browxai ` +
      `left its ACL as it is. Browser profiles hold cookies and saved logins, so check that ` +
      `only your user can read it, for example with icacls "${dir}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`,
  );
}

/** Workspace directories already warned about in this process. */
const warnedWin32Workspaces = new Set<string>();

export interface WorkspaceDeps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly warn?: (message: string) => void;
  readonly execFileSync?: ExecIcaclsFn;
  readonly userSid?: () => string | undefined;
}

export function resolveWorkspace(
  env: NodeJS.ProcessEnv = process.env,
  deps: WorkspaceDeps = {},
): Workspace {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const warn = deps.warn ?? ((message: string) => log.warn(message));
  const raw = env.BROWX_WORKSPACE?.trim();
  const root = raw ? resolve(expandTilde(raw, home, platform)) : DEFAULT_WORKSPACE;
  const outsideUserRoots = platform === "win32" && !isUnderPrivateWin32Root(root, home, env);
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true });
    if (outsideUserRoots) {
      restrictWin32PrivateDir(
        "BROWX_WORKSPACE",
        root,
        env,
        warn,
        deps.execFileSync ?? ((file, args, opts) => execFileSync(file, [...args], opts)),
        deps.userSid ?? (() => currentWin32UserSid(env)),
      );
    }
  } else if (outsideUserRoots && !warnedWin32Workspaces.has(root)) {
    warnedWin32Workspaces.add(root);
    warnExistingWin32Dir("BROWX_WORKSPACE", root, warn);
  }
  const sub = (name: string): string => {
    const p = join(root, name);
    if (!existsSync(p)) mkdirSync(p, { recursive: true });
    return p;
  };
  return {
    root,
    sub,
    defaultProfile: () => resolveDefaultProfileDir(env) ?? sub("profile"),
  };
}

/**
 * `BROWX_DEFAULT_PROFILE=<dir>`: the persistent profile directory the default
 * session launches on, for an embedder that keeps browser profiles outside the
 * workspace. Operator-set, like `BROWX_WORKSPACE`, so it may sit anywhere; the
 * checks stop a typo or a planted link from pointing a browser profile, which
 * holds cookies and saved logins, somewhere unintended.
 *
 * Refuses a relative path, the filesystem root, the home directory itself, a
 * symlink, a non-directory, and a directory owned by another user. Creates a
 * missing directory with mode 0700. Warns (does not refuse) when an existing
 * directory is readable by group or others. Returns undefined when unset.
 */
export interface DefaultProfileDeps {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly getuid?: () => number | undefined;
  readonly openSync?: typeof openSync;
  readonly fchmodSync?: typeof fchmodSync;
  readonly closeSync?: typeof closeSync;
  readonly execFileSync?: ExecIcaclsFn;
  readonly userSid?: () => string | undefined;
  readonly warn?: (message: string) => void;
}

export function resolveDefaultProfileDir(
  env: NodeJS.ProcessEnv = process.env,
  deps: DefaultProfileDeps = {},
): string | undefined {
  const raw = env.BROWX_DEFAULT_PROFILE?.trim();
  if (!raw) return undefined;
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const getuid = deps.getuid ?? (() => process.getuid?.());
  const open = deps.openSync ?? openSync;
  const fchmod = deps.fchmodSync ?? fchmodSync;
  const close = deps.closeSync ?? closeSync;
  const execIcacls: ExecIcaclsFn =
    deps.execFileSync ?? ((file, args, opts) => execFileSync(file, [...args], opts));
  const warn = deps.warn ?? ((message: string) => log.warn(message));
  const userSid = deps.userSid ?? (() => currentWin32UserSid(env));
  const fail = (why: string): never => {
    throw new Error(`BROWX_DEFAULT_PROFILE: ${why} (got "${raw}")`);
  };
  if (raw.includes("\0")) fail("contains a NUL byte");
  const expanded = expandTilde(raw, home, platform);
  const abs = isAbsolute(expanded) || (platform === "win32" && win32.isAbsolute(expanded));
  if (!abs) fail("must be an absolute path or start with ~/");
  const dir = resolve(expanded);
  if (dir === parse(dir).root) fail("cannot be the filesystem root; name a subdirectory");
  if (
    platform === "win32"
      ? foldAsciiCase(dir) === foldAsciiCase(resolve(home))
      : dir === resolve(home)
  )
    fail("cannot be the home directory itself; name a subdirectory");
  if (existsSync(dir) || isDanglingLink(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) fail("is a symlink; point it at the real directory");
    if (!st.isDirectory()) fail("exists and is not a directory");
    const uid = getuid();
    if (uid !== undefined && st.uid !== uid) fail("is owned by another user");
    // POSIX mode-bit checks do not apply on Windows: Node synthesizes 0o777
    // for every writable directory on NTFS. Warn when an existing Windows
    // profile sits outside user-private roots (%USERPROFILE% / %LOCALAPPDATA%).
    if (platform === "win32") {
      if (!isUnderPrivateWin32Root(dir, home, env)) {
        warnExistingWin32Dir("BROWX_DEFAULT_PROFILE", dir, warn);
      }
    } else if ((st.mode & 0o077) !== 0) {
      warn(
        `BROWX_DEFAULT_PROFILE ${dir} is accessible to group or others ` +
          `(mode ${(st.mode & 0o777).toString(8)}); a browser profile holds cookies and saved logins, chmod 700 it`,
      );
    }
    return dir;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Something could have swapped the path between the existence check and the
  // mkdir. Check again, then chmod through a descriptor opened with O_NOFOLLOW,
  // so the mode lands on the directory we checked and never on a link target.
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) fail("became a symlink while it was being created");
  if (!st.isDirectory()) fail("is not a directory after creation");
  const uid = getuid();
  if (uid !== undefined && st.uid !== uid) fail("is owned by another user after creation");
  // Opening a directory with openSync + fchmodSync fails with EISDIR/EACCES on
  // Windows; POSIX hosts tighten mode bits through the checked descriptor, and
  // Windows restricts ACLs via System32 icacls.exe when outside user-private roots.
  if (platform === "win32") {
    if (!isUnderPrivateWin32Root(dir, home, env)) {
      restrictWin32PrivateDir("BROWX_DEFAULT_PROFILE", dir, env, warn, execIcacls, userSid);
    }
  } else {
    const fd = open(
      dir,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0),
    );
    try {
      fchmod(fd, 0o700);
    } finally {
      close(fd);
    }
  }
  return dir;
}

function isDanglingLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// ---- workspace path / name validators -------------------------------------
//
// The path-under-root chokepoint. Kept here, beside the root resolver, so the
// whole no-trace contract lives in one leaf module that the rest of the tree
// (including `src/util/*`) can depend on inward — no util-to-session edge.

/** Names for named-states + similar file-naming use. No path separators,
 *  no leading dots, no `..`. Same posture as `profile-snapshot.ts`. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** True when `name` is a safe single path segment (no separators, no `..`,
 *  no leading-dot specials). The non-throwing sibling of `assertSafeName`,
 *  for filtering directory listings. */
export function isSafeName(name: string): boolean {
  return Boolean(name) && SAFE_NAME.test(name) && name !== "." && name !== "..";
}

export function assertSafeName(kind: string, name: string): void {
  if (!isSafeName(name)) {
    throw new Error(
      `${kind} "${name}" is an invalid name. Use only letters, digits, '.', '_' and '-', ` +
        `with no path separators and no ".."`,
    );
  }
}

/** Resolve a workspace-rooted path. Rejects any path that escapes the root
 *  (`..` segments, absolute paths pointing outside, etc.). Mirrors the
 *  `upload_file` contract. */
export function resolveWorkspacePath(
  workspaceRoot: string,
  p: string,
  tool: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalizedRoot = resolve(workspaceRoot);
  const resolved = resolve(normalizedRoot, p);
  if (!isSameOrWithinPath(resolved, normalizedRoot, platform)) {
    throw new Error(
      `${tool}: \`path\` must resolve inside $BROWX_WORKSPACE, got "${p}". ` +
        `Use a path relative to the workspace root.`,
    );
  }
  return resolved;
}

// ---- protected workspace paths -------------------------------------------
//
// Some files under the workspace are the operator's, not the agent's: the
// config store, the plugin declaration and install tree, and the browser
// profiles and their snapshots. A tool that writes an agent-chosen path (`pdf_save`, `dom_export`,
// `asset_export`, a heap snapshot, …) must never land on one. Overwriting
// `config.json` would reset the operator's saved narrowing, and writing
// `plugins.json` would declare code to load at the next start.

const PROTECTED_FILES = [
  "config.json",
  "plugins.json",
  "plugins-lock.json",
  // The PID `browxai chrome stop` signals (cli/chrome.ts).
  "chrome.pid",
  // The profile directory `start` records beside it, which `stop` checks.
  "chrome.profile",
  // The debugging port `start` records beside it, which `status` probes.
  "chrome.port",
  // The key profile_snapshot MACs its manifests with (session/profile-snapshot.ts).
  ".browx-snapshot-key",
  // The Browxai.app settings file the launcher turns into the daemon's
  // environment, its capability ceiling among it. It lives in the app's support
  // directory, outside the default workspace; this covers a workspace pointed
  // at that directory.
  "daemon-settings.json",
  // The launcher's diagnostic effective settings snapshot (RFC 0023 section 2.5),
  // written beside daemon-settings.json. The daemon never reads it and no tool
  // path may write or overwrite it.
  "daemon-effective.json",
  // The Browxai.app desktop app last-used usage file, beside daemon-settings.json.
  "desktop-app-usage.json",
];

/** Infixes of the sibling files a safe writer creates for a protected file:
 *  `<file>.browxai-bak-<stamp>` (the Browxai.app writer's backups, the newest
 *  three kept) and `.<file>.browxai-tmp-<hex>` (the temp file of the app's writer
 *  and of `editConfigFile`). A backup holds what the file held; a temp file is
 *  renamed over the file, so writing either would reach the file itself. */
const PROTECTED_COPY_INFIXES = [".browxai-bak-", ".browxai-tmp-"];

/** The protected file whose backup or temp copy `name` is named as, or null.
 *  `name` is a lowercased base name. Matched by prefix, so every stamp and
 *  random suffix is covered, and a name the writers never create but that
 *  starts the same way is refused too. */
export function protectedFileCopy(name: string): string | null {
  for (const f of PROTECTED_FILES) {
    for (const infix of PROTECTED_COPY_INFIXES) {
      const stem = f.toLowerCase() + infix;
      if (name.startsWith(stem) || name.startsWith("." + stem)) return f;
    }
  }
  return null;
}
// `profile-snapshots` is restored over a profile. `browxai chrome start` now runs
// on `profile` or `profiles/<name>`; `chrome-profile` is where releases before
// 0.13.0 put it, and workspaces that still hold one keep it protected.
// `extensions` is where `extensions_install` loads unpacked extensions from, so
// only the operator puts code there. `.auth-states` holds the saved cookie and
// login slots `auth_save` writes; a tool that could overwrite one could plant a
// session the next `auth_load` restores. `.artifacts` holds what `artifact_save`
// stored, which another tool's output must not replace. `auth_save` and
// `artifact_save` write on fixed paths and do not go through this list.
const PROTECTED_DIRS = [
  "plugins",
  "profile",
  "profiles",
  "profile-snapshots",
  "chrome-profile",
  "extensions",
  ".auth-states",
  ".artifacts",
];

/** Hops `realish` follows through dangling links before it stops. */
const MAX_DANGLING_HOPS = 8;

/** `p` with its longest existing ancestor replaced by that ancestor's real
 *  path, so a symlink inside the workspace cannot route around the check. A
 *  path that does not exist yet is checked through its parent. A dangling
 *  link is followed to where it points, because creating the file creates it
 *  there. */
function realish(p: string, hops = 0): string {
  let head = p;
  const tail: string[] = [];
  // cap: one step per path segment; `dirname` reaches the root and returns.
  while (!existsSync(head)) {
    if (hops < MAX_DANGLING_HOPS && isDanglingLink(head)) {
      return join(realish(resolve(dirname(head), readlinkSync(head)), hops + 1), ...tail);
    }
    const parent = dirname(head);
    if (parent === head) return p;
    tail.unshift(basename(head));
    head = parent;
  }
  try {
    return join(realpathSync(head), ...tail);
  } catch {
    return p;
  }
}

/** Case-insensitive comparison where the default filesystem folds case. */
const foldCase = (p: string): string =>
  process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;

/** True when the real path of `abs` stays inside the real path of `workspaceRoot`
 *  (or of any other directory passed as the root). */
export function staysInsideRealRoot(workspaceRoot: string, abs: string): boolean {
  const root = foldCase(realish(resolve(workspaceRoot)));
  const target = foldCase(realish(resolve(abs)));
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Directories whose contents the agent may not READ through a path-taking
 *  tool either: browser profiles hold cookie stores and saved logins, and a
 *  snapshot is a profile. `.auth-states` holds saved cookies and tokens, and
 *  `.artifacts` holds whatever a session stored there. Their own tools
 *  (`auth_load`, `artifact_get`) read them on fixed paths and do not go through
 *  this list. (`plugins/` is readable; it is code, not secrets.) */
const READ_PROTECTED_DIRS = [
  "profile",
  "profiles",
  "profile-snapshots",
  "chrome-profile",
  ".auth-states",
  ".artifacts",
];

/** The first of `dirs` (workspace-relative) that `abs` is or sits in, compared
 *  through real paths and case-insensitively where the filesystem folds case,
 *  or null. */
export function workspaceDirContaining(
  workspaceRoot: string,
  abs: string,
  dirs: readonly string[],
): string | null {
  const root = foldCase(realish(resolve(workspaceRoot)));
  const target = foldCase(realish(resolve(abs)));
  for (const d of dirs) {
    const dir = join(root, foldCase(d));
    if (target === dir || target.startsWith(dir + sep)) return d;
  }
  return null;
}

/** What protected operator path `abs` is or sits in, or null. Compares
 *  case-insensitively, because the default macOS filesystem is. */
function protectedHit(
  workspaceRoot: string,
  abs: string,
  dirs: readonly string[],
  env: NodeJS.ProcessEnv,
): string | null {
  const rootReal = realish(resolve(workspaceRoot)).toLowerCase();
  const target = realish(resolve(abs)).toLowerCase();
  const under = (dir: string) => target === dir || target.startsWith(dir + sep);
  for (const f of PROTECTED_FILES) if (target === join(rootReal, f)) return `the workspace ${f}`;
  if (dirname(target) === rootReal) {
    const copy = protectedFileCopy(basename(target));
    if (copy) return `a backup or temp copy of the workspace ${copy}`;
  }
  for (const d of dirs) if (under(join(rootReal, d))) return `under the workspace ${d}/`;
  if (isInRootRestoreStaging(rootReal, target)) return "a profile_restore staging directory";
  const dp = env.BROWX_DEFAULT_PROFILE?.trim();
  if (dp) {
    const expanded = expandTilde(dp, homedir());
    if (isAbsolute(expanded) && under(realish(resolve(expanded)).toLowerCase()))
      return "under BROWX_DEFAULT_PROFILE";
  }
  // The at-rest key belongs outside the workspace; this covers one put inside.
  const keyFiles = atRestKeyFileList(env).map((k) => realish(resolve(k)).toLowerCase());
  if (keyFiles.includes(target)) return "the at-rest key file";
  // The setup record's directory is outside every workspace by design; this
  // covers a workspace set to it, to a parent of it, or to the home directory.
  const setupDir = setupDirectory({ platform: process.platform, env, home: homedir() });
  if (under(realish(resolve(setupDir)).toLowerCase())) return "in the browxai setup folder";
  return null;
}

/** Throws when the real path of `abs` leaves the workspace. The real path is
 *  the deepest existing ancestor's, so a link inside the workspace that points
 *  elsewhere is refused, and a file that does not exist yet is checked through
 *  its parent. For writers whose target is already fixed by the server (a
 *  per-session storage dir) and so have no protected-path rule to apply. */
export function assertWriteStaysInside(workspaceRoot: string, abs: string, tool: string): void {
  if (!staysInsideRealRoot(workspaceRoot, abs))
    throw new Error(
      `${tool}: refusing to write "${abs}": it resolves through a link to a path outside ` +
        "$BROWX_WORKSPACE. Pick a path that stays inside the workspace.",
    );
}

/** Throws when `abs` is, or is inside, a protected operator path, or when its
 *  real path leaves the workspace (see `assertWriteStaysInside`). */
export function assertWritableWorkspacePath(
  workspaceRoot: string,
  abs: string,
  tool: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  assertWriteStaysInside(workspaceRoot, abs, tool);
  const hit = protectedHit(workspaceRoot, abs, PROTECTED_DIRS, env);
  if (hit)
    throw new Error(
      `${tool}: refusing to write "${abs}": it is ${hit}, which only the operator changes. ` +
        "Pick another workspace path.",
    );
}

/** Throws when `abs` is an operator file or inside a browser profile, for a
 *  tool that READS an agent-chosen path (`upload_file` would otherwise hand the
 *  snapshot key or a cookie store to the page, and so to the agent). Also
 *  throws when the real path leaves the workspace: a symlink inside it (a
 *  `file:` plugin install under `plugins/node_modules`, say) must not open a
 *  file outside it. */
export function assertReadableWorkspacePath(
  workspaceRoot: string,
  abs: string,
  tool: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!staysInsideRealRoot(workspaceRoot, abs))
    throw new Error(
      `${tool}: refusing to read "${abs}": it resolves through a link to a path outside ` +
        "$BROWX_WORKSPACE. Copy the file into the workspace instead.",
    );
  const hit = protectedHit(workspaceRoot, abs, READ_PROTECTED_DIRS, env);
  if (hit)
    throw new Error(
      `${tool}: refusing to read "${abs}": it is ${hit}, which tools do not read. ` +
        "Pick another workspace path.",
    );
}

/** `resolveWorkspacePath` for a path the caller is about to READ. */
export function resolveWorkspaceReadPath(workspaceRoot: string, p: string, tool: string): string {
  const resolved = resolveWorkspacePath(workspaceRoot, p, tool);
  assertReadableWorkspacePath(workspaceRoot, resolved, tool);
  return resolved;
}

/** `resolveWorkspacePath` for a path the caller is about to WRITE. */
export function resolveWorkspaceWritePath(workspaceRoot: string, p: string, tool: string): string {
  const resolved = resolveWorkspacePath(workspaceRoot, p, tool);
  assertWritableWorkspacePath(workspaceRoot, resolved, tool);
  return resolved;
}
