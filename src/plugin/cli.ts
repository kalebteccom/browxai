// `browxai plugin` CLI subcommands: init, install, remove, list, info,
// upgrade, sync. Shells out to a package manager against the
// workspace-rooted install dir: `pnpm` when available (the project's
// native manager), falling back to `npm` for adopters who installed
// browxai with npm and have no pnpm on PATH. Never auto-restarts the
// server — every command emits a "Server restart required" advisory.
//
// Reproducibility surface:
//   - <workspace>/plugins.json         declarative truth
//   - <workspace>/plugins-lock.json    auto-generated pin + sha256
//   - <workspace>/plugins/             install dir (with node_modules/)
//
// The lock read/write/sha256 store lives in `./lock-store.js`; the
// package-manager process driver lives in `./pm-runner.js`. This module is the
// CLI command surface (the verb handlers + dispatcher) and the back-compat
// barrel: it re-exports the lock store + package-manager driver symbols so
// `./doctor-plugins.js`, `./cli.test.ts`, and other callers keep importing them
// from `./cli.js` unchanged.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkspace } from "../util/workspace.js";
import { pluginPaths, type PluginPaths } from "./resolver.js";
import { registerPluginCommand, pluginCommandFor } from "./command-registry.js";
import {
  readPluginsJson,
  UnusableDeclarationError,
  writePluginsJson,
} from "./declaration-store.js";
import { parseFileSpec } from "./file-spec.js";
import { runPluginInit } from "./init-command.js";
import { installDirDependencies, installedPackageName, localPathSpec } from "./installed-name.js";
import { inspectLock, type LockFile, readLock, writeLock } from "./lock-store.js";
import { checkPmTarget, runPm } from "./pm-runner.js";
import { ACCEPT_CHANGED_FLAG, repin } from "./repin.js";
import { inferTrustFromInstallIdentity, isVerifiedFirstParty } from "./trust.js";

// Back-compat barrel — preserve the public surface of `./cli.js` for callers
// (`./doctor-plugins.js`, `./cli.test.ts`, `./doctor-plugins.test.ts`) that
// import these symbols from here.
export type { LockEntry, LockFile } from "./lock-store.js";
export { readLock, sha256OfPackage } from "./lock-store.js";
export type { PackageManager, PmOperation } from "./pm-runner.js";
export { NO_PACKAGE_MANAGER_ERROR, detectPackageManager, pmArgs } from "./pm-runner.js";

const RESTART_NOTICE =
  "Server restart required: plugins are loaded once, when the server starts, so a change only takes effect after a fresh `browxai` start.";

/** Resolve the plugin name a registry `add` spec installs: strip a trailing
 *  `@<version>` range. (`file:` specs read the name from the directory's own
 *  package.json, see `parseFileSpec`.) The CLI logs the resolved name before
 *  writing it to plugins.json so an operator can see what was added. */
function resolveInstalledName(source: string): string {
  // The `@` after the name, past a scope's own leading `@`. An `npm:` alias
  // (`alias@npm:other@1.0.0`) installs under the alias, before the first one.
  const at = source.indexOf("@", 1);
  // e.g. `@scope/pkg@^1.0.0` → keep `@scope/pkg`
  return at === -1 ? source : source.slice(0, at);
}

/** False, with the reason on stderr, when the lock file exists and cannot be used.
 *  Writing it back would drop every pin it held, so a verb that writes the lock stops
 *  before it runs the package manager. */
function lockIsUsable(paths: PluginPaths): boolean {
  const { problem } = inspectLock(paths);
  if (!problem) return true;
  process.stderr.write(
    `browxai plugin: ${paths.lockFile} is unusable: ${problem}. Nothing was changed.\n` +
      `  Restore the file. Or audit every package in ${paths.nodeModulesDir} and run \`browxai plugin sync ${ACCEPT_CHANGED_FLAG}\` to write a new lock, ` +
      `then install each file: plugin again so the lock records its path.\n`,
  );
  return false;
}

