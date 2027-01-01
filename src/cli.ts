#!/usr/bin/env node
// browxai canonical entrypoint. See USAGE below for the sub-command surface.
//
// All transient state lives at $BROWX_WORKSPACE (default ~/.browxai/). NEVER cwd.

// RFC 0004 P2 / D1 (SECURITY-CRITICAL): EAGERLY populate the derived
// `TOOL_CAPABILITY` / `DEEP_TOOLS` maps for every CLI sub-command. `doctor` reads
// `resolveCapabilities` without building a server, so it must reach the
// tool-metadata bootstrap; importing it here covers the whole CLI surface, not
// only the default `createServer` path.
import "./tools/tool-metadata.js";
import { createServer } from "./server.js";
// RFC 0004 P4 / D6 — the extensibility subcommands (doctor/chrome/init/serve/
// plugin) dispatch through an add-only registry. Importing the registrations
// for their side effect populates the map; `commandFor` resolves the SAME
// handler the old `switch (subcommand)` case did.
import "./cli/register-commands.js";
import { commandFor, registeredCommands, usageFor } from "./cli/command-registry.js";
import { helpTarget, wantsHelp } from "./cli/help.js";
import { firstStartLine } from "./cli/runtime-notes.js";
import { installCrashGuard } from "./cli/crash-guard.js";
import { onShutdownSignals, serveExit } from "./cli/serve-exit.js";
import { lockStdoutForMcp } from "./cli/ui/stdio-guard.js";
import { decideNoArgMode, STDIO_FLAG } from "./cli/menu-guard.js";
import { actOnChoice, completedOnceFrom, runMenu } from "./cli/menu.js";
import { resolveCliLang } from "./cli/cli-lang.js";
import { ClientWatchedStdio } from "./transport/stdio-client-watch.js";
import { log } from "./util/logging.js";
import { redactUrlForLog } from "./util/url-sanitizer.js";
import { resolveConfig } from "./util/config.js";
import { resolveWorkspace } from "./util/workspace.js";
import { PACKAGE_VERSION } from "./util/version.js";
import { CORE_TOOLS } from "./util/tool-profile.js";
import { resolveEngineSelection, UnknownEngineError } from "./engine/index.js";

