// Plugin manifest resolver — reads `<workspace>/plugins.json`
// and the installed-package manifests under
// `<workspace>/plugins/node_modules/<pkg>/package.json`.
//
// The declarative file (`plugins.json`) is the source of truth for
// "which plugins should the server load". The lock file
// (`plugins-lock.json`) carries the resolved version + content-hash
// pin for reproducibility. The lock is only written / consulted by the
// CLI install/remove/upgrade/sync commands — the runtime only reads
// `plugins.json`.

import { existsSync, readFileSync } from "node:fs";
import {
  isAbsolute as isAbsolutePath,
  join,
  relative as relativePath,
  resolve as resolvePath,
  sep as pathSep,
} from "node:path";
import { ZodError } from "zod";
import { log } from "../util/logging.js";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { readLock } from "./lock-store.js";
import { parseManifestField, type ResolvedManifest, type TrustTier } from "./manifest.js";
import { packagePathProblem } from "./package-paths.js";
import {
  clampDeclaredTrust,
  inferTrustFromInstallIdentity,
  isVerifiedFirstParty,
} from "./trust.js";

/** Per-entry overrides in the object form of `plugins.json`. */
export interface PluginEntryOverride {
  readonly enabled?: boolean;
  readonly trust?: TrustTier;
}

/**
 * `plugins.json` declaration. Two equivalent shapes accepted for
 * ergonomics:
 *
 *   Array form:
 *     { "plugins": ["@browxai/plugin-example", ...] }
 *
 *   Object form (lets the operator pin trust tier overrides per entry):
 *     {
 *       "plugins": {
 *         "@browxai/plugin-example": { "enabled": true },
 *         "my-local-plugin": { "enabled": false, "trust": "local" }
 *       }
 *     }
 *
 * `enabled: false` means "declared but skipped at server start" — used
 * to disable a plugin without uninstalling it.
 */
export interface PluginsJsonFile {
  readonly plugins: ReadonlyArray<string> | Readonly<Record<string, PluginEntryOverride>>;
}

export interface DeclaredPlugin {
  /** npm package name. */
  readonly name: string;
  /** Whether the operator wants it active. */
  readonly enabled: boolean;
  /** Optional operator-supplied trust override. */
  readonly trust?: TrustTier;
}

/**
 * The subset of an installed plugin's `package.json` we read off disk.
 * `browxai` stays `unknown` because the field is validated separately
 * via {@link parseManifestField}; the other fields are optional strings.
 */
interface PackageJsonManifest {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly browxai?: unknown;
}

/** Workspace path conventions — single source of truth. The workspace
 *  root is whatever `resolveWorkspace().root` returns (default
 *  `~/.browxai/`); the plugin file conventions live directly under it
 *  so adopters with a custom BROWX_WORKSPACE keep everything in one
 *  tree. */
export interface PluginPaths {
  /** Workspace root — same as `resolveWorkspace().root`. */
  readonly root: string;
  /** `<workspace>/plugins.json` — declarative truth. */
  readonly declarationFile: string;
  /** `<workspace>/plugins-lock.json` — auto-generated pin. */
  readonly lockFile: string;
  /** `<workspace>/plugins/` — install dir for pnpm. */
  readonly installDir: string;
  /** `<workspace>/plugins/node_modules/` — pnpm install target. */
  readonly nodeModulesDir: string;
}

export function pluginPaths(workspaceRoot: string): PluginPaths {
  return {
    root: workspaceRoot,
    declarationFile: join(workspaceRoot, "plugins.json"),
    lockFile: join(workspaceRoot, "plugins-lock.json"),
    installDir: join(workspaceRoot, "plugins"),
    nodeModulesDir: join(workspaceRoot, "plugins", "node_modules"),
  };
}

/**
 * Read + normalise the `plugins.json` file. Returns an empty list when
 * the file is missing or malformed (with a warning) — server start
 * never aborts on a bad config file.
 */
export function readDeclaration(paths: PluginPaths): ReadonlyArray<DeclaredPlugin> {
  if (!existsSync(paths.declarationFile)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(paths.declarationFile, "utf8"));
  } catch (e) {
    log.warn(`plugin runtime: ${paths.declarationFile} is malformed — ignoring`, {
      error: e instanceof Error ? e.message : String(e),
    });
    return [];
  }
  if (!raw || typeof raw !== "object") return [];
  const decl = (raw as PluginsJsonFile).plugins;
  if (!decl) return [];
  // `isArrayForm` narrows the union to its array member here and —
  // crucially — subtracts that member in the `else` branch. The built-in
  // `Array.isArray` only guards `any[]`, which can't subtract the
  // `readonly string[]` branch, leaving the `Object.entries` values below
  // typed as `any`.
  if (isArrayForm(decl)) {
    const out: DeclaredPlugin[] = [];
    for (const entry of decl) {
      if (typeof entry !== "string" || entry.length === 0) continue;
      if (!isValidNpmPackageName(entry)) {
        log.warn("plugin runtime: ignoring invalid plugin package name in plugins.json", {
          name: entry,
        });
        continue;
      }
      out.push({ name: entry, enabled: true });
    }
    return out;
  }
  if (typeof decl === "object") {
    const out: DeclaredPlugin[] = [];
    for (const [name, entry] of Object.entries(decl)) {
      if (!entry || typeof entry !== "object") continue;
      if (!isValidNpmPackageName(name)) {
        log.warn("plugin runtime: ignoring invalid plugin package name in plugins.json", {
          name,
        });
        continue;
      }
      out.push({
        name,
        enabled: entry.enabled !== false,
        ...(entry.trust ? { trust: entry.trust } : {}),
      });
    }
    return out;
  }
  return [];
}

