// Whether typing `browxai` in a terminal runs this install (RFC 0024 section
// 6.3, the `command.onPath` fact). When it does, `init` writes the short command
// into client entries and the doctor suggests it; when it does not, they keep the
// long form that names this install.
//
// The walk is pure over an injected lookup: `PATH` in order, the first entry that
// holds a `browxai` decides, and it counts only when its real path is one of this
// install's own files (its `cli.js`, the runtime launcher, the app's wrapper).
// A later `browxai` never runs, so it never counts.
//
// Entries a package runner adds for one run (`node_modules/.bin`, the npx cache)
// are skipped: a `browxai` found there is gone in the next terminal. Windows is
// left out, because npm puts a `.cmd` wrapper on `PATH` there whose real path is
// not the install's.

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix } from "node:path";

/** The command name a person types. */
export const SHORT_COMMAND = "browxai";

/** The real path of an executable regular file at `path`, or undefined. */
export type ExecutableLookup = (path: string) => string | undefined;

export interface ShortCommandInput {
  /** The `PATH` value, as the process has it. */
  readonly pathValue: string | undefined;
  readonly platform: NodeJS.Platform;
  /** Real paths that are this install: its `cli.js`, its launcher, its wrapper. */
  readonly own: readonly string[];
  readonly lookup: ExecutableLookup;
}

/** A `PATH` entry a package runner added for the current run only. */
export function isTransientPathEntry(dir: string): boolean {
  return /(?:^|\/)node_modules\/\.bin\/?$/.test(dir) || /\/_npx\//.test(dir);
}

/** True when the first `browxai` on `PATH` is this install. */
export function commandOnPath(input: ShortCommandInput): boolean {
  if (input.platform === "win32" || input.own.length === 0) return false;
  for (const dir of (input.pathValue ?? "").split(":")) {
    if (dir === "" || !isAbsolute(dir) || isTransientPathEntry(dir)) continue;
    const found = input.lookup(posix.join(dir, SHORT_COMMAND));
    if (found !== undefined) return input.own.includes(found);
  }
  return false;
}

/** The real-filesystem lookup: an executable regular file, by its real path. */
export function realExecutable(path: string): string | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    accessSync(path, constants.X_OK);
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** The real paths of the given files, skipping any that are unset or missing. */
export function realPaths(paths: ReadonlyArray<string | undefined>): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (p === undefined) continue;
    try {
      out.push(realpathSync(p));
    } catch {
      /* not there: it cannot be what PATH finds */
    }
  }
  return out;
}
