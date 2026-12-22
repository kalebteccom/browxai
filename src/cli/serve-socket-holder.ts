// Which process has a Unix socket open, for the one case a connection cannot tell. On
// macOS a listener whose backlog is full (a suspended daemon, once 128 connections
// wait) refuses the next one with ECONNREFUSED, the same answer as a socket nobody
// listens on. Linux answers EAGAIN there, so it needs no second look.

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const LSOF = "/usr/sbin/lsof";
const LSOF_TIMEOUT_MS = 5_000;

/** The pid of a process holding the socket at `path` open, or undefined when `lsof`
 *  names none, cannot be run or takes too long. Always undefined off macOS.
 *
 *  `lsof` matches the path the socket was bound with, so the path is also tried with
 *  its directory resolved. It sees this user's processes only. */
export function socketHolder(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
  if (platform !== "darwin") return Promise.resolve(undefined);
  const names = new Set([path]);
  try {
    names.add(join(realpathSync(dirname(path)), basename(path)));
  } catch {
    /* the directory is gone, and the socket with it */
  }
  return new Promise((resolve) => {
    execFile(
      LSOF,
      ["-nP", "-t", "--", ...names],
      { timeout: LSOF_TIMEOUT_MS, encoding: "utf8" },
      // lsof exits 1 when any one name has no holder, so its output decides.
      (_err, stdout) => {
        const pid = Number.parseInt(stdout, 10);
        resolve(Number.isInteger(pid) && pid > 0 ? pid : undefined);
      },
    );
  });
}
