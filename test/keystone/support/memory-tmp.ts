// Temp directories in memory for a keystone that launches many browsers.
//
// Every launch writes a fresh profile, and Firefox and Chromium fsync their
// databases while they do. On a CI box under load those writes queue on the
// disk, so a launch costs seconds that have nothing to do with the test.
//
// /dev/shm is often mounted noexec. A file that writes a program to its temp
// directory and runs it must not use this.

import { accessSync, constants, statfsSync } from "node:fs";

const MEMORY_DIR = "/dev/shm";
/** Less free space than this keeps the disk: a container's default is 64 MB. */
const MIN_FREE_BYTES = 1024 ** 3;

function hasRoom(): boolean {
  try {
    accessSync(MEMORY_DIR, constants.W_OK | constants.X_OK);
    const s = statfsSync(MEMORY_DIR);
    return s.bavail * s.bsize >= MIN_FREE_BYTES;
  } catch {
    return false;
  }
}

/** Point TMPDIR, which `os.tmpdir()`, Playwright and the browsers read, at
 *  memory when the host has room there. Returns a function that undoes it. */
export function useMemoryTmp(): () => void {
  if (!hasRoom()) return () => undefined;
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = MEMORY_DIR;
  return () => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  };
}
