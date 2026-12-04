# browxai roadmap

> What we plan to build next, in order, and what we do not plan to build. Written against v0.17.1 on 2026-11-16 updated for v0.19.0 on 2026-11-22, with items 7 and 12 updated on 2026-11-23. It is a plan, and an item can move or drop when evidence changes. Dates are not promised.

## What browxai is for

browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools. The agent gets a compact page view, ranked `find` results and a structured `ActionResult` after every action. Everything past reading, navigating and acting starts off, each behind its own capability with a test that proves the gate blocks. It runs on your machine, over MCP or a typed TypeScript SDK, and works with any MCP client.

## Ranked list

Ranked by value over cost, then by fit with the capability-gated posture. Size is S (days), M (a few weeks) or L (a month or more, or needs hardware we do not have in CI).

| #   | Item                                         | Size |
| --- | -------------------------------------------- | ---- |
| 1   | List only the tools whose capability is on   | S    |
| 2   | A lean core tool profile, then lazy loading  | M    |
| 3   | A shell route for agents with shell access   | M    |
| 4   | Measured numbers and a checked first run     | S    |
| 5   | SDK calls that return the tool result        | S/M  |
| 6   | Dated evidence for every engine              | M    |
| 7   | `ios-app` against a real WebDriverAgent      | L    |
| 8   | A reference deployment for containers and CI | M    |
| 9   | Replay player panels (RFC 0007, phase 4)     | M    |
| 10  | Plugin ecosystem growth                      | M    |
| 11  | An optional natural-language action layer    | L    |
| 12  | Signed macOS app (RFC 0012)                  | L    |

### Chromium sandbox for browsers browxai launches (decided: option (c), built)

This item had no number because it needed a decision before it needed work. The owner chose option (c) and it is built.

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

### 2. A lean core tool profile, then lazy loading (M, opt-in shipped in 0.18.0, lazy loading open)

- **Status.** The core profile shipped in 0.18.0 as an opt-in: `toolProfile` (`BROWX_TOOL_PROFILE`), `full` by default and `core` on request. The core set is the 24 tools of RFC 0010, frozen in `src/util/tool-profile.ts`. Plugin tools stay listed, `open_session` is not in the set, and a `tool_catalog` tool names what the listing leaves out. A tool the profile omits still answers a call by name through the same gate. A test pins the core listing under 40 percent of the full one. Measured on the published 0.19.0 by `.woodpecker/first-run.yml` (tokens are characters divided by 4, an estimate): the core listing has 25 tools, the 24 core tools (46,030 characters) plus `tool_catalog` (407), 46,473 characters in all, about 11,600 tokens. That is 22.7 percent of the default `enabled` listing (163 tools, 204,946 characters) and 17.1 percent of the full list (209 tools, 270,977 characters), with 138 fewer tools than the default. One `tool_catalog` call replies with 35,285 characters (about 8,800 tokens) naming 185 tools, about 76 percent of the core listing, so `tool_catalog` takes an optional `capability` argument that returns one group of the omitted tools. Not measured yet: whether common clients can call a name that is not listed. Lazy loading and the default flip stay open.
- **What.** A config key and an environment variable to pick the tool profile, with two values, full (today) and core. The core profile lists about 25 to 35 tools: session control, `navigate`, `snapshot`, `find`, the basic actions, `wait_for`, `screenshot`, `console_read`, `network_read`, the `verify_*` family and `batch`. A profile could add named groups, such as storage. Lazy loading, where the server announces more tools on demand, comes after, and only for clients that honour list-changed notices.
- **Why.** Item 1 trims the listing by 24 percent, measured. What remains is 163 tools and 204,946 characters (measured on 0.19.0), and the core profile lists 46,473, a further cut of about 77 percent. Agents that only need to open a page and click should not carry the schemas for HAR, heap snapshots and canvas gestures. The 0.15.0 trim already took 18 percent out of the descriptions, and in the 209-tool listing the input schemas (149,630 characters) are larger than the descriptions (109,909). The largest single tools are `open_session` (12,221 characters), `click` (4,008), `emulate_usb` (3,052), `asset_export` (3,050), `emulate_bluetooth` (3,025) and `scroll` (2,989). That figure for `open_session` matches the one RFC 0010 derived (about 12,200).
- **Measured.** RFC 0010 estimated about 45,000 characters for the core listing and about 24,000 for one full `tool_catalog` reply. The first-run workflow measured 46,473 (3 percent above the estimate) and 35,285 (47 percent above), both on the published 0.19.0. The listing the profile itself produces is pinned in the budget test below.
- **Risk.** Medium. The new config key is an additive change to the stable surface. Which tools are core is a product call. The default stays full until measurements show core loses nothing, and flipping the default is a later, announced change. A profile only narrows the listing, so it never grants a capability.
- **Done.** The core profile lists under 50,000 characters (measured: 46,473, about 11,600 tokens). A fitness test fails if the core listing grows past its budget. The tool reference documents the profile and its groups. The capability-testbed drives every core tool.
- **First PR.** The core set as a frozen constant, the config key and environment variable wired to the listing filter from item 1, the budget test, and docs. The default stays full, so nothing changes for anyone who does not opt in.

