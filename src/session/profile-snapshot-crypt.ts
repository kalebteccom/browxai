// At-rest encryption for profile snapshots (see util/at-rest.ts).
//
// With a key configured, `profile_snapshot` copies the profile file by file
// and writes each regular file as an at-rest envelope, so no plaintext copy of
// the cookie store ever lands under `profile-snapshots/`. Directories and
// symlinks are copied as they are: names and the tree shape stay visible.
// Each file's purpose string carries its path inside the snapshot, so a file
// moved to another path fails its tag check (the signed tree digest refuses
// that too). `profile_restore` decrypts inside its private staging copy, after
// the digest check and before the swap, so a file that fails its tag leaves
// the profile untouched.

import { lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { renameSyncWithRetry } from "../util/win32-fs.js";
import {
  decryptFileTo,
  encryptFileTo,
  type AtRestKey,
  type AtRestKeyring,
} from "../util/at-rest.js";

/** A path directly in the staging directory `dir` that nothing there uses. A
 *  restore decrypts each file into it, then renames it over the envelope. The
 *  name is short and its own, so a file whose name is as long as the filesystem
 *  allows can be decrypted too. */
function decryptTemp(dir: string): string {
  const taken = new Set(readdirSync(dir));
  let n = 0;
  // cap: ends within `taken.size + 1` steps, one more than the names in use.
  while (taken.has(`.browx-dec-${n}`)) n++;
  return join(dir, `.browx-dec-${n}`);
}

function purposeFor(rel: string): string {
  return `profile-snapshot\0${rel}`;
}

function unsupported(rel: string): Error {
  return new Error(
    `profile snapshot holds an unsupported entry: "${rel}" is not a file, directory or symlink. Remove it from the profile and try again.`,
  );
}

function tooMany(limit: number): Error {
  return new Error(
    `profile snapshot has too many entries (limit ${limit}). Remove files from the profile and try again.`,
  );
}

/** Copy the profile `src` into the new snapshot directory `dest`, encrypting
 *  every regular file with `key`. `dest` must not exist. `skipTop`, a name
 *  directly under `src`, is not copied (a plaintext snapshot's manifest). */
export function copyTreeEncrypted(
  key: AtRestKey,
  src: string,
  dest: string,
  maxEntries: number,
  skipTop?: string,
): void {
  let count = 0;
  // `profile-snapshots/` itself, on the first snapshot; workspace.root-rooted
  // like `dest`. A directory created here is owner-only.
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const walk = (rel: string): void => {
    // `dest` is `<workspace.root>/profile-snapshots/<name>`, workspace-rooted
    // by construction (profile-snapshot.ts `snapshotDir`).
    const to = rel ? join(dest, rel) : dest;
    mkdirSync(to, { mode: lstatSync(rel ? join(src, rel) : src).mode & 0o777 });
    // cap: `count` stops the walk at `maxEntries` entries.
    for (const name of readdirSync(rel ? join(src, rel) : src).sort()) {
      if (++count > maxEntries) throw tooMany(maxEntries);
      const r = rel ? `${rel}/${name}` : name;
      if (r === skipTop) continue;
      const st = lstatSync(join(src, r));
      if (st.isSymbolicLink()) symlinkSync(readlinkSync(join(src, r)), join(dest, r));
      else if (st.isDirectory()) walk(r);
      else if (st.isFile())
        encryptFileTo(key, join(src, r), join(dest, r), purposeFor(r), st.mode & 0o777);
      else throw unsupported(r);
    }
  };
  walk("");
}

/** Decrypt every regular file under `dir` (a restore's staging copy) in
 *  place. Throws `AtRestError` on the first file that is not an envelope this
 *  keyring opens; the caller removes the whole staging directory. */
export function decryptTreeInPlace(
  keyring: AtRestKeyring | null,
  dir: string,
  snapshot: string,
): void {
  const tmp = decryptTemp(dir);
  const walk = (rel: string): void => {
    // cap: the staging copy matched the signed digest, whose walk is bounded
    // by the snapshot entry limit.
    for (const name of readdirSync(rel ? join(dir, rel) : dir).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const p = join(dir, r);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) {
        decryptFileTo(keyring, p, tmp, purposeFor(r), {
          label: `profile snapshot "${snapshot}" file "${r}"`,
          mode: st.mode & 0o777,
        });
        renameSyncWithRetry(tmp, p);
      }
    }
  };
  walk("");
}
