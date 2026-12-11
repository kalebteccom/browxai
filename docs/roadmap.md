# browxai roadmap

> What we plan to build next, in order, and what we do not plan to build. Written against v0.17.1 on 2026-11-16, updated for v0.19.0 on 2026-11-22 and refreshed for v0.29.1 on 2026-12-11. The measured figures in items 1, 2 and 4 stay dated to the version that produced them. It is a plan, and an item can move or drop when evidence changes. Dates are not promised.

## What browxai is for

browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools. The agent gets a compact page view, ranked `find` results and a structured `ActionResult` after every action. Everything past reading, navigating and acting starts off, each behind its own capability with a test that proves the gate blocks. It runs on your machine, over MCP or a typed TypeScript SDK, and works with any MCP client.

## Ranked list

Ranked by value over cost, then by fit with the capability-gated posture. Size is S (days), M (a few weeks) or L (a month or more, or needs hardware we do not have in CI).

| #   | Item                                         | Size | Status                                            |
| --- | -------------------------------------------- | ---- | ------------------------------------------------- |
| 1   | List only the tools whose capability is on   | S    | Shipped (default since 0.18.0)                    |
| 2   | A lean core tool profile, then lazy loading  | M    | Opt-in shipped; lazy loading open                 |
| 3   | A shell route for agents with shell access   | M    | Shipped in 0.19.0                                 |
| 4   | Measured numbers and a checked first run     | S    | Done                                              |
| 5   | SDK calls that return the tool result        | S/M  | Shipped in 0.18.0                                 |
| 6   | Dated evidence for every engine              | M    | Table built; hardware rows open                   |
| 7   | `ios-app` against a real WebDriverAgent      | L    | Plan and script written; hardware runs open       |
| 8   | A reference deployment for containers and CI | M    | Guide built; compose file and smoke test open     |
| 9   | Replay player panels (RFC 0007, phase 4)     | M    | Draft schema only; loader not built               |
| 10  | Plugin ecosystem growth                      | M    | First-plugin guide built; scaffold not built      |
| 11  | An optional natural-language action layer    | L    | Parked; waits for an owner decision               |
| 12  | Signed macOS app (RFC 0012)                  | L    | Shipping                                          |
| 13  | Windows native app (RFC 0028)                | L    | Foundations and settings window built, unreleased |

### Chromium sandbox for browsers browxai launches (decided: option (c), built)

This item had no number because it needed a decision before it needed work. The owner chose option (c) and it shipped in 0.20.0.

- **Decision.** Turn Chromium's OS sandbox on by default for the browsers browxai launches through Playwright when the process is not root and the host supports it. Fall back to `--no-sandbox` with a loud warning when it cannot. Keep `--no-sandbox` available for containers.
- **What shipped.** A `chromiumSandbox` config key and `BROWX_CHROMIUM_SANDBOX` env var with `auto` (default), `on` and `off`. `auto` asks for the sandbox unless the process is root or runs in a container, or the Linux kernel blocks unprivileged user namespaces and the browser is the bundled Chromium or the headless shell (an installed Chrome is tried, because it has its own helper and AppArmor profile). It retries once without the sandbox when a launch fails with an error that names it, and remembers the failure for the rest of the process. `on` fails the launch when the sandbox cannot start. `off` is the old behavior. The key is a policy key, so a saved layer cannot go below the environment's level. `browxai doctor` has a `chromium-sandbox` row. The README, the threat model, the adopter security page, the containers guide and the tool reference describe it. It shipped with a CHANGELOG entry that starts "Behavior change".
- **Options that were weighed.**
  - (a) Keep it off and documented. Containers need nothing extra.
  - (b) Add an opt-in `chromiumSandbox` config key, default off.
  - (c) Turn it on by default when the process is not root and the host supports it, with a loud fallback message when it cannot, and keep `--no-sandbox` available for containers. Chosen.
- **Not verified.** No real run on a Linux host with the sandbox on, in a container with user namespaces enabled, or under an AppArmor policy that restricts them. The error-message matching comes from Chromium's and Playwright's wording, not from a captured failure. The Woodpecker lane runs as root and keeps the old launch. The release workflow's keystone run is non-root on ubuntu-latest with no container, so `auto` tries the sandbox or skips it on the host's AppArmor and user-namespace facts. Windows is not verified: `auto` tries the sandbox there and has no launch-time failure signal for a restricted environment.
- **Done when.** A keystone run on a non-root Linux user shows a launched browser with the sandbox on (for example from `chrome://sandbox`), and one on a host with user namespaces blocked shows the retry warning and a working session. That needs a machine to run on and is not scheduled.