### 3. A shell route for agents with shell access (M, shipped in 0.19.0)

- **Status.** Shipped in 0.19.0, as RFC 0011 specifies. `browxai tools` lists the tools a `serve --socket` daemon runs (name, capability, one line), and `browxai call TOOL [ARGS]` runs one tool against it and prints one JSON document (`isError`, `data` or `text`, `images`, `truncated`). Exit codes 0 to 4 tell a shell what happened: 0 ok, 1 the tool failed, 2 usage, 3 daemon unreachable, 4 refused by a capability gate. Arguments come inline, from standard input or from a file, so a secret never has to be in argv. The daemon's `tools/list` now carries real one-line descriptions and each tool's capability. The `driving-browxai` skill has a section for agents with shell access, and the guide is "Drive browxai from a shell".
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

### 6. Dated evidence for every engine (M)

- **What.** A table in the tool reference with, for each of the eleven engines, what ran, on which version, on what date, and how to rerun it. Then close the cheapest gaps: an Android emulator run of the `android` engine, a macOS run of `safari` and `macos-app`, and a Windows hardware run of `windows-app`.
- **Why.** CI runs Chromium, Firefox, WebKit, and `linux-app` (Xvfb + AT-SPI2). The `android`, `safari`, `macos-app`, `windows-app`, and `electron` hardware lanes run by hand, and the Electron evidence is one app on one machine.
- **Risk.** Low for the table. Medium for new runs, since emulators and macOS/Windows runners are slow and flaky. A run that cannot stay green nightly stays a documented manual run.
- **Done.** Every engine row has a date within the last release and a command. Claims in the README match the table.
- **First PR.** The table, filled from the latest testbed report, with blanks marked "not run".

### 7. `ios-app` against a real WebDriverAgent (L)

- **Status.** Device-path code (RFC 0014 S1 to S3) shipped in 0.22.0, off by default (`BROWX_IOS_TARGET=device`) and unverified on hardware. RFC 0008 section 10 holds the manual runbook: every Simulator step (no Apple Developer membership needed), what needs a phone and the organization team, the WebDriverAgent build and signing steps, wireless pairing, the keystone adaptation, the evidence format and the failure modes. `scripts/ios/wda-run.sh` builds, runs and probes a WebDriverAgent. First real-device probe done on 2026-11-24: `scripts/ios/wda-run.sh probe` against WebDriverAgent v16.15.3 on an iPhone 17e (iOS 27.2, Xcode 26.5, over the local network). Every endpoint the engine reads answered, and the probe found the pinch route wrong, now fixed. The engine itself has not run against the phone and the Simulator run is not recorded, so the README wording stays unverified on hardware for the engine.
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

