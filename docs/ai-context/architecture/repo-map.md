# Repo map (deep)

`AGENTS.md` carries the high-level map. This page goes one level deeper for the substructure agents most often need to navigate.

## `src/`

### `src/server.ts`

MCP server composition root. **Registry composition only: no business logic.** It builds the shared `ToolHost` (via `src/tools/host-build.ts`) and hands it to each `registerXxxTools(host)` module under `src/tools/`. It does not touch a `src/page/*` handler directly; that path runs through the tool modules. Its 280-code-line ceiling (`max-lines` skipping blank lines and comments, tightened from 400) is enforced (the composition-root guard, see [`fitness-functions.md`](fitness-functions.md)); a feature that needs a server-level concern adds a tool module or a `src/util/` helper, never inline logic here.

### `src/tools/`

The per-family tool-registration layer and the composition seam between `server.ts` and the handlers. `host.ts` declares the `ToolHost` interface, the single seam `createServer` builds once and every `registerXxxTools(host)` module consumes; `host-build.ts` constructs it (closures, capability gate, the engine-selected substrate ports). The `*-tools.ts` modules own the `host.register(name, def, handler)` blocks per family; `session-registry.ts` owns the `[ref=eN]` / session-entry registry. A new tool family is one new `*-tools.ts` module plus one `registerXxxTools(host)` line in `server.ts`. Composition stays one line longer, and the existing families are untouched. Tool metadata (`capability` / `batchable` / `deep`) is **colocated at `host.register`** and the central maps are **derived** from it (RFC 0004 D2), so a tool cannot drift out of the capability/batch/deep sets.

### `src/engine/`

The engine seam. `types.ts` declares `EngineKind` (`"chromium" | "firefox" | "webkit" | "android" | "safari" | "ios-app" | "android-app" | "electron" | "macos-app" | "windows-app" | "linux-app"`) and the `EngineSubInterface` capability dimensions; `capabilities.ts` declares the per-engine `CAPABILITIES` consts; `registry.ts` is the `EngineRegistry`, the **one place an engine name appears as data**; `tool-gate.ts` is the engine-dimension gate; `adapters/` holds the real adapters + the thin `*.engine.ts` registration modules. **The seam the doctrine grows along.** A new engine is a new adapter file + a `CAPABILITIES` row + one `registerEngine(...)` registration, with no edit to `src/session/{managed,incognito,byob}.ts` or `host-build.ts` (RFC 0004 D1). The `no-engine-literal-branches` lint rule and the `ocp-engine-contract` keystone enforce it.

### `src/cli/` + `src/cli.ts`

The `browxai` bin. Subcommands: `serve` (socket mode), `tools` and `call` (the shell route), `bridge`, `doctor`, `chrome`, `init`, `plugin`, `runtime` (the runtime directory of RFC 0015, `src/cli/runtime*.ts`), and the default stdio MCP server. The bin is `dist/cli.js` after build.

The shell route is a client of a `serve --socket` daemon. It adds no capability and no listener, and it opens its connection through `connectSocketClient` in `src/sdk/transport-socket.ts`, so there is one socket client. The modules are `shell-args.ts` (parsing), `shell-input.ts` (JSON arguments from argv, standard input or a file), `shell-result.ts` (the output document and the exit codes), `shell-connect.ts`, `shell-out.ts` (`--out`), `shell-call.ts` and `shell-tools.ts`. The daemon's `tools/list` entries come from `serve-listing.ts`. A gated tool must refuse through the route exactly as over MCP, and `test/sdk/shell-route.test.ts` holds that check.

`browxai bridge` (RFC 0013) is the same kind of client for an MCP client: stdio on one side, the daemon's socket on the other. `bridge.ts` is the command (arguments, the wait for the daemon, exit codes), `bridge-relay.ts` the relay over two MCP `Transport` objects (open-request tracking, the lost-connection errors, the reconnect and its repeated handshake), `bridge-queue.ts` one direction's send queue with backpressure, and `bridge-message.ts` the few fields the relay reads. The relay runs no MCP server or client and never reads a tool name or a result. Every socket client, the bridge included, opens its connection through `connectOwnSocket` in `src/transport/socket-guard.ts`, which checks the socket's type, owner and mode first. `test/sdk/bridge.test.ts` compares what a client behind the bridge sees with what a direct socket client sees. `bridge-start.ts` is `--start`: it runs the macOS app's launcher with `login-item start`, once for each time the daemon is found missing.

