// The first content pin algorithm, kept so that a pin an older browxai wrote can
// still be checked. New pins are never written with it: `content-pin.ts` replaces a
// pin that matches here with one from `sha256OfPackage`.
//
// It hashes package.json, then the files that `browxai.register`, `main` and `files`
// name. The bytes, the order and the path rule have to stay what they were, so this
// module does not share code with the current algorithm or with `package-paths.ts`,
// whose rule has since become stricter.
//
// Leaf module: node stdlib only.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True when `rel` names something in the package, by its path and by its real path. */
function staysInside(pkgRoot: string, rel: string): boolean {
  if (isAbsolute(rel)) return false;
  const lexical = resolve(pkgRoot, rel);
  if (!isInside(resolve(pkgRoot), lexical)) return false;
  if (!existsSync(lexical)) return true;
  return isInside(realpathSync(pkgRoot), realpathSync(lexical));
}

/** Entries come in `readdirSync` order, the order the pins were written in. */
function* walkDir(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isFile()) yield p;
    else if (entry.isDirectory()) yield* walkDir(p);
  }
}

/** The first algorithm's hash of the package at `pkgRoot`, or `""` when a file it
 *  covers cannot be read. */
export function legacySha256OfPackage(pkgRoot: string): string {
  try {
    const hash = createHash("sha256");
    const pkgJson = readFileSync(join(pkgRoot, "package.json"));
    hash.update(pkgJson);
    const parsed = JSON.parse(pkgJson.toString("utf8")) as {
      browxai?: { register?: string };
      main?: string;
      files?: string[];
    };
    const targets = new Set<string>();
    if (parsed.browxai?.register) targets.add(parsed.browxai.register);
    if (parsed.main) targets.add(parsed.main);
    for (const f of parsed.files ?? []) targets.add(f);
    for (const rel of [...targets].sort()) {
      if (!staysInside(pkgRoot, rel)) continue;
      const abs = join(pkgRoot, rel);
      if (!existsSync(abs)) continue;
      const st = statSync(abs);
      if (st.isFile()) {
        hash.update(rel);
        hash.update(readFileSync(abs));
      } else if (st.isDirectory()) {
        for (const sub of walkDir(abs)) {
          hash.update(relative(pkgRoot, sub).split(sep).join("/"));
          hash.update(readFileSync(sub));
        }
      }
    }
    return hash.digest("hex");
  } catch {
    return "";
  }
}
