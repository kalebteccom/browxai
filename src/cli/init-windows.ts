// Windows helpers for `browxai init`: path normalization, case-insensitive env
// lookup, `;`-delimited PATH and PATHEXT resolution. The server entries live in
// init-windows-entries.ts and the shell quoting in init-windows-shell.ts.
//
// Pure and parameterized by `platform`, so tests on macOS and Linux run every
// Windows branch while POSIX behavior stays as it was.

import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { ClientSystem } from "./init-clients.js";

/** A command located on PATH, classified for Windows stdio spawn safety. */
export interface ResolvedPathCommand {
  path: string;
  /** `exe` spawns directly via CreateProcessW; `cmd` is a batch shim that fails
   *  with EINVAL under Node 22+ `shell: false` (CVE-2024-27980). */
  kind: "exe" | "cmd" | "other";
}

const DEFAULT_WINDOWS_PATHEXT = [".com", ".exe", ".bat", ".cmd"];

/** Case-insensitive env lookup on Windows; exact lookup elsewhere (with the
 *  existing `PATH` -> `Path` fallback preserved for POSIX callers). */
export function getEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (env[name] !== undefined) return env[name];
  if (platform !== "win32") {
    return name === "PATH" ? env.Path : undefined;
  }
  const needle = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === needle) return env[key];
  }
  return undefined;
}

/** True when `value` uses Windows drive-letter, UNC, or backslash syntax. */
export function isWindowsStylePath(value: string): boolean {
  return value.includes("\\") || /^[A-Za-z]:/.test(value);
}

/** Normalize a Windows path (drive-letter case, separators, `.`/`..`, UNC root).
 *  POSIX paths pass through untouched so cross-OS tests using host temp dirs work. */
export function normalizeWindowsPath(value: string): string {
  if (!isWindowsStylePath(value)) return value;
  const normalized = win32.normalize(value);
  return /^[a-z]:/.test(normalized)
    ? normalized[0]!.toUpperCase() + normalized.slice(1)
    : normalized;
}

export function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  const first = parts.find((p) => p !== "");
  if (platform === "win32" && first && isWindowsStylePath(first)) {
    return normalizeWindowsPath(win32.join(...parts));
  }
  return join(...parts);
}

export function dirnameForPlatform(platform: NodeJS.Platform, value: string): string {
  if (platform === "win32" && isWindowsStylePath(value)) {
    return normalizeWindowsPath(win32.dirname(value));
  }
  return dirname(value);
}

function resolveDriveRelativeWindowsPath(value: string, base?: string): string {
  const drive = value.slice(0, 2).toUpperCase();
  const rest = value.slice(2);
  if (base && base.slice(0, 2).toUpperCase() === drive && /^[A-Za-z]:[\\/]/.test(base)) {
    return normalizeWindowsPath(win32.resolve(base, rest));
  }
  return normalizeWindowsPath(win32.resolve(`${drive}\\`, rest));
}

export function resolveForPlatform(
  platform: NodeJS.Platform,
  value: string,
  cwd?: string,
  fallbackBase?: string,
): string {
  if (platform !== "win32") return resolve(value);
  const winBase =
    cwd && isWindowsStylePath(cwd)
      ? cwd
      : isWindowsStylePath(process.cwd())
        ? process.cwd()
        : fallbackBase && isWindowsStylePath(fallbackBase)
          ? fallbackBase
          : undefined;
  if (/^[A-Za-z]:(?![\\/])/.test(value)) {
    return resolveDriveRelativeWindowsPath(value, winBase);
  }
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")) {
    return normalizeWindowsPath(value);
  }
  if (winBase) return normalizeWindowsPath(win32.resolve(winBase, value));
  if (isWindowsStylePath(value)) return normalizeWindowsPath(win32.resolve(value));
  return resolve(value);
}

export function isAbsoluteForPlatform(platform: NodeJS.Platform, value: string): boolean {
  return platform === "win32" ? win32.isAbsolute(value) : isAbsolute(value);
}

