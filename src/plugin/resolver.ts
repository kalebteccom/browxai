// Plugin manifest resolver — reads `<workspace>/plugins.json`
// and the installed-package manifests under
// `<workspace>/plugins/node_modules/<pkg>/package.json`.
//
// The declarative file (`plugins.json`) is the source of truth for
// "which plugins should the server load". The lock file
// (`plugins-lock.json`) carries the resolved version + content-hash
// pin for reproducibility. The CLI install/remove/upgrade/sync commands
// write it. The runtime reads it for the trust tier and to check each
// plugin's contents against the pin before it loads (`./content-pin.js`).

import { existsSync, readFileSync, statSync } from "node:fs";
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
import {
  parseManifestField,
  TRUST_TIERS,
  type ResolvedManifest,
  type TrustTier,
} from "./manifest.js";
import { packagePathProblem } from "./package-paths.js";
import {
  clampDeclaredTrust,
  inferTrustFromInstallIdentity,
  isVerifiedFirstParty,
} from "./trust.js";

const VALID_TRUST_TIERS: ReadonlySet<string> = new Set<TrustTier>(TRUST_TIERS);
const isSafePackageName = (name: string): boolean =>
  isValidNpmPackageName(name) && !name.startsWith("-");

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
      if (!isSafePackageName(entry)) {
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
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (name === "__proto__" || !isSafePackageName(name)) {
        log.warn("plugin runtime: ignoring invalid plugin package name in plugins.json", {
          name,
        });
        continue;
      }
      let trust: TrustTier | undefined;
      if (entry.trust !== undefined) {
        if (typeof entry.trust === "string" && VALID_TRUST_TIERS.has(entry.trust)) {
          trust = entry.trust;
        } else {
          log.warn("plugin runtime: ignoring invalid trust tier in plugins.json", {
            name,
            trust: entry.trust,
          });
        }
      }
      out.push({
        name,
        enabled: entry.enabled !== false,
        ...(trust !== undefined ? { trust } : {}),
      });
    }
    return out;
  }
  return [];
}

/** The plugin names a server start takes from `plugins.json` and from `extra` (the
 *  config list, `BROWX_PLUGINS` included), sorted. A name the file sets to
 *  `"enabled": false` is left out, whatever `extra` says. */
export function declaredPluginNames(paths: PluginPaths, extra: readonly string[]): string[] {
  const fromFile = readDeclaration(paths);
  const off = new Set(fromFile.filter((d) => !d.enabled).map((d) => d.name));
  const on = fromFile.filter((d) => d.enabled).map((d) => d.name);
  return [...new Set([...on, ...extra.filter((n) => !off.has(n))])].sort();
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
 * The operator's `trust` in `plugins.json` wins; otherwise the tier follows
 * the install recorded in the lock (see `./trust.js`). The manifest's own
 * `trust` is ignored: a plugin does not say how far to trust it. A package
 * whose `name` differs from the declared one is refused, so every listing
 * shows the name the operator installed.
 */
export function resolveDeclaredPlugin(paths: PluginPaths, decl: DeclaredPlugin): ResolveResult {
  if (decl.name.includes("\\") || !isSafePackageName(decl.name)) {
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
  const pkgJsonProblem = packagePathProblem(pkgRoot, "package.json");
  if (pkgJsonProblem) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `package.json ${pkgJsonProblem}`,
    };
  }
  let raw: PackageJsonManifest;
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        kind: "invalid-manifest",
        name: decl.name,
        error: "package.json does not hold a JSON object",
      };
    }
    raw = parsed;
  } catch (e) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `package.json is malformed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (raw.name !== undefined && raw.name !== decl.name) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `the installed package.json names itself ${JSON.stringify(raw.name)}, but the plugin is declared as "${decl.name}". Install and declare it under its own name`,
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
  let entryIsFile = false;
  try {
    entryIsFile = statSync(entryPath).isFile();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return {
        kind: "invalid-manifest",
        name: decl.name,
        error: `browxai.register points at ${manifest.register} but resolved path ${entryPath} does not exist`,
      };
    }
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `browxai.register points at ${manifest.register} which cannot be stat'd (${code ?? String(e)})`,
    };
  }
  if (!entryIsFile) {
    return {
      kind: "invalid-manifest",
      name: decl.name,
      error: `browxai.register points at ${manifest.register} which is not a regular file`,
    };
  }
  const trust = resolveTrust(paths, decl, raw.name);
  return {
    kind: "resolved",
    manifest: {
      name: decl.name,
      version: typeof raw.version === "string" && raw.version.length > 0 ? raw.version : "0.0.0",
      ...(typeof raw.description === "string" && raw.description.length > 0
        ? { description: raw.description }
        : {}),
      path: pkgRoot,
      entryPath,
      trust,
      browxai: manifest,
    },
  };
}

/** The trust tier for a resolved plugin: the operator's `plugins.json` override, else
 *  what the install recorded in the lock supports. An override to `kalebtec` stands only
 *  for a verified first-party install. */
function resolveTrust(
  paths: PluginPaths,
  decl: DeclaredPlugin,
  installedName: string | undefined,
): TrustTier {
  const entries = readLock(paths).entries;
  const entry = Object.hasOwn(entries, decl.name) ? entries[decl.name] : undefined;
  const firstParty = isVerifiedFirstParty(decl.name, entry, installedName ?? "");
  const override = clampDeclaredTrust(decl.trust, firstParty);
  if (override.rejected) {
    log.warn(
      `plugin "${decl.name}": plugins.json sets trust "${override.rejected}", but plugins-lock.json does not record a registry install of that exact @browxai/* name with an integrity hash. Using the tier the install supports.`,
    );
  }
  const source = typeof entry?.source === "string" ? entry.source : decl.name;
  return override.trust ?? inferTrustFromInstallIdentity(source, firstParty);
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