async function cmdInstall(
  requested: string,
  acceptChanged: boolean,
  cwd?: string,
): Promise<number> {
  const ws = resolveWorkspace();
  const paths = pluginPaths(ws.root);
  try {
    checkPmTarget(requested);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  // A `file:` spec resolves against the current directory and is made absolute
  // here: the package manager runs inside the install dir and would resolve a
  // relative path from there.
  const local = localPathSpec(requested, cwd);
  const file = parseFileSpec(local, cwd);
  if (file && !file.ok) {
    process.stderr.write(`browxai plugin: cannot install "${requested}": ${file.error}\n`);
    return 1;
  }
  if (!lockIsUsable(paths)) return 1;
  // Refuse an unusable plugins.json before the package manager changes anything.
  readPluginsJson(paths);
  const spec = file ? file.spec : local;
  process.stderr.write(`browxai plugin: installing "${spec}" into ${paths.installDir}\n`);
  const before = installDirDependencies(paths);
  const code = await runPm(paths, "add", spec);
  if (code !== 0) {
    process.stderr.write(`browxai plugin: install failed (exit ${code})\n`);
    return code;
  }
  // Persist into plugins-lock.json, then plugins.json. The trust tier reads
  // the pinned entry: the recorded spec and the registry integrity.
  const lock = readLock(paths);
  const nameInSpec = resolveInstalledName(spec);
  const name = file ? file.name : installedPackageName(paths, { spec, nameInSpec, before, lock });
  if (name === null) {
    process.stderr.write(
      `browxai plugin: cannot tell which package "${spec}" installed, so plugins.json and the lock were not changed. ` +
        `Check ${join(paths.installDir, "package.json")} and remove the dependency it added. ` +
        `Then install the plugin by its package name, or from a directory with \`file:<dir>\`.\n`,
    );
    return 1;
  }
  const { entry: pinned, held } = repin(paths, lock, name, { source: spec, acceptChanged });
  if (held) return 1;
  writeLock(paths, lock);
  const data = readPluginsJson(paths);
  const trust = inferTrustFromInstallIdentity(
    spec,
    isVerifiedFirstParty(name, pinned ?? undefined),
  );
  data.plugins[name] = { enabled: true, ...(trust === "local" ? { trust: "local" } : {}) };
  writePluginsJson(paths, data);
  process.stderr.write(
    `browxai plugin: installed ${name}@${pinned?.version ?? "?"} (trust=${trust})\n`,
  );
  process.stderr.write(`browxai plugin: ${RESTART_NOTICE}\n`);
  return 0;
}

async function cmdRemove(name: string): Promise<number> {
  const ws = resolveWorkspace();
  const paths = pluginPaths(ws.root);
  if (!lockIsUsable(paths)) return 1;
  readPluginsJson(paths);
  process.stderr.write(`browxai plugin: removing "${name}"\n`);
  const code = await runPm(paths, "remove", name);
  if (code !== 0) {
    process.stderr.write(`browxai plugin: remove failed (exit ${code})\n`);
    return code;
  }
  const data = readPluginsJson(paths);
  delete data.plugins[name];
  writePluginsJson(paths, data);
  const lock = readLock(paths);
  delete lock.entries[name];
  writeLock(paths, lock);
  process.stderr.write(`browxai plugin: removed ${name}\n`);
  process.stderr.write(`browxai plugin: ${RESTART_NOTICE}\n`);
  return 0;
}

function cmdList(): number {
  const ws = resolveWorkspace();
  const paths = pluginPaths(ws.root);
  const data = readPluginsJson(paths);
  const lock = readLock(paths);
  const names = Object.keys(data.plugins).sort();
  if (names.length === 0) {
    process.stdout.write("browxai plugin: no plugins declared\n");
    return 0;
  }
  process.stdout.write(`browxai plugin: ${names.length} declared\n`);
  for (const name of names) {
    const entry = data.plugins[name]!;
    const pin = lock.entries[name];
    const installed = pin ? `${pin.version}` : "(not installed)";
    const enabled = entry.enabled === false ? " [disabled]" : "";
    const trust = entry.trust ? ` trust=${entry.trust}` : "";
    process.stdout.write(`  - ${name}@${installed}${trust}${enabled}\n`);
  }
  return 0;
}

function cmdInfo(name: string): number {
  const ws = resolveWorkspace();
  const paths = pluginPaths(ws.root);
  const data = readPluginsJson(paths);
  const lock = readLock(paths);
  const entry = data.plugins[name];
  if (!entry) {
    process.stderr.write(`browxai plugin: "${name}" is not declared in plugins.json\n`);
    return 1;
  }
  const pkgJsonPath = join(paths.nodeModulesDir, name, "package.json");
  let manifestSummary: unknown = null;
  if (existsSync(pkgJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        name?: string;
        version?: string;
        description?: string;
        browxai?: unknown;
      };
      manifestSummary = {
        name: parsed.name,
        version: parsed.version,
        description: parsed.description,
        browxai: parsed.browxai,
      };
    } catch {
      manifestSummary = { error: "package.json malformed" };
    }
  }
  const info = {
    declared: entry,
    lock: lock.entries[name] ?? null,
    manifest: manifestSummary,
    notes:
      manifestSummary === null
        ? "Not installed. Run `browxai plugin install` or `browxai plugin sync`."
        : null,
  };
  process.stdout.write(JSON.stringify(info, null, 2) + "\n");
  return 0;
}

