// `browxai init <workspace>`: bootstrap a per-app workspace.
//
// Creates `<workspace>/.browxai/` (the consumer-co-located `BROWX_WORKSPACE`),
// emits a workspace-scope `.mcp.json` snippet the user can drop into their MCP
// client, and (if the workspace has a sibling source tree) heuristically sniffs
// the most-used test attribute convention so the printed `BROWX_TEST_ATTRIBUTES`
// order is right out of the gate.
//
// Stdout is fine: CLI subcommand.

import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { capabilitiesWith } from "../util/capabilities.js";
import { CLIENT_IDS, clientsReport, detectClients, realSystem } from "./init-clients.js";
import { runSmoke, smokeChannel } from "./init-smoke.js";
import { appWrapperOf, runningAppBundle } from "./macos-app.js";
import { findInstalledChrome } from "./chrome-launch.js";
import { runtimeLauncherFor } from "./runtime-layout.js";
import { initEntries, type InitEntries } from "./init-entries.js";
import { realPaths } from "./short-command.js";
import { DEFAULT_LANG } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { joinForPlatform, resolveForPlatform } from "./init-windows.js";
import { windowsInitEntries, type WindowsInitEntries } from "./init-windows-entries.js";
import { nextSteps, windowsEntriesNote } from "./init-notes.js";
import {
  BRIDGE_ENTRY_NOTE,
  entriesNote,
  parseArgs,
  pathHasOwn,
  sniffTestAttributes,
  userConfigSweep,
  whereLines,
  WORKSPACE_FILE_NOTE,
  type InitDeps,
} from "./init-helpers.js";

export { bridgeEntry } from "./init-entries.js";
export { sniffTestAttributes, type InitDeps } from "./init-helpers.js";

/** Printed to stdout for `--help` (exit 0, from `cli.ts`) and to stderr when
 *  the arguments are wrong (exit 2). */
export const INIT_USAGE =
  "usage: browxai init <workspace> [--test-attrs a,b,...] [--no-write]\n" +
  "                                [--no-write-user-config] [--no-smoke] [--verbose]\n" +
  "  <workspace>               per-app dir that holds browxai state\n" +
  "                            (for example ~/site-docs/<app>)\n" +
  "  --test-attrs a,b,...      test attributes to try, in order, for\n" +
  "                            BROWX_TEST_ATTRIBUTES. Default: sniffed from the\n" +
  "                            source next to the workspace.\n" +
  "  --no-write                print the .mcp.json snippet and each client\n" +
  "                            change, and write nothing\n" +
  "  --no-write-user-config    leave the user-level config of Cursor, Codex and\n" +
  "                            Claude Desktop alone. By default init prints the\n" +
  "                            change to each one it finds, then writes it. An\n" +
  "                            existing file is merged and the old copy kept as\n" +
  "                            <config>.browxai-bak. A file init will not edit\n" +
  "                            (not plain JSON), or one that already has an\n" +
  "                            entry, exits 0. A read or write error exits 1,\n" +
  "                            after every client was tried.\n" +
  "  --write-user-config [<client>]\n" +
  "                            accepted for older scripts, and a no-op: writing\n" +
  "                            is already the default. With a client it limits\n" +
  "                            the write to that client, one of:\n" +
  `                            ${CLIENT_IDS.join(", ")}\n` +
  "  --no-smoke                skip the headless first-snapshot check at the end\n" +
  "                            (also skipped under --no-write)\n" +
  "  --verbose                 also print where this install, its launcher and\n" +
  "                            node are\n";

/** Create the workspace's `.mcp.json` at `mcpPath`, or return false when
 *  something is already there. A symlink to a missing file is there too.
 *  `lstat` sees it on every platform, where the exclusive flag alone follows
 *  it on Windows. */
