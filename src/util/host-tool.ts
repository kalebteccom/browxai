// Which file a bare tool name such as `adb` starts. On Windows the name is resolved
// here, on absolute PATH entries only, and spawn always gets an absolute path: the
// same rule the credential CLIs, the package managers and the System32 tools follow.

import { existsSync } from "node:fs";
import { findOnWin32Path, windowsSystemToolPath } from "./win32-fs.js";

export interface HostToolDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly exists?: (path: string) => boolean;
}

/** A name with no directory or drive in it. */
const BARE_NAME = /^[A-Za-z0-9_.-]+$/;

/**
 * The command to spawn for `command`. Off Windows, and for a path, it is `command`
 * unchanged. On Windows a bare name becomes the `.exe` in the first absolute PATH
 * directory that has one. With no match it is that name under System32, where it does
 * not exist, so spawn reports `ENOENT` and the caller's "not installed" error applies.
 */
export function hostToolCommand(command: string, deps: HostToolDeps = {}): string {
  if ((deps.platform ?? process.platform) !== "win32" || !BARE_NAME.test(command)) return command;
  const env = deps.env ?? process.env;
  const base = command.replace(/\.exe$/i, "");
  if (base === "" || base === "." || base === "..") return command;
  return (
    findOnWin32Path(base, [".exe"], env, deps.exists ?? existsSync) ??
    windowsSystemToolPath(`${base}.exe`, env)
  );
}
