// Filesystem path normalization and validation for the settings registry
// (RFC 0023 sections 2.2 and 4).

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve as resolvePosixPath } from "node:path";
import {
  MAX_SETTING_STRING_LENGTH,
  OK,
  fail,
  isTrimmedNonEmpty,
  type ValueCheckResult,
} from "./settings-validators-lists.js";

function normalizePosixSegments(segments: readonly string[]): string[] {
  const out: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

/** Strip macOS Firmlink and volume-mount aliases (`/System/Volumes/Data/...`,
 *  and `/Volumes/<vol>` mounts pointing at home roots or the Data volume) before
 *  broad/app-support checks. */
function stripMacOSVolumeAlias(lower: readonly string[]): readonly string[] {
  let cur = lower;
  if (
    cur.length >= 3 &&
    cur[0] === "volumes" &&
    (cur[2] === "users" ||
      cur[2] === "home" ||
      (cur.length >= 5 && cur[2] === "system" && cur[3] === "volumes" && cur[4] === "data"))
  ) {
    cur = cur.slice(2);
  }
  if (cur.length >= 3 && cur[0] === "system" && cur[1] === "volumes" && cur[2] === "data") {
    cur = cur.slice(3);
  }
  return cur;
}

function isAppSupportRelative(rel: readonly string[]): boolean {
  if (rel.length === 0) return false;
  if (rel[0] === "library") {
    if (rel.length === 1) return true;
    if (rel.length === 2 && rel[1] === "application support") return true;
    return rel.length >= 3 && rel[1] === "application support" && rel[2] === "browxai";
  }
  // Windows equivalents: AppData/Local/Browxai and AppData/Roaming/browxai
  if (rel[0] === "appdata") {
    if (rel.length === 1) return true;
    if (rel.length === 2) return rel[1] === "local" || rel[1] === "roaming";
    return (rel[1] === "local" || rel[1] === "roaming") && rel[2] === "browxai";
  }
  return false;
}

function isWindowsDriveAbsolute(v: string): boolean {
  return v.length >= 3 && /^[A-Za-z]:[\\/]/.test(v);
}

function runtimeHomeSegmentLists(): string[][] {
  const out: string[][] = [];
  const add = (rawPath: string): void => {
    let tail: string;
    if (rawPath.startsWith("/")) tail = rawPath.slice(1);
    else if (isWindowsDriveAbsolute(rawPath)) tail = rawPath.slice(3);
    else return;
    const segs = stripMacOSVolumeAlias(
      normalizePosixSegments(tail.split(/[\\/]/)).map((s) => s.toLowerCase()),
    );
    if (segs.length === 0) return;
    const key = segs.join("/");
    if (!out.some((existing) => existing.join("/") === key)) {
      out.push([...segs]);
    }
  };
  const home = homedir();
  add(home);
  try {
    add(realpathSync(home));
  } catch {
    // Ignore when the runtime home directory does not exist on disk.
  }
  return out;
}

/** Check normalized lowercased POSIX path segments for overly broad targets or
 *  Browxai Application Support overlap across macOS, Linux, root, and runtime
 *  home directories (RFC 0023 section 4). */
function checkNormalizedDirSegments(rawLower: readonly string[]): string | null {
  const lower = stripMacOSVolumeAlias(rawLower);
  if (lower.length === 0) return "path-too-broad";
  if ((lower[0] === "users" || lower[0] === "home") && lower.length <= 2) {
    return "path-too-broad";
  }
  if (lower[0] === "root" && lower.length === 1) {
    return "path-too-broad";
  }
  if (lower[0] === "var" && lower[1] === "root" && lower.length === 2) {
    return "path-too-broad";
  }
  if (lower[0] === "private" && lower[1] === "var" && lower[2] === "root" && lower.length === 3) {
    return "path-too-broad";
  }
  if ((lower[0] === "users" || lower[0] === "home") && lower.length >= 3) {
    if (isAppSupportRelative(lower.slice(2))) return "path-app-support";
  }
  if (lower[0] === "root" && lower.length >= 2) {
    if (isAppSupportRelative(lower.slice(1))) return "path-app-support";
  }
  if (lower[0] === "var" && lower[1] === "root" && lower.length >= 3) {
    if (isAppSupportRelative(lower.slice(2))) return "path-app-support";
  }
  if (lower[0] === "private" && lower[1] === "var" && lower[2] === "root" && lower.length >= 4) {
    if (isAppSupportRelative(lower.slice(3))) return "path-app-support";
  }
  for (const homeSegs of runtimeHomeSegmentLists()) {
    if (lower.length < homeSegs.length) continue;
    let matches = true;
    for (let i = 0; i < homeSegs.length; i++) {
      if (lower[i] !== homeSegs[i]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    if (lower.length === homeSegs.length) return "path-too-broad";
    if (isAppSupportRelative(lower.slice(homeSegs.length))) return "path-app-support";
  }
  return null;
}

type DiskPathResolution =
  { kind: "resolved"; path: string } | { kind: "not-found" } | { kind: "symlink-loop" };

/** Resolve an absolute path (or its nearest existing ancestor) through `realpathSync`,
 *  also following dangling symlinks up to 16 hops so a symlink pointing into
 *  Application Support is caught even when its leaf target does not exist yet.
 *  Exceeding 16 hops or hitting a symlink loop fails CLOSED with `symlink-loop`. */
function resolveOnDiskDirPath(absPath: string): DiskPathResolution {
  let current = absPath;
  const visitedLinks = new Set<string>();
  // cap: 16 symlink hops to prevent symlink loops (exceeding fails closed).
  for (let hops = 0; hops < 16; hops++) {
    const tail: string[] = [];
    let probe = current;
    let followedDangling = false;
    // cap: 256 ancestor steps.
    for (let step = 0; step < 256; step++) {
      try {
        const real = realpathSync(probe);
        const resolved = tail.length === 0 ? real : resolvePosixPath(real, ...tail.reverse());
        return { kind: "resolved", path: resolved };
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
          return { kind: "symlink-loop" };
        }
        // Check whether `probe` itself is a dangling symlink before climbing to its parent.
        try {
          const st = lstatSync(probe);
          if (st.isSymbolicLink()) {
            if (visitedLinks.has(probe)) return { kind: "symlink-loop" };
            visitedLinks.add(probe);
            const target = readlinkSync(probe);
            const joined = resolvePosixPath(dirname(probe), target);
            current = tail.length === 0 ? joined : resolvePosixPath(joined, ...tail.reverse());
            followedDangling = true;
            break;
          }
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
            return { kind: "symlink-loop" };
          }
          // Does not exist on disk yet; walk up to parent.
        }
        const parent = dirname(probe);
        if (parent === probe) return { kind: "not-found" };
        const base = probe.slice(
          parent.endsWith("/") || parent.endsWith("\\") ? parent.length : parent.length + 1,
        );
        if (base) tail.push(base);
        probe = parent;
      }
    }
    if (!followedDangling) return { kind: "symlink-loop" };
  }
  return { kind: "symlink-loop" };
}

/** Normalize a validated workspace/profile directory path lexically (resolving `.`
 *  and `..` so the returned path never carries `..`), or return null when invalid. */
export function normalizeSettingDirPath(
  v: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!isTrimmedNonEmpty(v)) return null;
  if (v === "~") return null;
  if (v.startsWith("~/")) {
    const relRaw = v.slice(2).split("/");
    const out: string[] = [];
    for (const seg of relRaw) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (out.length === 0) return null;
        out.pop();
        continue;
      }
      out.push(seg);
    }
    if (out.length === 0) return null;
    return `~/${out.join("/")}`;
  }
  if (v.startsWith("/")) {
    const segs = normalizePosixSegments(v.slice(1).split("/"));
    if (segs.length === 0) return null;
    return `/${segs.join("/")}`;
  }
  if (platform === "win32" && isWindowsDriveAbsolute(v)) {
    const drive = v.slice(0, 2);
    const segs = normalizePosixSegments(v.slice(3).split(/[\\/]/));
    if (segs.length === 0) return null;
    return `${drive}\\${segs.join("\\")}`;
  }
  return null;
}

