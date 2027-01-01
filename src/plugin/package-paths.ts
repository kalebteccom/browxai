// Paths a plugin's package.json names (`browxai.register`, `main`, `files`)
// resolve inside the package directory. The runtime imports the entry from
// there and the lock's `contentSha256` hashes those files, so the pin covers
// what actually loads. Containment is checked on the real path: a symlink in
// the package that leads out of it counts as outside.
//
// Leaf module: node stdlib only.

import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function hasNodeModulesSegment(root: string, p: string): boolean {
  return relative(root, p)
    .split(/[\\/]/)
    .some((seg) => seg.toLowerCase() === "node_modules");
}

/**
 * Why `rel` does not stay inside `pkgRoot`, or null when it does. A path that
 * does not exist yet is checked lexically only and returns null when it stays
 * inside; the caller reports the missing file.
 */
export function packagePathProblem(pkgRoot: string, rel: string): string | null {
  if (rel.includes("\0")) return "contains a NUL byte";
  if (rel === "") return "must point to a file inside the package directory, not the package root";
  if (isAbsolute(rel)) return "is an absolute path; it must be relative to the package directory";
  const resolvedRoot = resolve(pkgRoot);
  const lexical = resolve(resolvedRoot, rel);
  if (lexical === resolvedRoot) {
    return "must point to a file inside the package directory, not the package root";
  }
  if (!isInside(resolvedRoot, lexical)) return "points outside the package directory";
  if (hasNodeModulesSegment(resolvedRoot, lexical)) {
    return "resolves inside node_modules, which is not covered by the content pin";
  }
  let rootReal: string;
  let targetReal: string;
  try {
    rootReal = realpathSync(pkgRoot);
  } catch {
    return "the package directory cannot be read";
  }
  try {
    targetReal = realpathSync(lexical);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    return `cannot be resolved (${code ?? String(err)})`;
  }
  if (targetReal === rootReal) {
    return "resolves to the package directory itself";
  }
  if (!isInside(rootReal, targetReal))
    return "resolves through a link to a path outside the package directory";
  if (hasNodeModulesSegment(rootReal, targetReal)) {
    return "resolves inside node_modules, which is not covered by the content pin";
  }
  return null;
}