### 1. List only the tools whose capability is on (S, opt-in in 0.17.0, default in 0.18.0)

- **What.** `toolList` (`BROWX_TOOL_LIST`) shipped in 0.17.0 as an opt-in. With `enabled`, `tools/list` leaves out a tool when its capability is off. A call to a hidden tool still reaches the gate and returns the refusal that names the capability to grant. The owner decided to flip the default to `enabled`, and 0.18.0 does it as a documented behavior change. `toolList: all` or `BROWX_TOOL_LIST=all` brings back the full listing.
- **Measured.** Published browxai@0.17.1, `tools/list` over stdio on a Linux CI box, from the manual workflow `.woodpecker/first-run.yml`. Tokens are characters divided by 4, an estimate.

| Capabilities        | `toolList` | Tools | Characters | Tokens (est.) |
| ------------------- | ---------- | ----- | ---------- | ------------- |
| default four        | `all`      | 209   | 270,977    | about 67,700  |
| default four        | `enabled`  | 163   | 204,761    | about 51,200  |
| 21 of 23 documented | either     | 209   | 270,977    | about 67,700  |

- **Why.** The table was measured on 0.17.1, where unset meant `all`. `enabled` lists 46 fewer tools and 24 percent fewer characters for a default user. The earlier estimate was 25 to 30 percent, so the figure is now measured. With 21 of the 23 documented capabilities on, both modes list all 209 tools. The other two capabilities need a daemon socket, which the run did not have.
- **Risk.** Low. The capability set is fixed at server start, so the listing does not change mid-session and no list-changed notice is needed. A client that pinned a tool name sees it vanish until the capability is granted, so the refusal text and the troubleshooting page must still explain it. Flipping the default changes what every default user sees in `tools/list`, so that step ships as a minor with a CHANGELOG note that starts with "Behavior change".
- **Done.** The opt-in shipped with a test of the filtered listing and an unchanged refusal for a hidden tool called by name. The default flipped in 0.18.0, with tests that the default listing leaves out `eval_js`, keeps the tools of the four default capabilities, and still refuses a hidden tool called by name.
- **Next.** Nothing for this item. Item 2 narrows the same listing further.

### 2. A lean core tool profile, then lazy loading (M, opt-in shipped in 0.18.0, a second profile in 0.29.0, lazy loading open)

- **Status.** The core profile shipped in 0.18.0 as an opt-in: `toolProfile` (`BROWX_TOOL_PROFILE`), `full` by default and `core` on request. The core set is the 24 tools of RFC 0010, frozen in `src/util/tool-profile.ts`. Plugin tools stay listed, `open_session` is not in the set, and a `tool_catalog` tool names what the listing leaves out. A tool the profile omits still answers a call by name through the same gate. A test pins the core listing under 40 percent of the full one. Measured on the published 0.19.0 by `.woodpecker/first-run.yml` (tokens are characters divided by 4, an estimate): the core listing has 25 tools, the 24 core tools (46,030 characters) plus `tool_catalog` (407), 46,473 characters in all, about 11,600 tokens. That is 22.7 percent of the default `enabled` listing (163 tools, 204,946 characters) and 17.1 percent of the full list (209 tools, 270,977 characters), with 138 fewer tools than the default. One `tool_catalog` call replies with 35,285 characters (about 8,800 tokens) naming 185 tools, about 76 percent of the core listing, so `tool_catalog` takes an optional `capability` argument that returns one group of the omitted tools. Not measured yet: whether common clients can call a name that is not listed. Lazy loading and the default flip stay open. A second opt-in profile, `agy-compact` (`BROWX_TOOL_PROFILE=agy-compact`, 0.29.0), is for MCP clients with a tight budget, such as Antigravity ACP. It lists the 24 core tools, plugin tools and `tool_catalog` (at most 30 tools), with trimmed descriptions and prose-stripped schemas so each tool descriptor fits within 1,100 UTF-8 bytes. `browxai bridge` takes `--tool-profile` and `BROWX_TOOL_PROFILE` as a client-side projection, and the `Browxai.app` Tools pane (unreleased) chooses the profile. The default is still `full`.
- **What.** A config key and an environment variable to pick the tool profile, with two values, full (today) and core. The core profile lists about 25 to 35 tools: session control, `navigate`, `snapshot`, `find`, the basic actions, `wait_for`, `screenshot`, `console_read`, `network_read`, the `verify_*` family and `batch`. A profile could add named groups, such as storage. Lazy loading, where the server announces more tools on demand, comes after, and only for clients that honour list-changed notices.
- **Why.** Item 1 trims the listing by 24 percent, measured. What remains is 163 tools and 204,946 characters (measured on 0.19.0), and the core profile lists 46,473, a further cut of about 77 percent. Agents that only need to open a page and click should not carry the schemas for HAR, heap snapshots and canvas gestures. The 0.15.0 trim already took 18 percent out of the descriptions, and in the 209-tool listing the input schemas (149,630 characters) are larger than the descriptions (109,909). The largest single tools are `open_session` (12,221 characters), `click` (4,008), `emulate_usb` (3,052), `asset_export` (3,050), `emulate_bluetooth` (3,025) and `scroll` (2,989). That figure for `open_session` matches the one RFC 0010 derived (about 12,200).
- **Measured.** RFC 0010 estimated about 45,000 characters for the core listing and about 24,000 for one full `tool_catalog` reply. The first-run workflow measured 46,473 (3 percent above the estimate) and 35,285 (47 percent above), both on the published 0.19.0. The listing the profile itself produces is pinned in the budget test below.
- **Risk.** Medium. The new config key is an additive change to the stable surface. Which tools are core is a product call. The default stays full until measurements show core loses nothing, and flipping the default is a later, announced change. A profile only narrows the listing, so it never grants a capability.
- **Done.** The core profile lists under 50,000 characters (measured: 46,473, about 11,600 tokens). A fitness test fails if the core listing grows past its budget. The tool reference documents the profile and its groups. The capability-testbed drives every core tool.
- **First PR.** The core set as a frozen constant, the config key and environment variable wired to the listing filter from item 1, the budget test, and docs. The default stays full, so nothing changes for anyone who does not opt in.

