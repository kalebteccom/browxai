// `browxai runtime install --link`: a symlink to the launcher at
// `~/.local/bin/browxai`, so a shell runs the runtime's browxai by name (D17). The
// launcher follows a symlinked `$0` to find its runtime. It never replaces a file
// there that isn't a link to this launcher, and it prints each step it takes.
// `runtime uninstall` removes the link only when it still points at this launcher.

import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import type { RuntimePaths } from "./runtime-layout.js";
import { tildify } from "./ui/style.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";

export interface LinkContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** Target platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** `install --verbose`: name the launcher and any other file by full path. */
  verbose?: boolean;
  /** The language of the step lines. English when absent. */
  lang?: Lang;
}

interface LinkIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** The user bin directory the link goes in. */
export function linkDir(home: string): string {
  return join(home, ".local", "bin");
}

export function linkPath(home: string): string {
  return join(linkDir(home), "browxai");
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** What sits at `path`: nothing, a link (and where it resolves), or another file. */
function inspect(
  path: string,
): { kind: "none" } | { kind: "link"; target: string } | { kind: "other" } {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    throw e;
  }
  if (!st.isSymbolicLink()) return { kind: "other" };
  return { kind: "link", target: resolve(dirname(path), readlinkSync(path)) };
}

/** Whether a link target names this runtime's launcher. */
function isOurs(target: string, paths: RuntimePaths): boolean {
  return target === paths.shim || real(target) === real(paths.shim);
}

/** Link `~/.local/bin/browxai` to the launcher. Returns false when it left an
 *  existing file alone. */
export function linkLauncher(paths: RuntimePaths, ctx: LinkContext, io: LinkIo): boolean {
  if ((ctx.platform ?? process.platform) === "win32") {
    io.err(
      "browxai runtime: linking the POSIX launcher is not supported on Windows. " +
        "See guides/windows.md for Windows setup.\n",
    );
    return false;
  }
  const dir = linkDir(ctx.home);
  const link = linkPath(ctx.home);
  // Paths under home read `~`. The launcher's own path is internal, so it shows
  // only with `--verbose`.
  const { t } = createTranslator(ctx.lang ?? DEFAULT_LANG);
  const shown = (path: string): string => tildify(path, ctx.home);
  const launcher = ctx.verbose ? ` ${t("detail.launcher", { path: shown(paths.shim) })}` : "";
  const found = inspect(link);
  if (found.kind === "link" && isOurs(found.target, paths)) {
    io.out(`✓ ${t("runtime.link.already", { link: shown(link) })}${launcher}\n`);
  } else if (found.kind === "none") {
    try {
      if (inspect(dir).kind === "none") {
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        io.out(`✓ ${t("runtime.link.created", { dir: shown(dir) })}\n`);
      }
      symlinkSync(paths.shim, link);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      io.err(`warning: ${t("runtime.link.failed", { link: shown(link), code })}${launcher}\n`);
      return false;
    }
    io.out(`✓ ${t("runtime.link.linked", { link: shown(link) })}${launcher}\n`);
  } else {
    const what = found.kind === "link" ? `a link to ${shown(found.target)}` : "not a link";
    const why = ctx.verbose ? ` (${what})` : "";
    io.err(`warning: ${t("runtime.link.exists", { link: shown(link) })}${why}${launcher}\n`);
    return false;
  }
  pathNotes(paths, ctx, dir, io);
  return true;
}

/** Say when the link directory is not on PATH, or another browxai comes first. */
function pathNotes(paths: RuntimePaths, ctx: LinkContext, dir: string, io: LinkIo): void {
  const { t } = createTranslator(ctx.lang ?? DEFAULT_LANG);
  const entries = (ctx.env.PATH ?? "").split(delimiter).filter(Boolean);
  const at = entries.findIndex((e) => real(e) === real(dir));
  if (at < 0) io.out(`  ${t("runtime.link.not-on-path", { dir: tildify(dir, ctx.home) })}\n`);
  const before = at < 0 ? entries : entries.slice(0, at);
  for (const entry of before) {
    const candidate = join(entry, "browxai");
    if (!executable(candidate) || real(candidate) === real(paths.shim)) continue;
    const which = ctx.verbose ? ` ${t("detail.location", { path: candidate })}` : "";
    io.err(`warning: ${t("runtime.link.shadowed")}${which}\n`);
    return;
  }
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return lstatSync(path).isSymbolicLink() || lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** Remove `~/.local/bin/browxai` when it links to this launcher. Leaves any other
 *  file there alone. Returns the path removed, or undefined. */
export function unlinkLauncher(paths: RuntimePaths, home: string): string | undefined {
  const link = linkPath(home);
  const found = inspect(link);
  if (found.kind !== "link" || !isOurs(found.target, paths)) return undefined;
  rmSync(link, { force: true });
  return link;
}
