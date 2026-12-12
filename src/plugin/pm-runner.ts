// Package-manager process driver for the `browxai plugin` CLI — detection
// (`detectPackageManager`), the operation→argv translation (`pmArgs`), and the
// `spawn`-based runner (`runPm`) that drives `pnpm`/`npm` against the
// workspace-rooted install dir. Split out of `cli.ts` so the CLI command
// surface keeps only the verb handlers; the per-manager verb mapping itself
// lives in the add-only `package-manager.ts` adapter registry.
//
// Leaf module: imports the adapter registry + node stdlib + logging. It MUST
// NOT import from `./cli.js` (the barrel that re-exports it) — that would be an
// import cycle.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { log } from "../util/logging.js";
import {
  buildSafeCmdShimSpawn,
  findOnWin32Path,
  getEnvValue,
  isWin32DriveAbsoluteDir,
  type Win32SpawnSpec,
} from "../util/win32-fs.js";
import { type PluginPaths } from "./resolver.js";
import {
  packageManagerAdapter,
  packageManagerAdaptersByPriority,
  type PackageManager,
  type PmOperation,
} from "./package-manager.js";

// RFC 0004 P4 / D6 — the per-manager verb mapping moved to an add-only
// `PackageManagerAdapter` registry (`package-manager.ts`); `pmArgs` /
// `detectPackageManager` now resolve through it. Re-exported here so callers
// (incl. the CLI tests) keep importing `PackageManager` / `PmOperation` from
// `./cli.js` unchanged.
export type { PackageManager, PmOperation } from "./package-manager.js";

/** Emitted when neither pnpm nor npm is on PATH — actionable, names the
 *  requirement. Exported for the CLI tests. */
export const NO_PACKAGE_MANAGER_ERROR =
  "browxai plugin: no package manager found. Managing workspace plugins requires `pnpm` (preferred) or `npm` on PATH — install one (https://pnpm.io/installation or https://nodejs.org) and re-run.";

export interface PmResolveDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execPath?: string;
  readonly exists?: (path: string) => boolean;
}

/**
 * Resolve how to invoke a package manager (`pnpm` or `npm`) with fixed argv.
 * On macOS and Linux, spawns `pm` directly. On Windows (Node 22+ CVE-2024-27980),
 * prefers spawning `node.exe` directly on the JS entrypoint (`npm-cli.js` /
 * `pnpm.cjs`) or a native `.exe`, falling back to `%SystemRoot%\System32\cmd.exe
 * /d /s /c` only for `.cmd`/`.bat` shims after rejecting shell metacharacters.
 * Returns null when no executable or shim is found on Windows.
 */
export function resolvePmCommand(
  pm: string,
  args: readonly string[],
  deps: PmResolveDeps = {},
): Win32SpawnSpec | null {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return { command: pm, args };

  const env = deps.env ?? process.env;
  const execPath = deps.execPath ?? process.execPath;
  const exists = deps.exists ?? existsSync;
  const nodeDir = win32.dirname(execPath);
  const npmExecPath = getEnvValue(env, "npm_execpath", "win32");

  const pathVal = getEnvValue(env, "PATH", "win32") ?? "";
  const pathDirs = pathVal
    .split(";")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => Boolean(d) && isWin32DriveAbsoluteDir(d));

  if (pm === "npm") {
    const jsCandidates: string[] = [
      win32.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    ];
    if (npmExecPath && /npm-cli\.js$/i.test(npmExecPath)) jsCandidates.push(npmExecPath);
    for (const dir of pathDirs) {
      jsCandidates.push(win32.join(dir, "node_modules", "npm", "bin", "npm-cli.js"));
    }
    const js = jsCandidates.find((p) => exists(p));
    if (js) return { command: execPath, args: [js, ...args] };
  }

  if (pm === "pnpm") {
    const exe = findOnWin32Path("pnpm", [".exe"], env, exists);
    if (exe) return { command: exe, args };
    const jsCandidates: string[] = [];
    if (npmExecPath && /pnpm\.[cm]?js$/i.test(npmExecPath)) jsCandidates.push(npmExecPath);
    for (const dir of [nodeDir, ...pathDirs]) {
      jsCandidates.push(
        win32.join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs"),
        win32.join(dir, "node_modules", "pnpm", "dist", "pnpm.cjs"),
        win32.join(dir, "node_modules", "corepack", "dist", "pnpm.js"),
      );
    }
    const js = jsCandidates.find((p) => exists(p));
    if (js) return { command: execPath, args: [js, ...args] };
  }

  const exe = findOnWin32Path(pm, [".exe"], env, exists);
  if (exe) return { command: exe, args };

  const shim = findOnWin32Path(pm, [".cmd", ".bat"], env, exists);
  if (shim) return buildSafeCmdShimSpawn(shim, args, env);
  return null;
}