/** Re-pin each name from its recorded source. Returns how many pins were held back. */
function repinAll(
  paths: PluginPaths,
  lock: LockFile,
  names: readonly string[],
  acceptChanged: boolean,
): number {
  return names.filter(
    (n) => repin(paths, lock, n, { source: lock.entries[n]?.source ?? n, acceptChanged }).held,
  ).length;
}

async function cmdUpgrade(name: string | undefined, acceptChanged: boolean): Promise<number> {
  const ws = resolveWorkspace();
  const paths = pluginPaths(ws.root);
  if (!lockIsUsable(paths)) return 1;
  process.stderr.write(`browxai plugin: ${name ? `upgrading ${name}` : "upgrading all"}\n`);
  const code = await runPm(paths, "update", name);
  if (code !== 0) {
    process.stderr.write(`browxai plugin: upgrade failed (exit ${code})\n`);
    return code;
  }
  // Re-pin the lock for affected entries.
  const lock = readLock(paths);
  const targets = name ? [name] : Object.keys(lock.entries);
  const held = repinAll(paths, lock, targets, acceptChanged);
  writeLock(paths, lock);
  process.stderr.write(`browxai plugin: ${RESTART_NOTICE}\n`);
  return held > 0 ? 1 : 0;
}

async function cmdSync(acceptChanged: boolean): Promise<number> {
  const ws = resolveWorkspace();
  const paths = pluginPaths(ws.root);
  const data = readPluginsJson(paths);
  const declared = Object.keys(data.plugins);
  if (declared.length === 0) {
    process.stdout.write("browxai plugin: nothing to sync (no plugins declared)\n");
    return 0;
  }
  // With the flag the operator accepts what is installed, so a new lock is written.
  if (!acceptChanged && !lockIsUsable(paths)) return 1;
  process.stderr.write(`browxai plugin: syncing ${declared.length} declared plugin(s)\n`);
  // Run a single bare `install` so the package manager reconciles
  // everything against the install dir's package.json (covers file:
  // entries, whose original spec we don't know).
  const code = await runPm(paths, "install");
  if (code !== 0) {
    process.stderr.write(`browxai plugin: sync install failed (exit ${code})\n`);
    return code;
  }
  // Refresh lock for everything.
  const lock = readLock(paths);
  const held = repinAll(paths, lock, declared, acceptChanged);
  writeLock(paths, lock);
  if (held > 0) {
    process.stderr.write(
      `browxai plugin: sync kept the old pin of ${held} changed plugin(s), listed above. ${RESTART_NOTICE}\n`,
    );
    return 1;
  }
  process.stderr.write(`browxai plugin: sync done. ${RESTART_NOTICE}\n`);
  return 0;
}

