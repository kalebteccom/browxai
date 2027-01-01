// Argument parsing, user-config writes, notes, and test-attribute sniffing
// helpers for `browxai init`.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CLIENT_IDS,
  clientInstructions,
  detectClients,
  userConfigPath,
  type ClientId,
  type ClientSystem,
  type ServerEntry,
} from "./init-clients.js";
import type { SmokeOptions, SmokeResult } from "./init-smoke.js";
import { inNpxCache, type InitEntries } from "./init-entries.js";
import { commandOnPath, realExecutable } from "./short-command.js";
import type { Lang } from "../i18n/locale.js";
import type { Translator } from "../i18n/translate.js";
import {
  applyUserConfig,
  lineDiff,
  planUserConfig,
  type UserConfigPlan,
} from "./init-user-config.js";

export interface InitOpts {
  workspace: string;
  testAttrs?: string;
  noWrite?: boolean;
  /** `--no-write-user-config`: leave every client's own config file alone. */
  noWriteUserConfig?: boolean;
  /** `--write-user-config <client>`: limit the user-level write to one client. */
  writeUserConfig?: ClientId;
  noSmoke?: boolean;
  /** `--verbose`: also print where this install, its launcher and node are. */
  verbose?: boolean;
}

/** Seams a test can replace. */
export interface InitDeps {
  system?: ClientSystem;
  smoke?: (opts: SmokeOptions) => Promise<SmokeResult>;
  /** Where the installed Google Chrome is, for the smoke check's channel. */
  findChrome?: () => string | undefined;
  /** Reads a user-level config file; undefined when it does not exist. */
  readConfig?: (path: string) => string | undefined;
  /** Writes a planned user-level config file. */
  applyConfig?: typeof applyUserConfig;
  /** The Browxai app this process runs from, or undefined outside it. */
  appBundle?: () => string | undefined;
  /** Picks the test attributes when `--test-attrs` is absent. */
  sniffAttrs?: (workspace: string) => { attrs: string[]; note: string };
  /** The runtime launcher to name when init runs from a runtime, or undefined. */
  runtimeLauncher?: (distCli: string, env: NodeJS.ProcessEnv) => string | undefined;
  /** Whether the first `browxai` on PATH is one of `own`. Defaults to a walk of
   *  the client system's PATH. */
  onPath?: (own: readonly string[], system: ClientSystem) => boolean;
  /** The language of the lines that come from the catalog. English by default;
   *  the command registration passes the one the process resolved. */
  lang?: Lang;
  /** Built `dist/cli.js` path; unset resolves relative to this module. */
  distCli?: string;
  /** Node executable path (`process.execPath` by default). */
  execPath?: string;
  /** Working directory used to resolve a relative workspace argument on Windows. */
  cwd?: string;
}

/** The real PATH walk over the client system's PATH. */
export function pathHasOwn(own: readonly string[], system: ClientSystem): boolean {
  return commandOnPath({
    pathValue: system.env.PATH,
    platform: system.platform,
    own,
    lookup: realExecutable,
  });
}

/** The line under the snippet that says how the entries name browxai. */
export function entriesNote(form: InitEntries["form"], distCli: string, i18n: Translator): string {
  if (form === "short") return `${i18n.t("init.entries.short")}\n\n`;
  if (form === "launcher") return `${i18n.t("init.entries.launcher")}\n\n`;
  const portable =
    'Portable alternative to the absolute path above, which breaks when node or the global prefix moves: { "command": "npx", "args": ["-y", "browxai"] }\n\n';
  if (!inNpxCache(distCli)) return portable;
  return `${portable}⚠  ${i18n.t("init.entries.npx-cache")}\n\n`;
}

/** `--verbose` only: where this install, its launcher and node are. */
export function whereLines(
  where: { distCli: string; launcher?: string },
  i18n: Translator,
): string {
  const lines = [i18n.t("detail.install", { path: where.distCli })];
  if (where.launcher) lines.push(i18n.t("detail.launcher", { path: where.launcher }));
  lines.push(i18n.t("detail.node", { path: process.execPath }));
  return `${lines.join("\n")}\n\n`;
}

export const BRIDGE_ENTRY_NOTE =
  "browxai runs from the Browxai app, so the user-level entries below use `browxai bridge`: " +
  "they reach the app's daemon, and its workspace, capabilities and settings apply.\n\n";