export function checkPath(
  v: unknown,
  mode: "absolute" | "dir",
  platform: NodeJS.Platform = process.platform,
): ValueCheckResult {
  if (typeof v !== "string") return fail("invalid-path");
  if (v.length > MAX_SETTING_STRING_LENGTH) return fail("string-too-long");
  if (!isTrimmedNonEmpty(v)) return fail("invalid-path");
  if (mode === "absolute") {
    if (v.startsWith("/")) {
      const segs = normalizePosixSegments(v.slice(1).split("/"));
      if (segs.length === 0) return fail("path-too-broad");
      if (`/${segs.join("/")}` !== v) return fail("path-not-normalized");
      return OK;
    }
    if (platform === "win32" && isWindowsDriveAbsolute(v)) {
      const drive = v.slice(0, 2);
      const segs = normalizePosixSegments(v.slice(3).split(/[\\/]/));
      if (segs.length === 0) return fail("path-too-broad");
      if (`${drive}\\${segs.join("\\")}` !== v) return fail("path-not-normalized");
      return OK;
    }
    return fail("path-not-absolute");
  }

  // RFC 0023 section 4 refusals for workspace-path and profile-dir-path:
  // normalize `.`, `..`, repeated separators, and macOS Firmlink/volume aliases,
  // then re-check the realpath-resolved target on disk to block symlinks into
  // App Support. Mirrors SettingsValidators.cs for Windows drive-absolute paths
  // when running on win32.
  if (platform === "win32" && isWindowsDriveAbsolute(v)) {
    const drive = v.slice(0, 2);
    const segs = normalizePosixSegments(v.slice(3).split(/[\\/]/));
    const lexicalErr = checkNormalizedDirSegments(segs.map((s) => s.toLowerCase()));
    if (lexicalErr !== null) return fail(lexicalErr);
    if (process.platform === "win32") {
      const expandedWin = `${drive}\\${segs.join("\\")}`;
      const resolution = resolveOnDiskDirPath(expandedWin);
      if (resolution.kind === "symlink-loop") return fail("path-not-normalized");
      if (resolution.kind === "resolved") {
        const resolvedTail = isWindowsDriveAbsolute(resolution.path)
          ? resolution.path.slice(3)
          : resolution.path.replace(/^\/+/, "");
        const resolvedSegs = normalizePosixSegments(resolvedTail.split(/[\\/]/));
        const resolvedErr = checkNormalizedDirSegments(resolvedSegs.map((s) => s.toLowerCase()));
        if (resolvedErr !== null) return fail(resolvedErr);
      }
    }
    return OK;
  }

  let rawSegs: string[];
  let escapesTilde = false;
  let expandedAbs: string;
  if (v === "~") {
    rawSegs = ["Users", "__home__"];
    expandedAbs = homedir();
  } else if (v.startsWith("~/")) {
    const relSegs = v.slice(2).split("/");
    rawSegs = ["Users", "__home__", ...relSegs];
    let depth = 0;
    for (const seg of relSegs) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (depth === 0) {
          escapesTilde = true;
          break;
        }
        depth -= 1;
      } else {
        depth += 1;
      }
    }
    const home = homedir();
    if (isWindowsDriveAbsolute(home)) {
      const drive = home.slice(0, 2);
      const homeSegs = home.slice(3).split(/[\\/]/);
      const normExpanded = normalizePosixSegments([...homeSegs, ...relSegs]);
      expandedAbs = `${drive}\\${normExpanded.join("\\")}`;
    } else {
      const homeSegs = home.replace(/^\/+/, "").split("/");
      const normExpanded = normalizePosixSegments([...homeSegs, ...relSegs]);
      expandedAbs = `/${normExpanded.join("/")}`;
    }
  } else if (v.startsWith("/")) {
    rawSegs = v.slice(1).split("/");
    const normSegs = normalizePosixSegments(rawSegs);
    expandedAbs = `/${normSegs.join("/")}`;
  } else {
    return fail("path-not-absolute");
  }

  const segs = normalizePosixSegments(rawSegs);
  const lexicalErr = checkNormalizedDirSegments(segs.map((s) => s.toLowerCase()));
  if (lexicalErr !== null) return fail(lexicalErr);
  if (escapesTilde) return fail("path-not-normalized");

  const resolution = resolveOnDiskDirPath(expandedAbs);
  if (resolution.kind === "symlink-loop") return fail("path-not-normalized");
  if (resolution.kind === "resolved") {
    const resolvedTail = isWindowsDriveAbsolute(resolution.path)
      ? resolution.path.slice(3)
      : resolution.path.replace(/^\/+/, "");
    const resolvedSegs = normalizePosixSegments(resolvedTail.split(/[\\/]/));
    const resolvedErr = checkNormalizedDirSegments(resolvedSegs.map((s) => s.toLowerCase()));
    if (resolvedErr !== null) return fail(resolvedErr);
  }
  return OK;
}