### 3. A shell route for agents with shell access (M, shipped in 0.19.0)

- **Status.** Shipped in 0.19.0, as RFC 0011 specifies. `browxai tools` lists the tools a `serve --socket` daemon runs (name, capability, one line), and `browxai call TOOL [ARGS]` runs one tool against it and prints one JSON document (`isError`, `data` or `text`, `images`, `truncated`). Exit codes 0 to 4 tell a shell what happened: 0 ok, 1 the tool failed, 2 usage, 3 daemon unreachable, 4 refused by a capability gate. Arguments come inline, from standard input or from a file, so a secret never has to be in argv. The daemon's `tools/list` now carries real one-line descriptions and each tool's capability. The `driving-browxai` skill has a section for agents with shell access, and the guide is "Drive browxai from a shell". On macOS, `browxai tools` and `browxai call` target the running `Browxai.app` daemon socket when neither `--socket` nor `BROWX_SOCKET` is set (0.29.0).
- **What.** Two new subcommands: one prints the tool names with one-line descriptions, the other runs one tool by name with JSON arguments against a server started with `browxai serve --socket` and prints the result. A skill file teaches the loop, so an agent with shell access pays for a short skill and no tool schemas.
- **Why.** An agent with a shell can call a command line, and a short skill file takes less context than 209 schemas. The pieces existed: the socket server, the SDK's socket connection, and the `driving-browxai` skill under `harness/`. Item 2 shrinks the MCP route and this item adds a second one.
- **Risk.** Medium. Each command is a new process, so session state lives in the `serve --socket` daemon. The socket is owner-only (`0600`) and the route goes through the same handlers, so the gates, origin rules and secret masking apply unchanged. No new network listener, and the commands never start the daemon.
- **Done.** A documented page, a skill section that uses it, and a keystone test that opens a session, snapshots and clicks through the new subcommand, plus tests that a gated tool refuses through it exactly as it does over MCP.
- **Not measured yet.** The cost of one command (a Node start and an MCP handshake), the size of a typical `snapshot`, `find` and `network_read` result against the 40,000 character default cap, and two commands on one session at the same moment. The guide says to run calls on one session one at a time until that is tested.

### 4. Measured numbers and a checked first run (S, done)

- **What.** A manual workflow, `.woodpecker/first-run.yml`, installs the published package into an empty directory, follows the getting-started page, takes a first snapshot over MCP stdio and measures `tools/list`. Run against browxai@0.17.1 on a Linux CI box.
- **Measured.**
  - `tools/list`: the table under item 1. The 209-tool listing splits into descriptions 109,909 characters and input schemas 149,630.
  - Clean install: `npm install browxai` took about 6 seconds, 110 packages and 61.5 MB in `node_modules`.
  - Browser fallback download: about 313 MB, about 680 MB on disk.
  - First snapshot: about 1.2 seconds from a cold start through MCP stdio, about 0.5 seconds for the first snapshot `init` takes.
