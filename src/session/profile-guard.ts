// Which profile directory a persistent session launches on, and the refusal when
// another live session already has it open.
//
// A persistent session with no explicit `profile` runs on the workspace's default
// profile, whatever its id. One Chrome can hold a profile directory at a time, so
// a second session asking for the same directory gets a named refusal here instead
// of Chrome's own lock error (or a silent hand-off to the first browser).

import { closeSync, lstatSync, openSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join, relative } from "node:path";
import { docsUrl } from "../util/docs-links.js";
import { assertValidProfileName, invalidNameRefusal } from "../util/profile-name.js";
import { resolveWorkspacePath, type Workspace } from "../util/workspace.js";

/** The profile directory for a persistent launch: `<workspace>/profiles/<name>`
 *  for an explicit name, else the workspace default profile. A name that is not
 *  one plain directory name is refused before anything is created, and the
 *  resolved directory must sit directly under `<workspace>/profiles`. */
export function resolveProfileDir(
  workspace: Pick<Workspace, "root" | "sub" | "defaultProfile">,
  profile: string | undefined,
): string {
  if (!profile) return workspace.defaultProfile();
  assertValidProfileName("profile", profile);
  const profilesDir = join(workspace.root, "profiles");
  const dir = resolveWorkspacePath(profilesDir, profile, "open_session");
  if (dir === profilesDir) throw new Error(invalidNameRefusal("profile", profile));
  return workspace.sub(relative(workspace.root, dir));
}

interface LiveSession {
  id: string;
  session: { profileDir?: string };
}

/** The profile directory each session holds, from before its browser launches until
 *  its teardown ends. A session that is starting or closing is not in the registry's
 *  list, and a second launch on its directory would fail in Chrome or join its
 *  browser. */
export class ProfileClaims {
  private readonly holders = new Map<string, string>();

  claim(profileDir: string, id: string): void {
    this.holders.set(profileDir, id);
  }

  /** Free what `id` holds: its launch failed, or it has closed. */
  release(id: string): void {
    for (const [dir, holder] of this.holders) if (holder === id) this.holders.delete(dir);
  }

  /** The holders, in the shape `refuseLiveProfile` reads. */
  list(): readonly LiveSession[] {
    return [...this.holders].map(([profileDir, id]) => ({ id, session: { profileDir } }));
  }
}

/** The message for a launch of `id` on `profileDir` that another live session
 *  holds, or null when no other live session is on that directory. */
export function liveProfileRefusal(
  live: readonly LiveSession[],
  id: string,
  profileDir: string,
  profile: string | undefined,
): string | null {
  const holder = live.find((e) => e.id !== id && e.session.profileDir === profileDir);
  if (!holder) return null;
  const label = profile ? `profile "${profile}"` : "the workspace default profile";
  return (
    `profile-in-use: session "${id}" cannot launch on ${label} (${profileDir}): ` +
    `session "${holder.id}" has it open, and a browser profile can be open in one browser at a time. ` +
    `Pass an explicit \`profile\` name to open_session for "${id}", use mode "incognito", ` +
    `or close_session "${holder.id}" first. See ${docsUrl.troubleshootingProfileInUse}`
  );
}

/** Throws the `profile-in-use` refusal when another live session holds
 *  `profileDir`. Runs in the session factory, before the browser launches. */
export function refuseLiveProfile(
  registry: { list(): readonly LiveSession[] },
  id: string,
  profileDir: string,
  profile: string | undefined,
): void {
  const message = liveProfileRefusal(registry.list(), id, profileDir, profile);
  if (message) throw new Error(message);
}

/** Who holds a profile directory on disk, per the lock files Chrome keeps in it. */
export interface ProfileLock {
  /** Pid of the Chrome that holds the profile, when the lock names one. */
  pid?: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ProfileLockDeps {
  readonly openSync?: (path: string, flags: string) => number;
  readonly closeSync?: (fd: number) => void;
}

/** Codes Windows returns when Chromium holds an exclusive OS lock on `lockfile`. */
const WIN32_LOCKED_CODES: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);

/** The Chrome holding `profileDir` right now, or null. Chrome keeps a
 *  `SingletonLock` symlink (`<host>-<pid>`) in a profile on macOS and Linux and a
 *  `lockfile` on Windows. A symlink naming a dead pid on this host is left over
 *  from a crash and does not count. On Windows, a stale leftover `lockfile`
 *  opens cleanly with `r+`, whereas a live Chromium holds an exclusive lock
 *  (`EBUSY`/`EPERM`/`EACCES`). A lock from another host cannot be checked
 *  and is left to Chrome to judge, so it does not count either. */
export function profileLockHolder(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
  host: string = hostname(),
  deps: ProfileLockDeps = {},
): ProfileLock | null {
  if (platform === "win32") {
    const lockPath = join(profileDir, "lockfile");
    const open = deps.openSync ?? ((p: string, f: string) => openSync(p, f));
    const close = deps.closeSync ?? closeSync;
    try {
      const fd = open(lockPath, "r+");
      close(fd);
      return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && WIN32_LOCKED_CODES.has(code)) return {};
      return null;
    }
  }
  let target: string;
  try {
    const link = join(profileDir, "SingletonLock");
    if (!lstatSync(link).isSymbolicLink()) return null;
    target = readlinkSync(link);
  } catch {
    return null;
  }
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m || m[1] !== host) return null;
  const pid = Number(m[2]);
  return pidAlive(pid) ? { pid } : null;
}

/** Throws a `profile-in-use` refusal when a Chrome outside this server's own
 *  sessions (a `browxai chrome` window, another server) holds `profileDir`. */
export function refuseLockedProfile(profileDir: string, id: string): void {
  const lock = profileLockHolder(profileDir);
  if (!lock) return;
  const who = lock.pid ? `a Chrome (pid ${lock.pid})` : "a Chrome";
  throw new Error(
    `profile-in-use: session "${id}" cannot launch on ${profileDir}: ${who} outside this server ` +
      "has it open (a `browxai chrome start` / `chrome login` window, or another browxai server). " +
      'Quit that Chrome, pass an explicit `profile` name to open_session, or use mode "incognito". See ' +
      docsUrl.troubleshootingProfileInUse,
  );
}

/** The `profile-in-use` refusal for copying `profileDir` to or from a snapshot,
 *  or null when nothing holds it. A claim covers a session that is still
 *  starting or closing, and the disk lock covers a Chrome outside this server. */
export function profileCopyRefusal(
  tool: string,
  claims: { list(): readonly LiveSession[] },
  profileDir: string,
): string | null {
  const claim = claims.list().find((e) => e.session.profileDir === profileDir);
  let who: string;
  if (claim) who = `session "${claim.id}" is starting or closing on it`;
  else {
    const lock = profileLockHolder(profileDir);
    if (!lock) return null;
    who = `${lock.pid ? `a Chrome (pid ${lock.pid})` : "a Chrome"} outside this server has it open`;
  }
  return (
    `profile-in-use: ${tool} cannot copy ${profileDir}: ${who}. ` +
    "Wait for that session, or quit that Chrome (`browxai chrome stop` for one that " +
    `\`chrome start\` launched), then run ${tool} again. See ${docsUrl.troubleshootingProfileInUse}`
  );
}