const USAGE = `browxai drives a browser for an AI agent over MCP (Model Context Protocol).

Usage: browxai [subcommand]

  browxai                       start the MCP server on stdio (the default).
                                In a terminal, with no arguments and CI unset,
                                show a short menu instead.
  browxai setup [opts]          guided first-run setup wizard. Walks device,
                                command on PATH, browser, AI tools, permissions
                                and checks. --yes, --json, --device, --clients,
                                --lang, --verbose.
  browxai doctor [--verbose]    check this machine and its setup (run this
                                first). --verbose prints every check.
  browxai chrome start [opts]   launch a Chrome that browxai can attach to
                                (BYOB, bring your own browser): the installed
                                Google Chrome on the workspace profile.
                                --port N, --profile NAME, --force, --insecure,
                                --disable-background-throttling (keep timers
                                and animation frames running in a background
                                tab)
  browxai chrome login [opts]   open the same Chrome and profile with no debug
                                port, for a person to clear a bot-protection
                                challenge and sign in. Quit that Chrome when
                                done. --url URL, --profile NAME, --force
  browxai chrome stop           stop the Chrome that \`chrome start\` launched
  browxai chrome status         say whether that Chrome is still running
  browxai profile login <name> [url]
                                open a real browser (Chrome, Chromium, or Brave
                                on macOS/Linux; Chrome, Edge, or Brave on
                                Windows) on profiles/<name> with no debug port
                                or automation flags so you can sign in yourself.
                                Refuses locked profiles. [url] must be http(s)
                                without embedded credentials.
  browxai init <workspace>      one-command setup. Writes <workspace>/.mcp.json,
                                prints the setup line for each MCP client it
                                finds (Claude Code, Cursor, Codex, Claude
                                Desktop), adds browxai to the user-level config
                                of each one it can edit (prints the change,
                                merges into an existing file and keeps the old
                                copy as <config>.browxai-bak), then checks that
                                a headless session can take a snapshot. A file
                                it will not edit exits 0 with by-hand steps. A
                                read or write error exits 1, after every client
                                was tried.
                                --test-attrs a,b,...   test attribute order
                                --no-write-user-config leave client files alone
                                --write-user-config [<client>]  does nothing
                                  extra (kept for older scripts); a client
                                  limits the write to that one
                                --no-smoke             skip the snapshot check
                                --no-write             print only, write nothing
                                --verbose              print install, launcher
                                                       and node paths
  browxai serve --socket <p>    long-running server on a Unix socket, for SDK
                                clients
                                (\`createBrowxai({ endpoint: "unix:///..." })\`).
                                Off by default: you opt in by running it.
                                Refused on Windows until a signed helper
                                release is pinned.
                                --engine <kind> sets the default engine.
  browxai tools [name]          list the tools a \`serve --socket\` daemon runs
                                (name, capability, one line), or print one
                                tool's description and input schema.
                                --socket <p>, --json
  browxai call <tool> [json]    run one tool against that daemon and print one
                                JSON document. Exit 0 ok, 1 the tool failed,
                                2 usage, 3 no daemon, 4 refused by a gate.
                                --args-file <f>, --session <id>, --out <f>,
                                --force, --max-chars <n>, --timeout <ms>.
                                \`-\` reads the arguments from standard input.
                                Keep secrets out of the command line: it shows
                                up in process listings.
  browxai bridge                an MCP server on stdio that relays every message
                                to that daemon, so an MCP client drives the
                                daemon's sessions. Use it as the command of the
                                client's server entry. --socket <p> or
                                BROWX_SOCKET, --connect-timeout <ms>, --start
                                (from the macOS app: start its login agent).
                                Exit 0 the client closed, 1 internal error,
                                2 usage, 3 no daemon.
  browxai runtime <verb>        keep browxai releases side by side under one
                                launcher path that MCP clients name: install,
                                update, status, rollback, gc, uninstall.
                                \`browxai runtime --help\` lists them.
  browxai desktop permissions   check and request macOS Accessibility and Screen
                                Recording permissions for Browxai Desktop Helper
                                (operator-run only; never touches TCC or tccutil).
  browxai desktop helper <sub>  manage pinned native desktop helpers: \`install\`
                                and \`status\` (Linux and Windows; downloadable
                                release pins are not yet published).
  browxai at-rest seal          encrypt the workspace's plaintext auth_save
                                slots and profile snapshots with the key in
                                BROWX_AT_REST_KEY_FILE. Run once after setting
                                it. --json
  browxai compile <flow.yaml>   compile an RFC 0006 flow YAML file to typed
                                TypeScript (--target ts) or a standalone MCP
                                server (--target mcp). --out <path>, --force,
                                --strict-stability, --json
  browxai run <flow.yaml>       execute an RFC 0006 flow YAML file directly
                                against a running browxai daemon, or print the
                                plan with --dry-run. --param key=value,
                                --params-json <json>, --session <id>,
                                --socket <p>, --timeout <ms>,
                                --strict-stability, --dry-run, --json
  browxai validate <flow.yaml>  validate an RFC 0006 flow YAML file offline
                                without a browser or daemon (schema, locators,
                                capabilities, secrets posture, staleness).
                                --strict, --json, --max-age-days <N>,
                                --now <YYYY-MM-DD>
  browxai replay <archive.browx>
                                inspect a .browx replay archive offline and
                                check Tier (b) re-execution readiness.
                                --json, --require-reexecutable
  browxai replay diff <a> <b>   compare two .browx replay archives offline.
                                --json, --fail-on-divergence
  browxai replay flake <a> <b> [...]
                                classify flakiness across 2+ .browx archives
                                offline. --json, --fail-on-flake
  browxai plugin <sub>          install, remove, list, info, upgrade or sync
                                plugins. Everything stays in the workspace.
                                \`browxai plugin help\` lists them.

  --engine <kind>               engine for the MCP server: chromium (default),
                                firefox, webkit, android, safari, ios-app,
                                android-app, electron, macos-app, windows-app
                                or linux-app. Overrides BROWX_ENGINE.
                                android implies attach mode (real Chrome on
                                Android over adb, no BROWX_ATTACH_CDP needed).
  --stdio                       start the MCP server on stdio even in a
                                terminal, with no menu
  --version, -v                 print the browxai version
  --help, -h, help              print this text. After a subcommand, print that
                                subcommand's usage (\`browxai chrome --help\`).

  BROWX_TOOL_LIST=all           make tools/list report every tool, including the ones
                                whose capability is off (default: enabled, which lists
                                only the tools this server can run; a disabled tool
                                refuses with a hint either way).
  BROWX_TOOL_PROFILE=core       make tools/list report a short set of ${CORE_TOOLS.length} core tools,
                                your plugin tools and tool_catalog, which names the
                                rest (default: full; agy-compact lists the same
                                core set with each tool descriptor compacted under
                                1,100 B for clients with tight per-tool byte caps).
                                Every tool stays callable by name.
  BROWX_CHROMIUM_SANDBOX=on     Chromium's OS sandbox for the browsers browxai launches:
                                auto (default) turns it on when the host supports it
                                and falls back to --no-sandbox with a warning, on
                                fails a launch that cannot start it, off launches
                                without it (set off in containers to drop the warning).

All transient state lives at $BROWX_WORKSPACE (default ~/.browxai/).
`;

