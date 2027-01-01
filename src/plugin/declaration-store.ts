// `<workspace>/plugins.json` as the `browxai plugin` verbs read and write it.
// A verb writes back what it read, so only a missing file reads as empty. Any
// other read or parse failure stops the verb and leaves the file as it is.

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { renameSyncWithRetry } from "../util/win32-fs.js";
import type { PluginPaths } from "./resolver.js";

export interface PluginDeclaration {
  plugins: Record<string, { enabled?: boolean; trust?: string }>;
}

export class UnusableDeclarationError extends Error {
  constructor(file: string, problem: string) {
    super(`${file} is unusable: ${problem}. Nothing was changed. Fix the file and run this again.`);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

const isSafePackageName = (name: string): boolean =>
  isValidNpmPackageName(name) && !name.startsWith("-");

export function readPluginsJson(paths: PluginPaths): PluginDeclaration {
  const file = paths.declarationFile;
  const empty = (): PluginDeclaration => ({
    plugins: Object.create(null) as PluginDeclaration["plugins"],
  });
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw new UnusableDeclarationError(file, err instanceof Error ? err.message : String(err));
  }
  if (!isRecord(raw)) throw new UnusableDeclarationError(file, "it does not hold a JSON object");
  const plugins = raw.plugins ?? {};
  if (Array.isArray(plugins)) {
    // Normalise array → object form.
    const obj = Object.create(null) as PluginDeclaration["plugins"];
    for (const n of plugins) {
      if (typeof n !== "string") continue;
      if (n === "__proto__") {
        throw new UnusableDeclarationError(file, 'it contains an invalid "__proto__" entry');
      }
      if (!isSafePackageName(n)) continue;
      obj[n] = { enabled: true };
    }
    return { plugins: obj };
  }
  if (!isRecord(plugins))
    throw new UnusableDeclarationError(file, "`plugins` is neither an object nor a list");
  const obj = Object.create(null) as PluginDeclaration["plugins"];
  for (const [name, entry] of Object.entries(plugins)) {
    if (name === "__proto__") {
      throw new UnusableDeclarationError(file, 'it contains an invalid "__proto__" key');
    }
    if (!isRecord(entry)) {
      throw new UnusableDeclarationError(
        file,
        `its entry for ${JSON.stringify(name)} is not a JSON object`,
      );
    }
    if (!isSafePackageName(name)) continue;
    obj[name] = entry;
  }
  return { plugins: obj };
}

export function writePluginsJson(paths: PluginPaths, data: PluginDeclaration): void {
  mkdirSync(paths.root, { recursive: true });
  try {
    const st = lstatSync(paths.declarationFile);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write ${paths.declarationFile}: target is a symbolic link`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw err;
  }
  const tmpPath = join(paths.root, `.plugins.json.${randomBytes(8).toString("hex")}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    flag: "wx",
    mode: 0o644,
  });
  try {
    renameSyncWithRetry(tmpPath, paths.declarationFile);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}