- **Why.** The README says "token-efficient" and now the repo holds a figure for the listing cost, with the command that produced it. Anyone can rerun the workflow.
- **Risk.** Low. Tokens are characters divided by 4, an estimate, and times are from one box. No claim of being faster or cheaper than another tool goes in, because there is no like-for-like method.
- **Left out.** Snapshot size on three fixed fixture pages, a test that fails when a figure grows past a budget, and a README line that links to the figures. Item 2 adds the budget test for the core listing.

### 5. SDK calls that return the tool result (S/M, shipped in 0.18.0)

- **What.** `browxai.extract()` in the SDK returned `{ content, data }`, where `data` is the tool's own result `{ ok, data, ... }`, so a script read `result.data.data.title`. The owner decided to change every tool-calling method, in place, to resolve to the tool's own result. A script reads `result.data.title`, and a failure is `{ ok: false, failure }` at the top level. There is no client option and no second method name, so the old shape is gone and cannot be switched back on.
- **The rule.** One text item resolves to its JSON parsed (an object or an array), or to the string when it is not JSON. A result with an image or several content items (an inline `screenshot`) keeps `{ content, data? }`, so the raw MCP content stays reachable. Errors are unchanged.
- **Why.** It is the first thing a script author writes, and the doubled `data` read like a mistake.
- **Risk.** Medium. The return shape of an SDK method is part of the stable surface, so this breaks scripts that read `result.data.data` or `result.content[0].text`. It ships in 0.18.0 as a documented behavior change, with a before and after snippet and an upgrade line in the changelog.
- **Status.** Shipped in 0.18.0. The change, the README example, the SDK tests and the tool-reference section ("SDK return values") landed together, after a patch release that was cut first.

### 6. Dated evidence for every engine (M, table built, hardware rows open)

- **Status.** The "Engine evidence" table is in the tool reference, with one row per engine plus rows for the `ios-app` real-device probe and the physical `android-app` path. Its own note lists refreshes in each release PR through 0.28.0. The CI rows (`chromium`, `firefox`, `webkit`, `linux-app`) take the release date. The hardware rows are stale: `macos-app` has a live signed-app pass dated 2026-12-02 on 0.24.0 (macOS 26.5.0 arm64), `ios-app (real device)` is the 2026-11-24 probe, `android-app` has an emulator run from 0.11.0, and `safari` and `electron` have no recent run. The `windows-app` row and the two Android real-phone rows (`android`, `android-app` physical device) say `not run`, and the `ios-app (real device)` row is dated 2026-11-24. Not done: the Android emulator run, a macOS run of `safari`, and a Windows hardware run of `windows-app`.
- **What.** A table in the tool reference with, for each of the eleven engines, what ran, on which version, on what date, and how to rerun it. Then close the cheapest gaps: an Android emulator run of the `android` engine, a macOS run of `safari` and `macos-app`, and a Windows hardware run of `windows-app`.
- **Why.** CI runs Chromium, Firefox, WebKit, and `linux-app` (Xvfb + AT-SPI2). The `android`, `safari`, `macos-app`, `windows-app`, and `electron` hardware lanes run by hand, and the Electron evidence is one app on one machine.
- **Risk.** Low for the table. Medium for new runs, since emulators and macOS/Windows runners are slow and flaky. A run that cannot stay green nightly stays a documented manual run.
- **Done.** Every engine row has a date within the last release and a command. Claims in the README match the table.
- **First PR.** The table, filled from the latest testbed report, with blanks marked "not run".

### 7. `ios-app` against a real WebDriverAgent (L)