/**
 * Result of trying to resolve one declared plugin's manifest off disk.
 * `kind` discriminates: a `not-installed` entry surfaces as a load
 * error in the runtime; an `invalid-manifest` entry too. Both keep
 * server start running.
 */
export type ResolveResult =
  | { readonly kind: "resolved"; readonly manifest: ResolvedManifest }
  | { readonly kind: "not-installed"; readonly name: string }
  | { readonly kind: "invalid-manifest"; readonly name: string; readonly error: string };

/**
 * Resolve one plugin's manifest. Side-effect free — reads `package.json`
 * and the `browxai` field, validates the field, returns a typed result.
 *
 * `trustOverride` (from `plugins.json`) wins; otherwise the trust tier
 * comes from the manifest itself, defaulting to `community` (the safe
 * assumption for an externally-sourced plugin). Either source reaches
 * `kalebtec` only for a verified first-party install (see `./trust.js`).
 */
export function resolveDeclaredPlugin(paths: PluginPaths, decl: DeclaredPlugin): ResolveResult {
  if (decl.name.includes("\\") || !isValidNpmPackageName(decl.name)) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `invalid plugin package name ${JSON.stringify(decl.name)}: must be a valid lowercase npm package name`,
    };
  }
  const pkgRoot = join(paths.nodeModulesDir, decl.name);
  const resolvedModulesDir = resolvePath(paths.nodeModulesDir);
  const resolvedPkgRoot = resolvePath(pkgRoot);
  const relPkg = relativePath(resolvedModulesDir, resolvedPkgRoot);
  if (
    !relPkg ||
    relPkg === "." ||
    relPkg === ".." ||
    relPkg.startsWith(`..${pathSep}`) ||
    isAbsolutePath(relPkg)
  ) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `invalid plugin package name ${JSON.stringify(decl.name)}: resolves outside node_modules`,
    };
  }
  const pkgJsonPath = join(pkgRoot, "package.json");
  if (!existsSync(pkgJsonPath)) {
    return { kind: "not-installed", name: decl.name };
  }
  let raw: PackageJsonManifest;
  try {
    raw = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as PackageJsonManifest;
  } catch (e) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `package.json is malformed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!raw.browxai) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `package.json#browxai field is missing — not a browxai plugin`,
    };
  }
  let manifest;
  try {
    manifest = parseManifestField(raw.browxai);
  } catch (e) {
    if (e instanceof ZodError) {
      return {
        kind: "invalid-manifest",
        name: decl.name,
        error: e.issues
          .map((iss) => `${iss.path.join(".") || "<root>"}: ${iss.message}`)
          .join("; "),
      };
    }
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  const outside = packagePathProblem(pkgRoot, manifest.register);
  if (outside) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `browxai.register "${manifest.register}" ${outside}. The entry must be a file inside the package, so the lock's content pin covers it.`,
    };
  }
  const entryPath = resolvePath(pkgRoot, manifest.register);
  if (!existsSync(entryPath)) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `browxai.register points at ${manifest.register} but resolved path ${entryPath} does not exist`,
    };
  }
  const trust = resolveTrust(paths, decl, manifest.trust, raw.name);
  return {
    kind: "resolved",
    manifest: {
      name: raw.name ?? decl.name,
      version: raw.version ?? "0.0.0",
      ...(raw.description ? { description: raw.description } : {}),
      path: pkgRoot,
      entryPath,
      trust,
      browxai: manifest,
    },
  };
}

/** The trust tier for a resolved plugin: the `plugins.json` override, else the
 *  manifest's own claim, else what the install supports. `kalebtec` from
 *  either declared source stands only for a verified first-party install. */
function resolveTrust(
  paths: PluginPaths,
  decl: DeclaredPlugin,
  manifestTrust: TrustTier | undefined,
  installedName: unknown,
): TrustTier {
  const shownName = typeof installedName === "string" ? installedName : decl.name;
  const firstParty = isVerifiedFirstParty(
    decl.name,
    readLock(paths).entries[decl.name],
    typeof installedName === "string" ? installedName : "",
  );
  const override = clampDeclaredTrust(decl.trust, firstParty);
  const claimed = clampDeclaredTrust(manifestTrust, firstParty);
  for (const [source, c] of [
    ["plugins.json sets", override],
    ["manifest declares", claimed],
  ] as const) {
    if (!c.rejected) continue;
    log.warn(
      `plugin "${shownName}": ${source} trust "${c.rejected}", but plugins-lock.json does not record a registry install of that exact @browxai/* name with an integrity hash. Using the tier the install supports.`,
    );
  }
  return override.trust ?? claimed.trust ?? inferTrustFromInstallIdentity(decl.name, firstParty);
}

/**
 * Narrows the `plugins.json` value to its array form. Unlike the built-in
 * `Array.isArray` (which only guards `any[]`), this predicate is keyed to
 * the declared union, so the `else` branch correctly leaves only the
 * object form — keeping `Object.entries` strongly typed.
 */
function isArrayForm(decl: PluginsJsonFile["plugins"]): decl is ReadonlyArray<string> {
  return Array.isArray(decl);
}