- **Status.** Partly built. The phase 3 network and console panels gained a text filter, a status filter on the network panel, a details pane for the selected row (masked request and response, or the full message and stack) and a marker on the row at the playhead. Selecting a row seeks the replay. The panel manifest schema and its docs landed as a draft (`src/replay/panel-manifest.ts`, the "Replay player panels" section of the plugin authoring guide), with no player change. Not built: the player loader, the example panel, and an element panel. The panels show only what the archive tier carries, and say "not captured at this tier" for a response body below `reexecutable`.
- **What.** RFC 0007 phase 4: a documented plugin API for player panels, and one example panel. Phase 5, re-running a session to check determinism, stays out.
- **Why.** Phases 1 to 3 shipped in v0.10.1: the `.browx` archive, the offline HTML player, secret masking at capture. Phase 4 is what lets a team add its own view without forking the player.
- **Risk.** Medium. Panels run inside a self-contained HTML file opened from disk, so a panel API has to keep the no-server, no-account property and must not give a panel network access.
- **Done.** A schema, an example panel, a test that loads it in the player, and a docs section.
- **First PR.** The panel manifest schema and its docs, with no player change.

### 10. Plugin ecosystem growth (M)

- **Status.** Partly built. The authoring guide has a "Your first plugin in ten minutes" section: a one-tool plugin, the `file:` install, a call through `serve --socket` and `browxai call`, and a `doctor` check. The section was followed step by step on a clean workspace against 0.26.2 and matched, apart from the `--verbose` flag on the `doctor` step, which is now in the text. Not built: a run on a machine that has never had browxai, the scaffold command, and a community listing in the plugins overview.
- **What.** Make the first outside plugin easy to write and easy to trust: a scaffold command for an adopter's own repo, a listing in the plugins overview, and a worked example that goes from `register(api)` to a published package.
- **Why.** Four first-party plugins ship (`example`, `figma`, `tldraw`, `excalidraw`) and the runtime has trust tiers and a lockfile. No community plugin is listed.
- **Risk.** Medium. Every plugin runs in process with full Node access, which the governance page already states. Growth must not weaken tier labels or lockfile pins.
- **Done.** One plugin from outside this repo installs through `browxai plugin install`, passes `doctor`, and appears in the index with its trust tier.
- **First PR.** A "write your first plugin in ten minutes" section in the authoring guide, checked by following it on a clean machine.

### 11. An optional natural-language action layer (L)

- **What.** A tool such as `act({ goal })` that takes a sentence and runs a short loop of `find` and actions. It would be off by default, behind its own capability, and need a model the operator configures.
- **Why.** Other tools in this space accept a task as a sentence, and browxai expects the caller's agent to loop. Today no tool calls a model: `extract` is deterministic (its `llm-assisted` mode is retired) and `find` ranks by evidence.
- **Risk.** High. It sends page text to a model provider, which is a new egress path that needs secret masking, origin rules and a threat-model row. Page text is untrusted, so the loop is a prompt-injection surface. It also pulls against the bring-your-own-vision stance in the canvas docs. This is an owner decision.
- **Done.** An accepted RFC first. Then the capability, the keystone proving the gate blocks, the threat-model row, and a published cost per task.
- **First PR.** The RFC, after the owner decides yes or no.

### 12. Signed macOS app (RFC 0012) (L)