function help(): number {
  process.stdout.write(
    `Usage: browxai plugin <subcommand>\n\n` +
      `  install <pkg>     install a plugin from npm or file:./path into the workspace\n` +
      `  remove <pkg>      remove a plugin\n` +
      `  list              list declared plugins\n` +
      `  info <pkg>        full manifest + lock entry for one plugin\n` +
      `  upgrade [<pkg>]   upgrade one plugin (or all when omitted)\n` +
      `  sync              reconcile installed node_modules with plugins.json\n` +
      `  init <name>       scaffold a new plugin package (writes files, installs nothing)\n\n` +
      `install, upgrade and sync keep the old pin and exit 1 when a plugin's files changed at the\n` +
      `same version. Pass ${ACCEPT_CHANGED_FLAG} to pin the new contents after you audit them.\n\n` +
      `Every command except init writes to <workspace>/. Plugins are loaded once, when the\n` +
      `server starts, so restart the server after any change.\n`,
  );
  return 0;
}

// RFC 0004 P4 / D6 — the extensibility verbs are an add-only registry. Each
// handler owns its OWN argument validation (the install/remove/info missing-arg
// checks the old `case` performed) and returns the SAME exit code, so the
// dispatch in `runPlugin` is a pure registry lookup. Adding a verb is one
// `registerPluginCommand(...)` line here, not a new `switch` arm.
/** Split ACCEPT_CHANGED_FLAG off a verb's arguments. */
function takeAcceptChanged(args: readonly string[]): {
  acceptChanged: boolean;
  rest: readonly string[];
} {
  const rest = args.filter((a) => a !== ACCEPT_CHANGED_FLAG);
  return { acceptChanged: rest.length < args.length, rest };
}

registerPluginCommand("install", (args, cwd) => {
  const { acceptChanged, rest } = takeAcceptChanged(args);
  if (!rest[0]) {
    process.stderr.write("browxai plugin install: missing <pkg> argument\n");
    return 1;
  }
  return cmdInstall(rest[0], acceptChanged, cwd);
});
registerPluginCommand("remove", (rest) => {
  if (!rest[0]) {
    process.stderr.write("browxai plugin remove: missing <pkg> argument\n");
    return 1;
  }
  return cmdRemove(rest[0]);
});
registerPluginCommand("list", () => cmdList());
registerPluginCommand("info", (rest) => {
  if (!rest[0]) {
    process.stderr.write("browxai plugin info: missing <pkg> argument\n");
    return 1;
  }
  return cmdInfo(rest[0]);
});
registerPluginCommand("upgrade", (args) => {
  const { acceptChanged, rest } = takeAcceptChanged(args);
  return cmdUpgrade(rest[0], acceptChanged);
});
registerPluginCommand("sync", (args) => cmdSync(takeAcceptChanged(args).acceptChanged));
// `init` writes a new package into the caller's directory. It never touches the
// workspace, the package manager or the network.
registerPluginCommand("init", (rest, cwd) => runPluginInit(rest, cwd));

/** CLI dispatcher — invoked by `src/cli.ts` for the `plugin` subcommand. The
 *  help branch (no verb / `help` / `--help` / `-h`) and the unknown-verb
 *  diagnostic stay inline — they are the subcommand's fixed contract; the
 *  extensibility verbs resolve through the add-only registry above. */
export async function runPlugin(args: ReadonlyArray<string>, cwd?: string): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    return help();
  }
  const handler = pluginCommandFor(sub);
  if (handler) {
    try {
      return await handler(rest, cwd);
    } catch (err) {
      if (!(err instanceof UnusableDeclarationError)) throw err;
      process.stderr.write(`browxai plugin: ${err.message}\n`);
      return 1;
    }
  }
  process.stderr.write(`browxai plugin: unknown subcommand "${sub}"\n`);
  help();
  return 2;
}