async function main(): Promise<void> {
  const [, , subcommand, ...rest] = process.argv;

  // Sub-command dispatch. The extensibility subcommands resolve through the
  // add-only registry; the `--version` / `--help` literal fast paths and the
  // `undefined` / `--engine` server-fallthrough stay inline (they are the bin's
  // own argv contract, not extension points). Resolving the registry FIRST keeps
  // the same precedence the old `switch` encoded by case order: a registered
  // subcommand wins, then the flag literals, then the server fallthrough.
  // Help first, for every subcommand: nothing may run when help is asked for.
  // A registered subcommand prints its own usage (`chrome start --help`,
  // `help chrome`); `plugin` has its own longer help text, so it gets its `help`
  // verb. Everything else prints the top-level text.
  const argv = process.argv.slice(2);
  if (wantsHelp(argv)) {
    const target = helpTarget(argv, (name) => commandFor(name) !== undefined);
    if (target === "plugin") process.exit(await commandFor("plugin")!(["help"]));
    process.stdout.write((target !== undefined ? usageFor(target) : undefined) ?? USAGE);
    process.exit(0);
  }
  if (subcommand !== undefined) {
    const handler = commandFor(subcommand);
    if (handler) {
      process.exit(await handler(rest));
    }
  }
  switch (subcommand) {
    case "--version":
    case "-v":
      process.stdout.write(`${PACKAGE_VERSION}\n`);
      process.exit(0);
      break;
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      process.exit(0);
      break;
    case undefined:
    case STDIO_FLAG:
      break; // fall through to the menu guard, then the MCP server
    default:
      // `--engine <kind>` / `--engine=<kind>` is a SERVER-mode flag, not a
      // subcommand — when it appears first (`browxai --engine firefox`) it lands
      // in `subcommand`, so fall through to the MCP server path (which parses the
      // full argv for it) instead of treating it as unknown.
      if (subcommand === "--engine" || subcommand.startsWith("--engine=")) break;
      // Unknown subcommand — print help and exit non-zero (don't silently start the
      // MCP server, since stdout is the MCP wire and we'd corrupt any caller's expectation).
      // The valid-subcommand list is derived from the registry so it can't drift.
      process.stderr.write(
        `unknown subcommand "${subcommand}". Valid: ${registeredCommands().join(" | ")} | (no args = start MCP server). Run \`browxai --help\` for details.\n`,
      );
      process.exit(2);
  }

  // A person at a terminal who typed `browxai` alone gets the menu. Everyone
  // else, an MCP client on piped stdio first of all, gets the server below, as
  // before the menu existed. The guard itself writes nothing.
  const mode = decideNoArgMode({
    argv,
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    env: process.env,
  });
  if (mode === "menu") {
    const deps = {
      stdout: process.stdout,
      env: process.env,
      lang: resolveCliLang({ env: process.env }).lang,
    };
    const choice = await runMenu({
      ...deps,
      stdin: process.stdin,
      version: PACKAGE_VERSION,
      completedOnce: completedOnceFrom(),
    });
    const outcome = await actOnChoice(choice, deps, {
      setup: () => commandFor("setup")!([]),
      doctor: () => commandFor("doctor")!([]),
      help: () => void process.stdout.write(USAGE),
    });
    if ("exit" in outcome) process.exit(outcome.exit);
  }

  // Default: MCP server. stdout is the MCP wire from here on, so the CLI output
  // layer goes silent before anything else runs.
  lockStdoutForMcp();
  const workspace = resolveWorkspace();
  const config = resolveConfig();
  const attachCdp = process.env.BROWX_ATTACH_CDP?.trim() || undefined;
  // Engine selection: explicit `--engine <kind>` > `BROWX_ENGINE` env > default
  // chromium (left to server.ts when this resolves undefined — byte-identical to
  // never passing browserType). An unknown engine fails loudly here, before the
  // server starts, with a structured message listing the implemented engines —
  // never a stack trace, never a silent fallback to chromium.
  let browserType;
  try {
    browserType = resolveEngineSelection(process.argv.slice(2));
  } catch (err) {
    if (
      err instanceof UnknownEngineError ||
      (err instanceof Error && err.message.includes("--engine"))
    ) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }

  log.info("starting", {
    workspace: workspace.root,
    mode: attachCdp ? "byob" : "managed",
    attachCdp: attachCdp ? redactUrlForLog(attachCdp) : undefined,
    engine: browserType ?? "chromium",
    testAttributes: config.testAttributes,
  });

  // Run by hand in a terminal, the server logs and then waits on stdin, which
  // looks like a hang. stderr only: stdout is the MCP wire.
  if (process.stdin.isTTY) {
    process.stderr.write(
      "browxai: this is an MCP server on stdio. It waits for an MCP client to connect, so there is nothing to type here.\n" +
        '  Add it to your client\'s MCP config (command: "browxai"), or run `browxai doctor` to check this machine and `browxai --help` for the other commands. Ctrl+C quits.\n',
    );
  }

  // Under the runtime launcher, the first start of a version with unread
  // Upgrading notes says so once. stderr only: stdout is the MCP wire.
  const notes = firstStartLine(process.env);
  if (notes) process.stderr.write(notes);

  const server = await createServer({ attachCdp, browserType });

  const exit = serveExit({ shutdown: server.shutdown, exit: (code) => process.exit(code) });
  onShutdownSignals((sig) => exit.signal(sig));
  installCrashGuard(exit);

  await server.start(new ClientWatchedStdio(exit.clientGone));
}

main().catch((err) => {
  // The reason goes in the message itself: a field at the end of the line is easy to miss.
  const reason = (err instanceof Error ? err.message : String(err)).trim().replace(/[.\s]+$/, "");
  log.error(`browxai could not start: ${reason}. Run \`browxai doctor\` to check this machine.`);
  process.exit(1);
});