- **Status.** Device-path code (RFC 0014 S1 to S3) shipped in 0.22.0, off by default (`BROWX_IOS_TARGET=device`) and unverified on hardware. RFC 0008 section 10 holds the manual runbook: every Simulator step (no Apple Developer membership needed), what needs a phone and the organization team, the WebDriverAgent build and signing steps, wireless pairing, the keystone adaptation, the evidence format and the failure modes. `scripts/ios/wda-run.sh` builds, runs and probes a WebDriverAgent. First real-device probe done on 2026-11-24: `scripts/ios/wda-run.sh probe` against WebDriverAgent v16.15.3 on an iPhone 17e (iOS 27.2, Xcode 26.5, over the local network). Every endpoint the engine reads answered, and the probe found the pinch route wrong, now fixed. The engine itself has not run against the phone and the Simulator run is not recorded, so the README wording stays unverified on hardware for the engine. Later `ios-app` work (0.24.0 video, log tail and file push) is Simulator only and a real iPhone refuses it (`ios-device-video-unsupported`, `ios-device-log-unsupported`, `ios-device-file-transfer-refused`). Blind secret typing through WebDriverAgent (0.26.0) is unverified on a real iPhone. The repo records no new iOS hardware run since 2026-11-24 as of 0.29.1.
- **What.** Run the `ios-app` engine against a real WebDriverAgent, first on a booted iOS Simulator, then on one dedicated iPhone on the same network (wireless debugging, not USB). Record each run.
- **Why.** The `simctl` half runs against real simulators. The keystone still runs the WebDriverAgent transport against a stand-in HTTP server, and the real-device probe covers the endpoints only, so the README marks the device path unverified on hardware. A Linux box cannot close this.
- **Needs.** A Mac with Xcode and a simulator runtime for the Simulator run, and no membership. For the phone: the active organization team, a development certificate and profile, the phone registered, Developer Mode, and a WebDriverAgent build signed for it. RFC 0008 warns that the Xcode coupling breaks on OS updates and is a standing maintenance cost.
- **Decisions.** No self-hosted CI agent and no daemon. The owner runs the lane by hand on one Mac and copies the result into the engine evidence table with a date, using the format in RFC 0008 section 10.7.
- **Risk.** High on upkeep, low on posture: it sits behind `native-device` and explicit device/app allowlists.
- **Done.** The Simulator run passes against a real WebDriverAgent with the Xcode and runtime versions recorded, the phone run does the same, and the README says so. Until then the wording stays unverified on hardware.
- **First PR.** The plan and script, pinch route fix, real-device probe evidence, and RFC 0014 S1 to S3 device path have all landed; remaining work is the recorded Simulator and iPhone hardware runs.

### 8. A reference deployment for containers and CI (M, built as a guide)

- **Status.** The guide is built: "Run browxai in a container and in CI" covers the reference image, why its tag equals the `playwright-core` version, the workspace volume, what browxai does about `--no-sandbox` and shared memory, `serve --socket` shared between containers and what the socket's `0600` mode means for user ids, a CI job in GitHub Actions and plain shell, the per-call deadline, and which capabilities to leave off. Not built: the compose file, an image build with a headless snapshot smoke test on each release, and the live-view and operator-channel setup for a person who needs to watch or take over.
- **What.** Docs and a tested example, before any service: the `deploy/Dockerfile`, a compose file that runs `browxai serve --socket` with a mounted workspace, a CI recipe, and the live-view and operator-channel setup for a human who needs to watch or take over.
- **Why.** `deploy/Dockerfile` existed and the security best-practices page covers running in a container, but nothing said what one `serve --socket` server can share (its sessions and config; each session is its own browser) or how to run it in CI. The guide now says both. How a person watches and takes over is still undocumented. Anyone who wants many parallel browsers needs those answers before a service would help.
- **Risk.** Medium. The capability gates are policy and the container is the boundary, and the page has to say so plainly. Nothing here adds a network listener.
- **Done.** The page, the compose file, and an image build plus a headless snapshot smoke test that runs on each release.
- **First PR.** The docs page only, from what the Dockerfile and the `serve` docs already say.

### 9. Replay player panels (M)

