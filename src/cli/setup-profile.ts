// Safe shell-profile PATH append for `browxai setup` (RFC 0024 section 4).
// Only invoked after an explicit interactive confirmation from the user when
// no safe directory was found on PATH and the fallback `~/.local/bin` link
// was created. Never runs under `--yes`, `--json`, or `CI`, never follows a
// symlink, and never touches a file owned by another user.

import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

/** Choose the user's shell profile path from `$SHELL` and `home`. */
export function shellProfilePath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const shell = basename(env.SHELL?.trim() || "");
  if (shell === "zsh") return join(home, ".zshrc");
  if (shell === "bash") return join(home, ".bashrc");
  return join(home, ".profile");
}

export type ProfileAppendResult =
  | { readonly ok: true; readonly status: "added" | "already-present"; readonly path: string }
  | { readonly ok: false; readonly reason: string; readonly path: string };

/**
 * Append `exportLine` to `profilePath` safely:
 * - refuses symlinks, non-regular files, and files owned by another user;
 * - skips writing if `exportLine` is already present in the file.
 */
export function appendToShellProfile(
  profilePath: string,
  exportLine: string,
  uid: number | undefined = process.getuid?.(),
): ProfileAppendResult {
  const line = exportLine.trim();
  if (!line || /[\r\n]/.test(line)) {
    return { ok: false, reason: "invalid PATH line", path: profilePath };
  }
  let existing = "";
  try {
    const st = lstatSync(profilePath);
    if (st.isSymbolicLink()) {
      return { ok: false, reason: "profile is a symbolic link", path: profilePath };
    }
    if (!st.isFile()) {
      return { ok: false, reason: "profile is not a regular file", path: profilePath };
    }
    if (uid !== undefined && st.uid !== uid) {
      return { ok: false, reason: "profile is owned by another user", path: profilePath };
    }
    existing = readFileSync(profilePath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        reason: e instanceof Error ? e.message : String(e),
        path: profilePath,
      };
    }
  }

  if (existing.split(/\r?\n/).some((l) => l.trim() === line)) {
    return { ok: true, status: "already-present", path: profilePath };
  }

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  try {
    appendFileSync(profilePath, `${prefix}${line}\n`, { mode: 0o600 });
    return { ok: true, status: "added", path: profilePath };
  } catch (e) {
    return {
      ok: false,
      reason: e instanceof Error ? e.message : String(e),
      path: profilePath,
    };
  }
}