function canSpawn(cmd: string): boolean {
  let spec: Win32SpawnSpec | null;
  try {
    spec = resolvePmCommand(cmd, ["--version"]);
  } catch {
    return false;
  }
  if (!spec) return false;
  const r = spawnSync(spec.command, [...spec.args], {
    stdio: "ignore",
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return !r.error && r.status === 0;
}

/**
 * Probe for an available package manager. The adapters are walked in ascending
 * probe priority (pnpm at 0 wins — it is the project's declared manager and what
 * CI uses; npm at 1 is the fallback so `npm install -g browxai` adopters aren't
 * dead-ended with a bare ENOENT). Returns null when none is on PATH. Adding a
 * manager is a new adapter registration, not an edit here.
 */
export function detectPackageManager(
  probe: (cmd: string) => boolean = canSpawn,
): PackageManager | null {
  for (const adapter of packageManagerAdaptersByPriority()) {
    if (probe(adapter.name)) return adapter.name;
  }
  return null;
}

/** Operations that get `--ignore-scripts` on the command line. Every operation
 *  also runs with `npm_config_ignore_scripts=true` in its environment (see
 *  `runPm`). Lifecycle scripts stay off because a plugin ships built code
 *  (`browxai.register` points at it): nothing in the plugin contract needs an
 *  install-time script, and the first-party plugins publish their `dist/`. */
const SCRIPT_FREE_FLAG_OPS: ReadonlySet<PmOperation> = new Set(["add", "install"]);

/** Refuse a spec or package name that the manager would read as an option. */
export function checkPmTarget(target: string): void {
  if (target.length === 0 || target.startsWith("-")) {
    throw new Error(
      `browxai plugin: "${target}" is not a package spec. A spec names a package (\`@browxai/plugin-figma\`, \`name@1.2.3\`) or a \`file:\` path and never starts with "-".`,
    );
  }
}

/** Translate an operation (+ optional target spec) into manager argv. The
 *  target always follows `--`, so the manager reads it as a package spec. */
export function pmArgs(
  pm: PackageManager,
  op: PmOperation,
  target?: string,
): ReadonlyArray<string> {
  const adapter = packageManagerAdapter(pm);
  if (!adapter)
    throw new Error(`browxai plugin: no adapter registered for package manager "${pm}"`);
  const verb = adapter.verbs[op];
  const flags = SCRIPT_FREE_FLAG_OPS.has(op) ? ["--ignore-scripts"] : [];
  if (target === undefined) return [verb, ...flags];
  checkPmTarget(target);
  return [verb, ...flags, "--", target];
}

export async function runPm(paths: PluginPaths, op: PmOperation, target?: string): Promise<number> {
  if (target !== undefined) {
    try {
      checkPmTarget(target);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
  }
  const pm = detectPackageManager();
  if (pm === null) {
    process.stderr.write(`${NO_PACKAGE_MANAGER_ERROR}\n`);
    return 127;
  }
  // paths.installDir is workspace-rooted by construction (see
  // pluginPaths() in resolver.ts — `<workspace>/plugins/`).
  mkdirSync(paths.installDir, { recursive: true });
  // Create a stub package.json so the manager has a project root to write into.
  const stub = join(paths.installDir, "package.json");
  if (!existsSync(stub)) {
    writeFileSync(
      stub,
      JSON.stringify({ name: "browxai-plugins", version: "0.0.0", private: true }, null, 2) + "\n",
      "utf8",
    );
  }
  const args = pmArgs(pm, op, target);
  let spec: Win32SpawnSpec | null;
  try {
    spec = resolvePmCommand(pm, args);
  } catch (err) {
    process.stderr.write(`browxai plugin: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (!spec) {
    process.stderr.write(`${NO_PACKAGE_MANAGER_ERROR}\n`);
    return 127;
  }
  return new Promise<number>((resolve) => {
    const child = spawn(spec.command, [...spec.args], {
      cwd: paths.installDir,
      stdio: "inherit",
      // Lifecycle scripts stay off for every operation. `update` and `remove`
      // get it from the environment, which both managers read.
      env: { ...process.env, npm_config_ignore_scripts: "true" },
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.on("exit", (code) => resolve(code ?? 1));
    child.on("error", (err) => {
      log.error(`browxai plugin: ${pm} spawn failed — ${err.message}`);
      process.stderr.write(`${NO_PACKAGE_MANAGER_ERROR}\n`);
      resolve(127);
    });
  });
}