`macos-app.ts` holds the one test for "browxai runs from the Browxai app" and the app's paths (launcher, `browxai` wrapper, daemon socket). `doctor-macos-app.ts`, `doctor-macos-daemon.ts` (the reachability detail of the `macos-app` row), `init.ts` (the bridge entry) and `bridge-start.ts` all decide with it. The launcher itself is `macos/launcher/main.swift`, built only by `scripts/macos/build-app.sh`.

The menu-bar app can own the operator channel's socket (`src/helper/operator-channel.ts` is the node side, which dials it). The app process and the node process are siblings under launchd: the login agent runs `browxai-launcher run`, which execs node, and the menu-bar UI is a second launcher process. So the app authenticates its peer without a parent. Four files hold the protocol side:

- `status-operator-protocol-model.swift`: the wire rules, the same limits as `operator-protocol.ts` and `operator-frames.ts`, the HMAC proofs (the app takes the protocol's `daemon` role), request parsing with an immediate refusal for anything the app does not show, and `operatorCheckAnswer`, a copy of `checkAnswer` that every outgoing answer passes.
- `status-operator-server-model.swift`: a pure state machine. One connection, the handshake, one prompt on screen at a time in arrival order, the per-class and per-session limits, each prompt's timeout from the frame capped at one hour, and a refusal for every request that gets no answer. Time is an input, so tests run timeouts without waiting.
- `status-operator-access-model.swift`: the peer decision (P1 to P5: same user, a peer pid, the pid's executable is the running app's bundled node, the app has a team, the node's code signature satisfies the Developer ID requirement for `com.kalebtec.browxai.node`), the paths under `~/Library/Application Support/Browxai/operator/`, the token format and the rotation rule (T1 to T5). The HMAC proof stays the primary check.
- `status-operator-io.swift`: the 0700 directory, the 0600 token file, the 0600 socket with stale-socket cleanup, the real peer inspector (getpeereid, the peer's audit token from `LOCAL_PEERTOKEN` with `proc_pidpath_audittoken` and `SecCodeCopyGuestWithAttributes` on `kSecGuestAttributeAudit`, falling back to `LOCAL_PEERPID` only where the option is unknown), and `OperatorServer`, which accepts on its own queue. The clock and the peer inspector are seams. The launcher links `-lbsm` for `audit_token_to_pid`.

The wiring around them:

- `status-operator-handoff-model.swift` and `status-operator-handoff-io.swift`: what `browxai-launcher run` hands the daemon. It adds `operator-channel` and the two variables only when the app has a team, the token file is valid and the socket passes browxai's own checks; it drops any inherited channel setting.
- `status-operator-host-model.swift` and `status-operator-host.swift`: the menu-bar app hosting the channel. A lock file for one owner, a fresh token per launch, the server with the `.everyKind` support set (a narrower set is a host parameter for the self-check), the `Approvals:` state, and the daemon restart on a token mismatch with its rate limit. The daemon control and the prompt sink are seams.
- `status-approval-model.swift`: the desktop app open alert's text, naming the installed app and its high-reach category.
- `status-prompt-model.swift` and `status-prompt-flow-model.swift`: every other prompt kind and scope as pure functions (title, text, buttons, Escape, accessory, owner-authentication rule, answer shapes, sanitizing and caps) and the one-alert-at-a-time flow with authentication and abandons.
- `status-prompt-coordinator.swift` and `status-prompt-alert.swift`: the coordinator that runs the flow against a presenter and the `OwnerAuthenticator`, and the thin NSAlert presenter (pop-up menu and text field accessories) and LaunchServices name lookup.

`test/fixtures/operator-channel/` holds the golden files both sides read: `test/architecture/operator-channel-golden.test.ts` in CI and `status-operator-protocol-check.swift` locally. `status-operator-server-check.swift` and `status-operator-io-check.swift` drive the machine and a real socket with a fake daemon, `status-operator-handoff-check.swift` and `status-operator-host-check.swift` the handoff and the host, `status-approval-check.swift` the desktop app alert, and `status-prompt-check.swift` every prompt kind against `prompts.json` and end to end on the real host with a fake daemon, presenter and authenticator, all part of `status-model-check.swift`.

### `src/page/`

Per-tool handlers. One file per tool. Files of note:

- `actions.ts`: click / fill / select / hover / press dispatch.
- `dom-export.ts`, `asset-export.ts`, `archive.ts`: bulk read tools.
- `a11y.ts`, `dom-walk.ts`: the snapshot pipeline.
- `bbox.ts`, `compose.ts`: geometry helpers used by `find`, `actions`, `screenshot`.
- `clock.ts`, `await_network.ts`, `coverage.ts`, `dom_diff.ts`: diagnostics and timing.
- `drop-files.ts`, `downloads.ts`: file-io capability surface.
- `canvas.ts`: canvas-app eval routing (used by figma/tldraw/excalidraw plugins).
- `clipboard.ts`, `console.ts`: read surfaces.

Each handler file ends with a `.test.ts` for unit coverage and is also covered by a keystone test in `test/`.

### `src/session/`

Session lifecycle: open/close, persistent profile vs. incognito vs. BYOB-attach, cookie jar isolation, `[ref=eN]` registry.

### `src/util/`

Cross-cutting utilities:

- `capabilities.ts`: the gate. Source of truth for default-on / off-by-default. `RETIRED_CAPABILITIES` is the reference deprecation pattern.
- `workspace.ts`: `resolveWorkspacePath` chokepoint. **All filesystem IO goes through this.**
- `secrets.ts`: secrets registration + masking at egress. `secrets-sinks.test.ts` holds the per-sink masking matrix.
- `url-sanitizer.ts`: origin allow/blocklist.
- `no-trace.test.ts`: enforces the no-trace contract (recorded session artifacts leave no trace outside the workspace).
- `deadline.ts`: anti-wedge deadlines on every tool call.
- `config.ts`, `config-store.ts`: config parsing + persistence.
- `diagnostics.ts`, `flake-check.ts`: diagnostics capability surface.

### `src/plugin/`

Plugin runtime: loader, namespace registry, `dependsOn` resolver with cycle detection, capability composition, call-graph enforcement.

### `src/sdk/`

The typed in-process / stdio-child / socket-attached SDK. Same tool registry, same gates, different transport.

### `src/policy/`

Origin policy, confirmation hooks, capability lattice.

### `src/helper/`

Shared internals for handlers (locator resolution, ActionResult builders, probe helpers).

## `packages/plugins/`

Workspace plugins:

- `example/`: minimal plugin demonstrating the v0.7 manifest contract.
- `figma/`, `tldraw/`, `excalidraw/`: first-party canvas-app adapters. Each declares `eval` + `canvas`, routes through `api.callTool("eval_js", {expr})`, and returns a structured `code:"<adapter>-not-loaded"` envelope when the host app isn't on the page.

## `harness/`

- `driving-browxai/SKILL.md`: the portable "drive browxai well" agent skill (loop discipline, anti-wedge, recovery cap).
- `adapters/claude-code/`, `adapters/codex/`, `adapters/pi/`: per-harness MCP registration and adapter notes.

## `test/`

Keystone tests against real Chromium, architecture fitness tests and SDK tests.

## `docs/`

Public documentation, published by the Astro + Starlight site in `website/`. Source of truth for the adopter contract.

## `dist/`

Build output. Regenerated by `pnpm build`. The MCP server runs from here.

## Architecture enforcement

The invariants these boundaries depend on are executable. See
[`fitness-functions.md`](fitness-functions.md) for the index of every fitness
function, custom lint rule, dependency-cruiser rule and budget, plus which law
(L1–L10) each enforces. Boundary changes verify against it (the
`test/architecture/**` lane + `pnpm depcruise`).