export const WORKSPACE_FILE_NOTE =
  "A project opened with the .mcp.json above runs its own browxai server with the settings in that file. " +
  "It does not use the app's daemon.\n\n";

/**
 * The user-level write. A named client (`--write-user-config <client>`) is the
 * old behaviour: any problem with it fails the run. Without one, every detected
 * client that has a config file is handled, and all of them are tried before the
 * run ends. A client browxai declines to edit (`refuse`, or a file that already
 * has a browxai entry) prints its by-hand steps and leaves the exit code alone.
 * A read or write error (EACCES, a failed rename) fails the run with exit 1.
 * `--no-write-user-config` skips the step.
 */
export function userConfigSweep(
  opts: InitOpts,
  entries: InitEntries,
  system: ClientSystem,
  deps: InitDeps,
): boolean {
  if (opts.noWriteUserConfig) return true;
  const dryRun = !!opts.noWrite;
  if (opts.writeUserConfig) {
    const id = opts.writeUserConfig;
    return writeUserConfigStep(id, entries.forClient(id), system, dryRun, deps) === "ok";
  }
  let allOk = true;
  for (const id of detectClients(system)) {
    if (userConfigPath(id, system) === undefined) continue;
    const step = writeUserConfigStep(id, entries.forClient(id), system, dryRun, deps);
    if (step === "failed") allOk = false;
  }
  return allOk;
}

/** `ok` wrote or left the file as it is, `refused` declined to edit it, `failed` hit an I/O error. */
type StepResult = "ok" | "refused" | "failed";

/** Print the change to a client's user-level config, then write it unless dryRun. */
function writeUserConfigStep(
  id: ClientId,
  entry: ServerEntry,
  system: ClientSystem,
  dryRun: boolean,
  deps: InitDeps,
): StepResult {
  let plan: UserConfigPlan;
  try {
    plan = planUserConfig(id, entry, system, deps.readConfig);
  } catch (e) {
    const path = userConfigPath(id, system) ?? "the config file";
    const code = (e as NodeJS.ErrnoException).code;
    const why =
      code === "EISDIR"
        ? "it is a folder"
        : code === "EACCES" || code === "EPERM"
          ? "permission denied"
          : `read failed${code ? `, ${code}` : ""}`;
    process.stdout.write(
      `  ✗ ${path} can't be read (${why}): add the entry by hand with:\n${clientInstructions(id, entry, system)}\n\n`,
    );
    return "failed";
  }
  if (plan.kind === "refuse") {
    process.stdout.write(`  ✗ ${plan.message}\n\n`);
    return "refused";
  } else if (plan.kind === "present") {
    process.stdout.write(`  ✓ ${plan.path} already has a browxai entry, left as it is\n\n`);
  } else {
    process.stdout.write(
      `Change to ${plan.path}:\n\n${lineDiff(plan.before, plan.after, plan.path)}\n\n`,
    );
    if (dryRun) {
      process.stdout.write("  not written (--no-write)\n\n");
    } else {
      try {
        (deps.applyConfig ?? applyUserConfig)(plan, {
          sync: system.fsync,
          platform: system.platform,
        });
      } catch (e) {
        const { code, message } = e as NodeJS.ErrnoException;
        process.stdout.write(
          code === "client-config-changed"
            ? `  ✗ ${message}\n\n`
            : `  ✗ could not write ${plan.path} (${code ?? "write failed"}): add the entry by hand with:\n${clientInstructions(id, entry, system)}\n\n`,
        );
        return "failed";
      }
      process.stdout.write(`  ✓ wrote ${plan.path}. Restart the client to pick it up.\n\n`);
    }
  }
  return "ok";
}

