// Safe shell-profile PATH append for `browxai setup` (RFC 0024 section 4).
// Only invoked after an explicit interactive confirmation from the user when
// no safe directory was found on PATH and the fallback `~/.local/bin` link
// was created. Never runs under `--yes`, `--json`, or `CI`, opens the target
// once with `O_NOFOLLOW`, checks type and owner on the open descriptor, and
// appends directly to that descriptor (zero path-based TOCTOU race).

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";

const NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const MAX_PROFILE_BYTES = 1024 * 1024;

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

function readWholeFd(fd: number, size: number): string {
  if (size <= 0) return "";
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  // cap: each read advances `offset` until `size` bytes or EOF.
  while (offset < size) {
    const n = readSync(fd, buf, offset, size - offset, offset);
    if (n <= 0) break;
    offset += n;
  }
  return buf.subarray(0, offset).toString("utf8");
}

function writeWholeFd(fd: number, data: Buffer): void {
  let offset = 0;
  // cap: each write advances `offset` until all bytes are written.
  while (offset < data.length) {
    offset += writeSync(fd, data, offset, data.length - offset);
  }
}

/**
 * Append `exportLine` to `profilePath` safely on a single descriptor:
 * - opens with `O_RDWR | O_CREAT | O_APPEND | O_NOFOLLOW` (mode 0600);
 * - refuses symlinks (including dangling ones), non-regular files, oversized
 *   files, and files owned by another user;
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

  // Fallback symlink guard only when the platform lacks `O_NOFOLLOW`.
  if (NOFOLLOW === 0) {
    try {
      if (lstatSync(profilePath).isSymbolicLink()) {
        return { ok: false, reason: "profile is a symbolic link", path: profilePath };
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          ok: false,
          reason: e instanceof Error ? e.message : String(e),
          path: profilePath,
        };
      }
    }
  }

  let fd: number;
  try {
    fd = openSync(
      profilePath,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_APPEND | NOFOLLOW,
      0o600,
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") {
      return { ok: false, reason: "profile is a symbolic link", path: profilePath };
    }
    if (code === "EISDIR") {
      return { ok: false, reason: "profile is not a regular file", path: profilePath };
    }
    return {
      ok: false,
      reason: e instanceof Error ? e.message : String(e),
      path: profilePath,
    };
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: "profile is not a regular file", path: profilePath };
    }
    if (st.nlink > 1) {
      return { ok: false, reason: "profile has multiple hard links", path: profilePath };
    }
    if (uid !== undefined && st.uid !== uid) {
      return { ok: false, reason: "profile is owned by another user", path: profilePath };
    }
    if (st.size > MAX_PROFILE_BYTES) {
      return { ok: false, reason: "profile is too large", path: profilePath };
    }

    const existing = readWholeFd(fd, st.size);
    if (existing.split(/\r?\n/).some((l) => l.trim() === line)) {
      return { ok: true, status: "already-present", path: profilePath };
    }

    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    writeWholeFd(fd, Buffer.from(`${prefix}${line}\n`, "utf8"));
    return { ok: true, status: "added", path: profilePath };
  } catch (e) {
    return {
      ok: false,
      reason: e instanceof Error ? e.message : String(e),
      path: profilePath,
    };
  } finally {
    closeSync(fd);
  }
}