- **Status.** Built, signed, notarized and shipping. Since 0.24.0 `Browxai.app` has been built, signed and notarized on the owner's Mac from each release tag and checked with `verify-app.sh`, and the designated requirement has stayed the same across builds, so Accessibility and Screen Recording grants survive an update. The 0.26.2 zip and its `.sha256` are assets of the GitHub Release. The app hosts the daemon as a login agent, carries the desktop helper as a nested login item, and has a menu bar status item, a popover, a companion window (Overview, Permissions, MCP Clients, Settings), a first-run welcome and one-click setup of Claude Code, Codex, Claude Desktop and Cursor, each behind a confirmation. It shows a Dock icon while a window is open. The macOS UI has no CI coverage, so each release carries a manual checklist (`docs/ai-context/testing/macos-status-item-checklist.md`). Still the owner's: creating the Homebrew tap and running `brew audit` on the cask, and the x86_64 and universal builds.
- **What.** A signed, hardened-runtime, notarized, stapled `.app` that hosts `browxai serve --socket` as a user login agent and carries the CLI inside it, shipped as a zip and a Homebrew cask. It can also embed the cloud host agent as an optional helper, so one app is one permission identity, one notarization and one update channel. `npm install` keeps working as it does today.
- **Why.** The daemon on a Mac runs under Terminal or a bare `node`, so permission prompts name the wrong program and a grant to `node` covers every Node program. browxai asks macOS for almost nothing itself, so the app adds no permission. It adds a stable name and identity for the permissions its child tools need (Local Network for the iOS device lane is the first), a switch in System Settings, and a download Gatekeeper accepts. RFC 0012 lists each feature and whether it triggers a permission prompt.
- **Decisions.** Sign and notarize on the owner's Mac, with no signing key or notary credential in CI. `release.yml` stays unchanged. The bundle carries an official Node binary, `dist/` and a compiled launcher. Entitlements start at `allow-jit` on `node` alone.
- **Risk.** Medium. Several macOS behaviors are marked "verify on a Mac" in the RFC, and the certificate and keychain profile belong to the owner.
- **Slices.**
  1. The RFC and the scripts: `scripts/macos/release-app.sh`, `verify-app.sh` and `entitlements.plist`. This is the first PR.
  2. App bundle layout and launcher code, with the optional helper embedding. Built and notarized once on one Mac (2026-11-24, macOS 26.5, arm64): the Swift launcher, the two plist templates, the pinned Node download and `scripts/macos/build-app.sh` produced an app that `release-app.sh` signed and Apple notarized, that `verify-app.sh` passed, and whose bundled Node ran `browxai doctor` and a headless Chromium session. Not yet run: the login item, the x86_64 and universal builds, the cloud helper embedding, running from `/Applications`. The helper itself is added by `release-app.sh`.
  3. The login item and a `doctor` identity row. The `doctor` row is written. The login item belongs to the launcher code of slice 2. Written, unverified until built and run on a Mac.
  4. The Homebrew cask and the update path: `packaging/homebrew/browxai.rb`, `scripts/macos/make-cask.sh` and the RFC's "Homebrew" section. Written, unverified until built and run on a Mac. Creating the tap repository is the owner's step.
  5. The manual macOS app section of `RELEASING.md`. Written, unverified until built and run on a Mac.
- **Done.** A notarized zip that passes `verify-app.sh`, a cask install that opens with no Gatekeeper warning, and a second build whose designated requirement equals the first.
- **First PR.** Slice 1, docs and scripts only. Slice 2 followed as sources and a build script that the owner builds on a Mac.
- **Follow-up.** MCP clients start a stdio server of their own and do not reach the app's daemon. RFC 0013 (`docs/rfcs/0013-stdio-socket-bridge.md`) specifies a stdio-to-socket bridge for them, and it is accepted. Its first slice is built: `browxai bridge` relays an MCP client's stdio to a `serve --socket` daemon. Its second and third slices are written: `browxai init` from the app writes the bridge into user-level client configs, the `macos-app` doctor row says whether the daemon answers, `bridge --start` asks the launcher to start a stopped login agent, and a guide covers the setup. None of the app-side behavior has run on a Mac yet, and the guide lists the checks.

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

Items 1 to 5 are shipped, item 8 is built as a guide with the compose file and a release smoke test still open, and item 12 ships as a signed, notarized app. Open work, in rough order:

- **Item 9, replay player panels.** The manifest schema and its docs landed as a draft. Next: a panel loader that runs a panel under a strict content security policy with no network, one example panel and an element panel.
- **Item 10, plugin ecosystem growth.** The first-plugin section landed and was followed on a clean workspace. Next: the scaffold command, a run on a machine that has never had browxai, and a community listing.
- **Item 6, dated evidence.** The table exists and the CI rows are re-dated each release. The hardware rows (Android, Safari, `macos-app`, `windows-app`, real iPhone) wait for the owner's runs.
- **Native blind secret typing (RFC 0019).** Slices 1 to 3 are merged behind the off-by-default `native-secrets` capability. Slice 4, the hardware verification on an emulator, a simulator and real phones, is open.

Two items stay parked. Item 11, the natural-language action layer, waits for the owner's yes or no on its RFC. Item 7, the iOS lane, has its plan and script written and waits for the owner to run it on a Mac with Xcode.

See also the [tool reference](./tool-reference.md), the [threat model](./threat-model.md) and the [plugins overview](./plugins.md). Design records live in [docs/rfcs](../docs/rfcs/README.md).