- **Status.** Built. The phase 3 network and console panels gained a text filter, a status filter on the network panel, a details pane for the selected row (masked request and response, or the full message and stack) and a marker on the row at the playhead. Selecting a row seeks the replay. The panel manifest schema (`src/replay/panel-manifest.ts`) now has a loader: the player asks the reviewer before it runs a panel that is not part of browxai, then runs it in a sandboxed frame under a hash-based Content-Security-Policy with no network, validates the manifest again when it loads, enforces size caps, and refuses a malformed manifest with the reasons while the replay keeps playing. A manifest dropped on the player adds a tab. The default player carries an Elements panel (the targets of the agent's actions), and `examples/replay-panels/` holds it and a response-times example. Not done: the new keystone cases have not run against real Chromium yet. The panels show only what the archive tier carries, and say "not captured at this tier" for a response body below `reexecutable`.
- **What.** RFC 0007 phase 4: a documented plugin API for player panels, and one example panel. Phase 5, re-running a session to check determinism, stays out.
- **Why.** Phases 1 to 3 shipped in v0.10.1: the `.browx` archive, the offline HTML player, secret masking at capture. Phase 4 is what lets a team add its own view without forking the player.
- **Risk.** Medium. Panels run inside a self-contained HTML file opened from disk, so a panel API has to keep the no-server, no-account property and must not give a panel network access.
- **Done.** A schema, an example panel, a test that loads it in the player, and a docs section. All four exist. The keystone case that loads the panels in the player is written and waits for its first CI run.
- **First PR.** The panel manifest schema and its docs, with no player change. Merged.

### 10. Plugin ecosystem growth (M)

- **Status.** Partly built. `browxai plugin init <name>` writes a plugin package (manifest, schema overlay, `register(api)`, test, README, CHANGELOG, tsconfig) into a new or empty directory, offline, and the authoring guide's "Your first plugin in ten minutes" section starts from it. `docs/plugins-community.md` holds the listing format, the disclosure rules and the pull request steps, and lists only the four plugins in this repo. A scaffolded plugin was built, installed by path, called and passed `doctor` in a scratch workspace. Plugin names are checked against the npm package-name grammar in `BROWX_PLUGINS`, `plugins.json` and the macOS app, and the `Browxai.app` Tools pane can add a plugin package name behind owner authentication. Not built: a run of the rewritten section on a machine that has never had browxai, and a first third-party entry.
- **What.** Make the first outside plugin easy to write and easy to trust: a scaffold command for an adopter's own repo, a listing in the plugins overview, and a worked example that goes from `register(api)` to a published package.
- **Why.** Four first-party plugins ship (`example`, `figma`, `tldraw`, `excalidraw`) and the runtime has trust tiers and a lockfile. No community plugin is listed.
- **Risk.** Medium. Every plugin runs in process with full Node access, which the governance page already states. Growth must not weaken tier labels or lockfile pins.
- **Done.** One plugin from outside this repo installs through `browxai plugin install`, passes `doctor`, and appears in the index with its trust tier.
- **First PR.** A "write your first plugin in ten minutes" section in the authoring guide, checked by following it on a clean machine.

### 11. An optional natural-language action layer (L)

- **Status.** Parked. No RFC is written and no code calls a model. It waits for the owner's decision.
- **What.** A tool such as `act({ goal })` that takes a sentence and runs a short loop of `find` and actions. It would be off by default, behind its own capability, and need a model the operator configures.
- **Why.** Other tools in this space accept a task as a sentence, and browxai expects the caller's agent to loop. Today no tool calls a model: `extract` is deterministic (its `llm-assisted` mode is retired) and `find` ranks by evidence.
- **Risk.** High. It sends page text to a model provider, which is a new egress path that needs secret masking, origin rules and a threat-model row. Page text is untrusted, so the loop is a prompt-injection surface. It also pulls against the bring-your-own-vision stance in the canvas docs. This is an owner decision.
- **Done.** An accepted RFC first. Then the capability, the keystone proving the gate blocks, the threat-model row, and a published cost per task.
- **First PR.** The RFC, after the owner decides yes or no.

### 12. Signed macOS app (RFC 0012) (L, shipping)

- **Status.** Built, signed, notarized and shipping. Since 0.24.0 `Browxai.app` has been built, signed and notarized on the owner's Mac from each release tag and checked with `verify-app.sh`, and the designated requirement has stayed the same across builds, so Accessibility and Screen Recording grants survive an update. Since 0.29.0 a release carries one zip per architecture, `browxai-<version>-macos-arm64.zip` for Apple Silicon and `browxai-<version>-macos-x64.zip` for Intel, each with a `.sha256` file. The Homebrew cask (`brew install --cask kalebteccom/tap/browxai`) picks the right zip and links `browxai` onto `PATH`, and the README documents both routes. Local builds with `build-app.sh` default to a universal bundle, and official releases ship the thin zips. The app hosts the daemon as a login agent, carries the desktop helper as a nested login item, and has a menu bar status item and a companion window (Overview, Health, Permissions, Capabilities, Desktop Apps, Approvals, Sites, MCP Clients, Advanced and Settings, with Diagnostics and Tools unreleased). It opens a setup wizard on first launch, connects Claude Code, Codex, Claude Desktop, Cursor and Antigravity from the MCP Clients pane, each behind a confirmation, and asks a person for desktop app opens with Touch ID or the login password. Since 0.28.0 it checks GitHub for a newer release. It shows a Dock icon while a window is open. The macOS UI has no CI coverage, so each release carries a manual checklist (`docs/ai-context/testing/macos-status-item-checklist.md`). The repo records no run of the Intel zip on an Intel Mac, no `brew audit` of the cask and no cask install on a clean Mac.
- **What.** A signed, hardened-runtime, notarized, stapled `.app` that hosts `browxai serve --socket` as a user login agent and carries the CLI inside it, shipped as a zip and a Homebrew cask. It can also embed the cloud host agent as an optional helper, so one app is one permission identity, one notarization and one update channel. `npm install` keeps working as it does today.
- **Why.** The daemon on a Mac runs under Terminal or a bare `node`, so permission prompts name the wrong program and a grant to `node` covers every Node program. browxai asks macOS for almost nothing itself, so the app adds no permission. It adds a stable name and identity for the permissions its child tools need (Local Network for the iOS device lane is the first), a switch in System Settings, and a download Gatekeeper accepts. RFC 0012 lists each feature and whether it triggers a permission prompt.
- **Decisions.** Sign and notarize on the owner's Mac, with no signing key or notary credential in CI. `release.yml` stays unchanged. The bundle carries an official Node binary, `dist/` and a compiled launcher. Entitlements start at `allow-jit` on `node` alone.
- **Risk.** Medium. Several macOS behaviors are marked "verify on a Mac" in the RFC, and the certificate and keychain profile belong to the owner.
- **Slices.**
  1. The RFC and the scripts: `scripts/macos/release-app.sh`, `verify-app.sh` and `entitlements.plist`. This is the first PR.
  2. App bundle layout and launcher code, with the optional helper embedding. Built and notarized once on one Mac (2026-11-24, macOS 26.5, arm64): the Swift launcher, the two plist templates, the pinned Node download and `scripts/macos/build-app.sh` produced an app that `release-app.sh` signed and Apple notarized, that `verify-app.sh` passed, and whose bundled Node ran `browxai doctor` and a headless Chromium session. Not run, per the RFC 0012 status line: the cloud helper embedding and running from `/Applications`. No run of the Intel app on an Intel Mac is recorded. The helper itself is added by `release-app.sh`.
  3. The login item and a `doctor` identity row. Verified live on 2026-12-02 with the signed 0.24.0 app (macOS 26.5.0 arm64): `login-item register` and `status`, and the `doctor` `macos-app` row.
  4. The Homebrew cask: `packaging/homebrew/browxai.rb`, `scripts/macos/make-cask.sh` and the RFC's "Homebrew" section. The cask is dual-architecture since 0.29.0, and the owner's tap holds it (the 2026-12-06 onboarding audit saw 0.27.0 there). `brew audit` and a cask install on a clean Mac are not recorded. The in-app update path is the updater work listed under Next release.
  5. The manual macOS app section of `RELEASING.md`. Written, unverified until built and run on a Mac.
- **Done.** A notarized zip that passes `verify-app.sh`, a cask install that opens with no Gatekeeper warning, and a second build whose designated requirement equals the first.
- **First PR.** Slice 1, docs and scripts only. Slice 2 followed as sources and a build script that the owner builds on a Mac.
- **Follow-up.** MCP clients start a stdio server of their own and do not reach the app's daemon. RFC 0013 (`docs/rfcs/0013-stdio-socket-bridge.md`) specifies a stdio-to-socket bridge for them, and it is accepted. Its first slice is built: `browxai bridge` relays an MCP client's stdio to a `serve --socket` daemon. Its second and third slices are written: `browxai init` from the app writes the bridge into user-level client configs, the `macos-app` doctor row says whether the daemon answers, `bridge --start` asks the launcher to start a stopped login agent, and a guide covers the setup. The MCP Clients pane connects clients through the bridge since 0.27.0. RFC 0013's status line still says slices 2 and 3 have not run on a Mac, and the guide lists the checks.

### 13. Windows native app (RFC 0028) (L, foundations built, not released)

- **Status.** RFC 0028 is a draft that designs a signed Windows app with a system tray, and the `windows/` folder holds the code built so far. It is unreleased: the CHANGELOG lists it under Unreleased and says it is not yet an installable app. Built: a hardened named pipe (a private per-user DACL, checked at creation), a sealed key store (a TPM-backed CNG key, with a labelled DPAPI fallback), the tray host and approval prompts, and a settings window with all 16 panes. Also built: a sealed settings writer, a delete-both TPM key reset, direct MCP client configuration with owner-only backups, and a read-only installed apps picker. Not merged: the first-run wizard (slice W4) and unsigned MSIX packaging (slice W5) are being built on unmerged branches, so neither is in the repo yet. Store-driven updates (slice W6) come later. The `windows-app` engine row in the evidence table still says `not run`, and RFC 0028 section 12 lists the runtime behavior still to verify on a Windows host.
- **What.** A tray app that hosts the same `browxai` daemon on Windows, with an operator channel for desktop app approvals and a settings window behind Windows Hello owner authentication. It reads the same settings registry and golden files as `Browxai.app`.
- **Distribution.** The Microsoft Store as an MSIX. Microsoft signs the package on submission, so browxai holds no Windows signing certificate for the app and CI holds no signing secret. The Store delivers updates.
- **Posture.** Windows `browxai serve` refuses an unhardened pipe and stays unavailable until a signed helper pin exists. Windows approval prompts ask a person on every open, with Deny as the default.
- **Risk.** High on verification. Most behavior needs a Windows 11 machine with a TPM and Windows Hello, which hosted CI runners lack, so they skip the live TPM tests.
- **Done.** A Store-submitted MSIX installs on a clean Windows 11 machine, opens the tray, answers an approval prompt and survives a Store update, and the `windows-app` evidence row carries a dated run.

## Not planned

- **A hosted service, proxies or fingerprint rotation.** browxai is a local server. Item 8 documents how to run it yourself. `stealth` stays a gated posture tweak, and the supported route past a bot challenge is a person signing in with `browxai chrome login`.
- **Unbounded physical mobile or desktop automation.** Physical iPhone (`BROWX_IOS_TARGET=device`, RFC 0014), physical Android (`BROWX_ANDROID_DEVICE_ALLOWLIST`, RFC 0017, guarded and unverified on hardware and not planned as a supported product surface), and native desktop engines (`macos-app`, `windows-app`, `linux-app`, RFC 0016) are off by default behind dedicated capabilities, env-only allowlists, and human-confirmation hooks. Hardware verification runs stay manual on operator machines, not self-hosted mobile or desktop CI farms.
- **A bundled vision or OCR model.** Canvas work stays pixels, gestures and adapter plugins. Understanding the pixels is the host agent's job.
- **SDKs in other languages.** MCP already serves any client for tools. We revisit when someone needs scripts in another language and asks.
- **Cross-engine parity.** Chromium has the full surface. The other engines run a curated subset and refuse the CDP-deep tools by name, and that stays.
- **Comparative speed or token claims.** We publish our own measured numbers (item 4) and make no claim against other tools without a method others can rerun.

## How we decide

1. Value over cost: rank by what an adopter gains per week of work, and write the evidence into the item, either a repo fact or a named gap.
2. Gate: anything that widens what an agent can reach is off by default behind a capability, with a threat-model row.
3. Keystone: behaviour is proven against real Chromium (or the real engine), including the path where the gate blocks.
4. Docs-impact: the tool reference, the threat model and the CHANGELOG change in the same PR as the behaviour.
5. Semver: the stable surface (tool names, documented shapes, `ActionResult`, the default capability set) changes only in a minor with a deprecation note. Anything behind an off-by-default capability is experimental.

## Next release

Items 1 to 5 are shipped, item 8 is built as a guide with the compose file and a release smoke test still open, and item 12 ships as a signed, notarized app with a zip per architecture and a Homebrew cask. Open work, in rough order:

- **Item 13, Windows native app.** The foundations and the settings window are in the repo and unreleased. Next: the first-run wizard (W4) and unsigned MSIX packaging (W5), being built and not merged. Windows `serve` stays unavailable until a signed helper pin exists. Store submission and Store-driven updates come after.
- **Linux and server artifact (RFC 0026).** `release.yml` builds `linux-x64` and `linux-arm64` tarballs from 0.29.0, with SHA-256 files, build provenance attestations, per-artifact SBOMs and a version-stamped `install.sh`. `https://browxai.com/install.sh` redirects to the latest release's installer since 0.29.1. The RFC is partly built. Built and unreleased: tarball awareness in `browxai doctor` and `browxai runtime`, and the `linux-artifact-dry-run` workflow that runs the installer in a clean no-Node container (its first run on `main` is not recorded). No run of a published tarball on a clean Linux machine is recorded.
- **App updater (RFC 0022).** The update check ships in `Browxai.app`. Installing an update (slice S6 onward) is held for a supervised spike on a Mac. The 2026-12-10 partial spike covered where the stapled ticket lives and a directory swap on scratch folders. A swap against a real `/Applications/Browxai.app`, the daemon stop routes, and the login item after a swap and a reboot wait for that run.
- **Item 9, replay player panels.** The loader, the sandbox, the Elements panel and the response-times example are built. Next: the first CI run of the new keystone cases, and a panel-authoring check by someone who did not write the API.
- **Item 10, plugin ecosystem growth.** The scaffold command and the community listing page landed. Next: a run of the first-plugin section on a machine that has never had browxai, and the first third-party entry.
- **Item 6, dated evidence.** The table exists and the CI rows are re-dated each release. The hardware rows (Android, Safari, `macos-app`, `windows-app`, real iPhone) wait for the owner's runs.
- **Native blind secret typing (RFC 0019).** Slices 1 to 3 are merged behind the off-by-default `native-secrets` capability. Slice 4, the hardware verification on an emulator, a simulator and real phones, is open.

Two items stay parked. Item 11, the natural-language action layer, waits for the owner's decision and has no RFC yet. Item 7, the iOS lane, has its plan and script written and waits for the owner to run it on a Mac with Xcode.

See also the [tool reference](./tool-reference.md), the [threat model](./threat-model.md) and the [plugins overview](./plugins.md). Design records live in [docs/rfcs](../docs/rfcs/README.md).