export function parseArgs(args: string[]): InitOpts | null {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") return null;
  const positional: string[] = [];
  let testAttrs: string | undefined;
  let noWrite = false;
  let noWriteUserConfig = false;
  let writeUserConfig: ClientId | undefined;
  let sawWriteUserConfig = false;
  let noSmoke = false;
  let verbose = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--verbose") {
      verbose = true;
      continue;
    }
    if (a === "--write-user-config") {
      sawWriteUserConfig = true;
      // A bare flag is the old opt-in with nothing to say: writing is the default.
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) continue;
      if (!(CLIENT_IDS as readonly string[]).includes(next)) return null;
      writeUserConfig = next as ClientId;
      i++;
      continue;
    }
    if (a === "--no-write-user-config") {
      noWriteUserConfig = true;
      continue;
    }
    if (a === "--no-smoke") {
      noSmoke = true;
      continue;
    }
    if (a.startsWith("--") && a !== "--test-attrs" && a !== "--no-write") return null;
    if (a === "--test-attrs") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) return null;
      testAttrs = value;
      continue;
    }
    if (a === "--no-write") {
      noWrite = true;
      continue;
    }
    positional.push(a);
  }
  // Asking for the write, bare or for one client, and for no write contradict each other.
  if (noWriteUserConfig && sawWriteUserConfig) return null;
  if (positional.length !== 1) return null;
  return {
    workspace: positional[0]!,
    testAttrs,
    noWrite,
    noWriteUserConfig,
    writeUserConfig,
    noSmoke,
    verbose,
  };
}

/**
 * Sniff a consumer codebase for which `data-*` attribute is dominant. Looks at
 * the workspace's parent dir (typical layout: `~/site-docs/<app>/` and
 * `~/Projects/<app>/`) for `src/` and counts occurrences of each conventional
 * test attribute in `.ts` / `.tsx` / `.js` / `.jsx` files. Returns the attrs in
 * descending frequency order (most-used first: `BROWX_TEST_ATTRIBUTES` is
 * first-match-wins so the dominant convention should lead).
 *
 * Best-effort and bounded: walks at most 200 source files.
 */
export function sniffTestAttributes(workspace: string): { attrs: string[]; note: string } {
  const KNOWN = ["data-testid", "data-type", "data-test", "data-cy", "data-qa", "data-test-id"];
  const counts = new Map<string, number>(KNOWN.map((a) => [a, 0]));
  const candidates = [
    workspace, // in case workspace itself is a code repo
    join(workspace, "../"), // parent: typical sibling layout
    join(workspace, "src"),
    join(workspace, "../src"),
  ].filter((d) => existsSync(d));
  if (candidates.length === 0) {
    return { attrs: KNOWN.slice(0, 5), note: "(no sibling code dir found; default order)" };
  }
  let scanned = 0;
  for (const root of candidates) {
    walk(root, 4, (file) => {
      if (scanned >= 200) return false;
      if (!/\.(t|j)sx?$/.test(file)) return true;
      scanned++;
      try {
        const text = readFileSync(file, "utf8");
        for (const a of KNOWN) {
          const re = new RegExp(`${a}=`, "g");
          const m = text.match(re);
          if (m) counts.set(a, (counts.get(a) ?? 0) + m.length);
        }
      } catch {
        /* unreadable file: skip */
      }
      return true;
    });
    if (scanned >= 200) break;
  }
  const totalHits = [...counts.values()].reduce((a, b) => a + b, 0);
  if (totalHits === 0) {
    return {
      attrs: KNOWN.slice(0, 5),
      note: "(scanned but found 0 conventional attrs; default order)",
    };
  }
  const sorted = [...counts.entries()]
    .sort(([a, av], [b, bv]) => bv - av || KNOWN.indexOf(a) - KNOWN.indexOf(b))
    .filter(([, v]) => v > 0)
    .map(([k]) => k);
  // Always keep `data-testid` as a fallback so consumers with mixed conventions don't lose it.
  if (!sorted.includes("data-testid")) sorted.push("data-testid");
  const summary = [...counts.entries()]
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k}×${v}`)
    .join(", ");
  return { attrs: sorted, note: `(sniffed ${scanned} source file(s); hits: ${summary})` };
}

/** Calls `visit` on each file under `dir`; stops the whole walk, ancestors
 *  included, once `visit` returns false. Returns false when it stopped. */
function walk(dir: string, maxDepth: number, visit: (file: string) => boolean): boolean {
  if (maxDepth < 0) return true;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return true;
  }
  for (const e of entries) {
    if (e === "node_modules" || e === ".git" || e === "dist" || e.startsWith(".")) continue;
    const full = join(dir, e);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!walk(full, maxDepth - 1, visit)) return false;
    } else if (st.isFile()) {
      if (!visit(full)) return false;
    }
  }
  return true;
}