/** Split Windows `PATH` on `;`, stripping optional surrounding double quotes. */
export function parseWindowsPathDirs(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvValue(env, "PATH", "win32") ?? "";
  const dirs: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const unquoted =
      trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
        ? trimmed.slice(1, -1).trim()
        : trimmed;
    if (unquoted) dirs.push(unquoted);
  }
  return dirs;
}

/** Parse Windows `PATHEXT` (case-insensitive) into deduplicated `.ext` entries. */
export function windowsPathExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvValue(env, "PATHEXT", "win32");
  if (!raw || !raw.trim()) return [...DEFAULT_WINDOWS_PATHEXT];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    const key = ext.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ext);
  }
  return out.length > 0 ? out : [...DEFAULT_WINDOWS_PATHEXT];
}

function classifyWindowsExt(path: string): "exe" | "cmd" | "other" {
  const lower = path.toLowerCase();
  if (lower.endsWith(".exe") || lower.endsWith(".com")) return "exe";
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return "cmd";
  return "other";
}

function windowsProbeNames(
  command: string,
  exts: string[],
  includeExtensionless: boolean,
): string[] {
  const lowerCmd = command.toLowerCase();
  if (exts.some((e) => lowerCmd.endsWith(e.toLowerCase()))) return [command];
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };
  for (const ext of exts) {
    push(command + ext.toLowerCase());
    if (ext !== ext.toLowerCase()) push(command + ext);
  }
  if (includeExtensionless) push(command);
  return names;
}

function isSafeWindowsPathDir(dir: string): boolean {
  // Skip `.`, `bin`, `.\bin`, `C:bin`, and drive-relative rooted `\bin`.
  if (/^\\(?!\\)/.test(dir)) return false;
  return win32.isAbsolute(dir);
}

/** Resolve a command on PATH using the target platform's delimiter and extensions.
 *  On Windows, non-absolute entries (such as `.` or relative dirs) are skipped so
 *  CWD binaries are never matched; macOS and Linux behavior is unchanged. */
export function resolveCommandOnPath(
  sys: ClientSystem,
  command: string,
  opts: { includeExtensionless?: boolean } = {},
): ResolvedPathCommand | undefined {
  if (sys.platform !== "win32") {
    const dirs = (getEnvValue(sys.env, "PATH", sys.platform) ?? "").split(":").filter(Boolean);
    for (const dir of dirs) {
      const candidate = join(dir, command);
      if (sys.exists(candidate)) return { path: candidate, kind: "other" };
    }
    return undefined;
  }
  const dirs = parseWindowsPathDirs(sys.env);
  const exts = windowsPathExtensions(sys.env);
  const probes = windowsProbeNames(command, exts, opts.includeExtensionless ?? true);
  for (const dir of dirs) {
    if (!isSafeWindowsPathDir(dir)) continue;
    for (const name of probes) {
      const candidate = joinForPlatform("win32", dir, name);
      if (sys.exists(candidate)) {
        return { path: candidate, kind: classifyWindowsExt(candidate) };
      }
    }
  }
  return undefined;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** The absolute path of `cmd.exe`: `<SystemRoot>\System32\cmd.exe`, with
 *  `C:\Windows` when `SystemRoot` is unset or not a plain drive path. A bare
 *  `cmd` would let a process search its working directory first, so an entry
 *  never names it. This mirrors the System32 resolver the Windows file helpers
 *  use. */
export function windowsCmdExe(env: NodeJS.ProcessEnv): string {
  const raw = getEnvValue(env, "SystemRoot", "win32")?.trim() ?? "";
  const root =
    /^[A-Za-z]:\\[^%"<>|?*]*$/.test(raw) && !hasControlChar(raw) && !raw.includes("..")
      ? raw
      : "C:\\Windows";
  return normalizeWindowsPath(win32.join(root, "System32", "cmd.exe"));
}

/** True when `value` contains characters that `cmd.exe` interprets as operators,
 *  delimiters, or variable expansions (`&`, `|`, `^`, `%`, `!`, `<`, `>`, `"`,
 *  `(`, `)`, `,`, `;`, `=`, or control chars). */
export function hasCmdMetacharacters(value: string): boolean {
  return /[&|^%!<>"(),;=]/.test(value) || hasControlChar(value);
}
