// CLI subcommand registrations (RFC 0004 P4 / D6) — the one place the
// extensibility subcommands are wired into the registry. Importing this module
// for its side effect populates `command-registry.ts`'s map; `cli.ts` then
// dispatches through `commandFor(subcommand)` instead of a `switch`.
//
// Adding a subcommand is add-only: write its `runXxx(rest)` handler, then add a
// single `registerCommand("xxx", runXxx)` line here — no edit to the dispatch in
// `cli.ts`. Each registration binds the SAME handler the old `case` invoked, so
// the dispatch is byte-identical.

import { registerCommand } from "./command-registry.js";
import { processCliLang } from "./cli-lang.js";
import { runSetup, SETUP_USAGE } from "./setup.js";
import { runDoctor, DOCTOR_USAGE } from "./doctor.js";
import { runChrome, CHROME_USAGE } from "./chrome.js";
import { runProfile, PROFILE_USAGE } from "./profile.js";
import { runInit, INIT_USAGE } from "./init.js";
import { runServe, SERVE_USAGE } from "./serve.js";
import { runCall, CALL_USAGE } from "./shell-call.js";
import { processIo } from "./shell-io.js";
import { runTools, TOOLS_USAGE } from "./shell-tools.js";
import { processBridgeIo, runBridge, BRIDGE_USAGE } from "./bridge.js";
import { runRuntime, RUNTIME_USAGE } from "./runtime.js";
import { runDesktop, DESKTOP_USAGE } from "./desktop.js";
import { runAtRest, AT_REST_USAGE } from "./at-rest.js";
import { runCompile, COMPILE_USAGE } from "./compile.js";
import { runFlowCli, RUN_USAGE } from "./run.js";
import { runValidateCli, VALIDATE_USAGE } from "./flow-validate.js";
import { runReplayCli, REPLAY_USAGE } from "./replay-inspect.js";
import { runPlugin } from "../plugin/cli.js";

// Each handler consumes `rest` (`runDoctor` reads `--verbose`). `doctor`, `init` and
// `runtime` also get the language the process resolved, for their catalog lines. `tools` and `call` are the
// shell route: clients of a `serve --socket` daemon, with no listener of their own.
// `bridge` is the same kind of client for an MCP client: stdio on one side, the daemon's
// socket on the other.
// `runPlugin` accepts a `ReadonlyArray<string>`, which `string[]` satisfies.
// The third argument is the text `browxai <name> --help` prints. `plugin` has
// none: it prints its own help when `cli.ts` hands it the `help` verb.
registerCommand("setup", (rest) => runSetup(rest, { lang: processCliLang() }), SETUP_USAGE);
registerCommand("doctor", (rest) => runDoctor(rest, { lang: processCliLang() }), DOCTOR_USAGE);
registerCommand("chrome", (rest) => runChrome(rest), CHROME_USAGE);
registerCommand("profile", (rest) => runProfile(rest), PROFILE_USAGE);
registerCommand("init", (rest) => runInit(rest, { lang: processCliLang() }), INIT_USAGE);
registerCommand("serve", (rest) => runServe(rest), SERVE_USAGE);
registerCommand("tools", (rest) => runTools(rest, processIo(processCliLang())), TOOLS_USAGE);
registerCommand("call", (rest) => runCall(rest, processIo(processCliLang())), CALL_USAGE);
registerCommand(
  "bridge",
  (rest) => runBridge(rest, processBridgeIo(processCliLang())),
  BRIDGE_USAGE,
);
registerCommand("runtime", (rest) => runRuntime(rest, { lang: processCliLang() }), RUNTIME_USAGE);
registerCommand("desktop", (rest) => runDesktop(rest), DESKTOP_USAGE);
registerCommand("at-rest", (rest) => runAtRest(rest), AT_REST_USAGE);
registerCommand("compile", (rest) => runCompile(rest), COMPILE_USAGE);
registerCommand("run", (rest) => runFlowCli(rest), RUN_USAGE);
registerCommand("validate", (rest) => runValidateCli(rest), VALIDATE_USAGE);
registerCommand("replay", (rest) => runReplayCli(rest), REPLAY_USAGE);
registerCommand("plugin", (rest) => runPlugin(rest, process.cwd()));