function writeMcpJsonIfAbsent(mcpPath: string, data: string): boolean {
  if (lstatSync(mcpPath, { throwIfNoEntry: false })) return false;
  try {
    writeFileSync(mcpPath, data, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

export async function runInit(args: string[], deps: InitDeps = {}): Promise<number> {
  const opts = parseArgs(args);
  if (!opts) {
    process.stderr.write(INIT_USAGE);
    return 2;
  }
  const system = deps.system ?? realSystem();
  const workspace = resolveForPlatform(system.platform, opts.workspace, deps.cwd, system.home);
  const browxDir = joinForPlatform(system.platform, workspace, ".browxai");

  // Sniff test attrs (if not explicit).
  let testAttrs = opts.testAttrs;
  let sniffNote = "";
  if (!testAttrs) {
    const sniffed = (deps.sniffAttrs ?? sniffTestAttributes)(workspace);
    testAttrs = sniffed.attrs.join(",");
    sniffNote = sniffed.note;
  }

  // Resolve the browxai dist/cli.js path (this script's repo).
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const distCli = deps.distCli ?? resolve(__dirname, "../cli.js");
  const execPath = deps.execPath ?? process.execPath;
  // Run from a runtime, every entry names its launcher, which follows updates.
  // The path of this version's cli.js would pin the entry to it.
  const launcher = (deps.runtimeLauncher ?? runtimeLauncherFor)(distCli, process.env);
  // Run from the Browxai app, the user-level entries name the bridge, so those
  // clients share the app's daemon. Only where init runs from decides: an npm
  // install never looks for an installed app.
  const app = (deps.appBundle ?? runningAppBundle)();
  const env = { BROWX_WORKSPACE: browxDir, BROWX_TEST_ATTRIBUTES: testAttrs };
  let entries: InitEntries | WindowsInitEntries;
  if (system.platform === "win32") {
    try {
      entries = windowsInitEntries({ distCli, launcher, execPath, env, system });
    } catch (e) {
      process.stderr.write(`✗ ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  } else {
    const own = realPaths([distCli, launcher, app === undefined ? undefined : appWrapperOf(app)]);
    entries = initEntries({
      distCli,
      launcher,
      app,
      execPath,
      onPath: (deps.onPath ?? pathHasOwn)(own, system),
      env,
    });
  }
  const fromApp = app !== undefined || ("appShim" in entries && entries.appShim !== undefined);
  const server = entries.project;
  const i18n = createTranslator(deps.lang ?? DEFAULT_LANG);

  const mcpJson = {
    mcpServers: {
      browxai: {
        ...server,
        env: {
          BROWX_WORKSPACE: browxDir,
          BROWX_TEST_ATTRIBUTES: testAttrs,
        },
      },
      "browxai-attached": {
        ...server,
        env: {
          BROWX_WORKSPACE: browxDir,
          BROWX_ATTACH_CDP: "http://127.0.0.1:9222",
          // Attaching needs `byob-attach`. The list replaces the default set,
          // so the four defaults stay in it.
          BROWX_CAPABILITIES: capabilitiesWith("byob-attach"),
          BROWX_TEST_ATTRIBUTES: testAttrs,
        },
      },
    },
  };
  const mcpJsonText = JSON.stringify(mcpJson, null, 2);

  process.stdout.write(`browxai init: setting up the workspace at ${workspace}\n\n`);

  if (!opts.noWrite) {
    if (!existsSync(browxDir)) {
      mkdirSync(browxDir, { recursive: true });
      process.stdout.write(`  ✓ created ${browxDir}\n`);
    } else {
      process.stdout.write(`  ✓ ${browxDir} already exists\n`);
    }
    const mcpPath = joinForPlatform(system.platform, workspace, ".mcp.json");
    if (writeMcpJsonIfAbsent(mcpPath, mcpJsonText + "\n")) {
      process.stdout.write(`  ✓ wrote ${mcpPath} (workspace-scope MCP config)\n`);
    } else {
      process.stdout.write(
        `  ⚠  ${mcpPath} already exists, so it was left alone. Merge the snippet below into it by hand.\n`,
      );
    }
  }

  process.stdout.write(`\ntest-attributes order: ${testAttrs}\n`);
  if (sniffNote) process.stdout.write(`  ${sniffNote}\n`);
  process.stdout.write(
    `\n.mcp.json snippet (workspace-scope; pair with \`claude mcp add-json -s user\` for user-scope):\n\n${mcpJsonText}\n\n`,
  );
  process.stdout.write(
    system.platform === "win32"
      ? windowsEntriesNote(entries, distCli, i18n)
      : entriesNote(entries.form, distCli, i18n),
  );
  if (opts.verbose) process.stdout.write(whereLines({ distCli, launcher }, i18n));
  if (fromApp) process.stdout.write(WORKSPACE_FILE_NOTE);
  // The entry a user-level client config gets: the project file's server minus
  // the attach entry, never a path inside the npx cache, and the absolute form
  // for a client started from the desktop (Claude Desktop under launchd), which
  // does not get the shell's PATH. See init-entries.ts.
  if (fromApp) process.stdout.write(BRIDGE_ENTRY_NOTE);
  const found = detectClients(system);
  const reportMode =
    opts.writeUserConfig || opts.noWrite ? "none" : opts.noWriteUserConfig ? "skipped" : "auto";
  // No safe user-level entry (Windows, npx cache, no npm beside node): the hint
  // above replaces the client block, and no client config is written.
  const noUserEntry = "noUserEntry" in entries && entries.noUserEntry !== undefined;
  if (!noUserEntry) {
    process.stdout.write(clientsReport(found, entries.forClient, system, reportMode) + "\n");
  }
  const userConfigOk = noUserEntry || userConfigSweep(opts, entries, system, deps);
  process.stdout.write(nextSteps(system.platform, workspace, browxDir));
  let smokeOk = true;
  if (!opts.noSmoke && !opts.noWrite) {
    process.stdout.write("\nchecking that a headless session can take a snapshot...\n");
    const { channel, note } = smokeChannel(process.env, deps.findChrome ?? findInstalledChrome);
    if (note) process.stdout.write(`  ${note}\n`);
    const smoke = await (deps.smoke ?? runSmoke)({
      distCli,
      ...(channel ? { channel } : {}),
      lang: i18n.lang,
      verbose: opts.verbose === true,
    });
    process.stdout.write(`  ${smoke.message}\n`);
    smokeOk = smoke.ok;
  }
  return userConfigOk && smokeOk ? 0 : 1;
}
