// `<workspace>/plugins.json` as the `browxai plugin` verbs read and write it.
// A verb writes back what it read, so only a missing file reads as empty. Any
// other read or parse failure stops the verb and leaves the file as it is.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function readPluginsJson(paths: PluginPaths): PluginDeclaration {
  const file = paths.declarationFile;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { plugins: {} };
    throw new UnusableDeclarationError(file, err instanceof Error ? err.message : String(err));
  }
  if (!isRecord(raw)) throw new UnusableDeclarationError(file, "it does not hold a JSON object");
  const plugins = raw.plugins ?? {};
  if (Array.isArray(plugins)) {
    // Normalise array → object form.
    const obj: PluginDeclaration["plugins"] = {};
    for (const n of plugins) if (typeof n === "string") obj[n] = { enabled: true };
    return { plugins: obj };
  }
  if (!isRecord(plugins))
    throw new UnusableDeclarationError(file, "`plugins` is neither an object nor a list");
  return { plugins: plugins as PluginDeclaration["plugins"] };
}

export function writePluginsJson(paths: PluginPaths, data: PluginDeclaration): void {
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.declarationFile, JSON.stringify(data, null, 2) + "\n", "utf8");
}
