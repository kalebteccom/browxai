# browxai: agent operating guide

Authoritative, agent-agnostic working rules for this repository. Every harness loads this file (Claude Code via `CLAUDE.md`, Cursor via `.cursor/rules/00-substrate.mdc`, Codex via `.codex/config.toml`, and any AGENTS.md-conformant harness directly). Per-harness pointers reference this file and never duplicate its content. When a rule changes here, every harness picks it up on the next session, with no per-harness edits required.

## Substrate at a glance

browxai is an MCP-native, model-agnostic, agentic-first browser-control server on Playwright/CDP. It owns the full Playwright/CDP transport (managed profiles, attach-to-existing-Chrome (BYOB), authenticated sessions, headed and headless) and exposes a **curated** agent-first tool surface, not raw Playwright. Single npm package with a workspace plugins layer (`packages/plugins/*`); the public site is published from `docs/`.

## Operating rules

- **Commits.** Conventional-commit subjects (`type(scope): subject` or `type: subject`), **≤72 characters**. A body is optional and trailers are optional. The `.githooks/commit-msg` hook and the `.claude/hooks/block-long-commits.sh` hook enforce the subject rules. Merge commits are exempt. Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.
- **Package manager.** Use `pnpm` 10. Never `npm` or `yarn`. The repo declares `packageManager: "pnpm@10.34.10"` via Corepack. When pnpm resolves versions, `minimumReleaseAge` in `pnpm-workspace.yaml` makes it skip those published less than 2 days ago. `--frozen-lockfile` does not check ages.
- **Filenames.** kebab-case for all new files and directories.
- **Punctuation.** Use commas or full stops instead of em dashes or en dashes in all prose, docs, commit messages, and UI copy.
- **Preserve user work.** Never run `git reset`, `git checkout <path>`, `git clean`, or `git revert` without explicit user request. If a working tree looks broken, surface it. Do not sweep it.
- **Search with `rg`.** Prefer `rg` / `rg --files` over `grep` / `find` for searching.
- **Code is the source of truth.** Before naming an API, import, schema field, config key, or generated type, read the file. Plan snippets, memory, and old review notes can be stale. Hallucinated APIs are a recurring failure mode.
- **No internal tracker IDs in source or comments.** Ticket / plan / round / PR refs (`W-X#`, `Round-N`, `ask #N`, `TICKET-N`, `JIRA-N`, `#1234`) are project-management artifacts, not code context. They rot, mean nothing to a future reader, and belong in the commit/PR body. State the actual reason instead: write _why_ the code is the way it is, not _which ticket asked for it_. Exception: load-bearing identifier schemes tied to enforcing tests (e.g. `INV-N`-style invariant tags), because an identifier whose literal text a test reads is code, not provenance, and stays.

## Commands the agent must not run

Agents reading this file must not invoke the commands below unless the operator explicitly authorizes the specific invocation in the same session.

| Pattern                                                             | Decision       | Why                                                                                                                                |
| ------------------------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm publish`, `npm publish`                                       | forbidden      | Releases go through OIDC trusted publishing in `release.yml`. No human or agent runs publish locally.                              |
| `npm install -g <anything>`                                         | prompt         | Global installs are a typosquat vector and route around the project lockfile.                                                      |
| `git push --force` (and `--force-with-lease` to protected branches) | forbidden      | Branch ruleset rejects this server-side; the agent layer is defense-in-depth.                                                      |
| `pnpm install-browser`                                              | explicit allow | Documented Playwright/Chromium fetch, the needed exception to `--ignore-scripts`. Must not be blocked by any blanket install rule. |
| `gh pr merge --admin`                                               | forbidden      | Bypasses branch protection and CODEOWNERS review.                                                                                  |
| `curl <url> \| bash`, `wget <url> \| bash`                          | forbidden      | Unverified pipe-to-shell is the Codecov-2021 class. Fetch + SHA-256 verify instead.                                                |
| `git reset --hard`                                                  | forbidden      | Never discard local work. Use a targeted revert if asked.                                                                          |
| `git checkout -- <path>`                                            | forbidden      | Never overwrite local files with checkout.                                                                                         |
| `git clean`                                                         | prompt         | Deletes untracked work; needs explicit operator review.                                                                            |
| `rm -rf`                                                            | prompt         | Recursive deletion needs explicit operator review.                                                                                 |

The Linux installer (`scripts/install.sh`) exists for people at a terminal; the pipe-to-shell rule above is unchanged and still binds agents and CI.

Enforcement is idiomatic per harness: hard-blocks in [`.codex/rules/default.rules`](.codex/rules/default.rules) (Codex DSL) and [`.claude/hooks/block-forbidden-commands.sh`](.claude/hooks/block-forbidden-commands.sh) (Claude `PreToolUse`); advisory in [`.cursor/rules/01-forbidden-commands.mdc`](.cursor/rules/01-forbidden-commands.mdc) (Cursor has no hook system, so the model is expected to respect the rule).

## Repo map

- `src/cli.ts`, `src/cli/`: the `browxai` bin and subcommands.
- `src/server.ts`: MCP server, tool registry composition, capability gates wired in here.
- `src/tools/`: the `host.register` call for every MCP tool, grouped by area (`*-tools.ts`), plus the `ToolHost` seam.
- `src/engine/`: engine registry, per-engine capability declarations (`capabilities.ts`) and adapters.
- `src/replay/`: `.browx` session-replay capture and player. Third-party player panels load through `panel-loader.ts` and run in a sandboxed frame (`player/panels/panel-sandbox.ts`).
- `examples/replay-panels/`: the replay panel sources (`panel.json`, `panel.js`, `panel.css` per panel). `scripts/build-replay-player.ts` assembles them.
- `src/page/`: per-tool handlers and page-side functions (`actions.ts`, `dom-export.ts`, `bbox.ts`, `compose.ts`, `archive.ts`, `coverage.ts`, …). One tool = one file. Page-side functions run inside the browser context.
- `src/session/`: session lifecycle, managed profiles, BYOB attach, persistent vs. incognito modes.
- `src/util/`: capability gate (`capabilities.ts`), workspace path resolution (`workspace.ts`), secrets masking (`secrets.ts`), config store, deadlines, url sanitizer, no-trace contract.
- `src/plugin/`: plugin runtime (loader, namespace registry, dependsOn resolver, capability composition).
- `src/sdk/`: typed SDK surface (in-process, stdio-child, socket-attached transports).
- `src/helper/`: shared internals for handlers.
- `src/policy/`: origin allow/blocklist, confirmation hooks, capability lattice.
- `harness/`: `driving-browxai/SKILL.md` (portable "drive browxai well" agent skill) + per-harness adapters (`adapters/claude-code/`, `adapters/codex/`, `adapters/pi/`).
- `deploy/`: reference deployment artifacts for adopters (`Dockerfile`). Keep the Playwright base-image tag aligned with the exact `playwright-core` version in `package.json`.
- `packages/plugins/{example, figma, tldraw, excalidraw}/`: workspace plugins demonstrating the v0.7 plugin contract.
- `packages/capability-testbed/`: a multi-surface web app plus an agentic harness that drives every tool against it, and a `dogfood/` runner that hands the same missions to a real agent over MCP. Deliberately outside CI (heavy: real browsers, every off-by-default capability enabled) and run on demand. `reports/FULL-REPORT.md` holds the latest full pass. This is the lane that finds defects unit tests structurally cannot. The last run took 181/196 to 196/196 and surfaced six real bugs (`clock` virtual-time race, `cookies_delete` path filter, `extract` array leaf, `text_search` visibility filter, `drop_files` page-function serialization, `set_locale`).
- `docs/`: public adopter contract (tool-reference, threat-model, plugin-authoring, plugins, plugins-first-party, plugins-community, plugin-governance, security-best-practices-for-adopters, agent-guidance), published via the Astro + Starlight site in `website/` (Netlify).
- `docs/ai-context/`: agent-facing routing layer. Discipline, architecture notes, lessons captured. Not published to the docs site. Read before touching the corresponding area.
- `docs/rfcs/`: numbered design RFCs.
- `test/`: keystone tests (real Chromium), architecture fitness tests and SDK tests.
- `dist/`: build output; the `browxai` bin is `dist/cli.js`. Built by `pnpm build`.

## Capability posture map

Safe by default, with no auto-broadening. Every off-by-default capability has a per-tool keystone test asserting the gate blocks when the capability is not granted.

| State           | Capability            | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ON by default   | `read`                | snapshot, find, text_search, inspect, console_read, network_read (metadata only), screenshot                                                                                                                                                                                                                                                                                                                                                                                                       |
| ON by default   | `navigation`          | navigate (web, `about:blank`, `data:`; other schemes are opt-in), go_back, go_forward, scroll, set_viewport, tab_visibility                                                                                                                                                                                                                                                                                                                                                                        |
| ON by default   | `action`              | click, fill, select, drag, hover, press, wait_for, route (data and static requests), set_* emulation                                                                                                                                                                                                                                                                                                                                                                                               |
| ON by default   | `human`               | confirmation hooks, await_human, name_ref, name_region, region, find_feedback, start_recording, end_recording, record_annotate, profile_snapshot, profile_restore (`profile_restore` also needs `action`)                                                                                                                                                                                                                                                                                          |
| OFF + loud-warn | `eval`                | `eval_js`, `poll_eval`: arbitrary JS in page context; `route`, `open_session` `hars` and `caches_put` serving document, script or worker responses                                                                                                                                                                                                                                                                                                                                                 |
| OFF + loud-warn | `network-body`        | `network_body`, `caches_get` bodies, `start_har` `embed`/`attach`: full response bodies                                                                                                                                                                                                                                                                                                                                                                                                            |
| OFF + loud-warn | `byob-attach`         | attach to user's existing Chrome (desktop or Android), or a running desktop Electron app (no managed profile)                                                                                                                                                                                                                                                                                                                                                                                      |
| OFF             | `clipboard`           | `shortcut` copy/cut/paste writes the OS clipboard (write-only, never read back)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| OFF             | `file-io`             | `upload_file`, downloads, workspace files tools write (screenshots, exports, traces, HAR, video, artifacts, auth slots, profile snapshots), `navigate` to `file:`                                                                                                                                                                                                                                                                                                                                  |
| OFF + loud-warn | `secrets`             | `register_secret`, secret materialization at egress                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| OFF + loud-warn | `extensions`          | install/inspect Chrome extensions from `extensions/` or env-only `BROWX_EXTENSIONS_DIR`                                                                                                                                                                                                                                                                                                                                                                                                            |
| OFF + loud-warn | `stealth`             | anti-fingerprint posture tweaks                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| OFF + loud-warn | `credentials`         | `get_totp`, `get_credential` against a password manager CLI                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| OFF + loud-warn | `captcha`             | `solve_captcha`: forwards a captcha to a third-party solving service (2Captcha, CapMonster)                                                                                                                                                                                                                                                                                                                                                                                                        |
| OFF + loud-warn | `device-emulation`    | `emulate_bluetooth` / `emulate_usb` / `emulate_hid`, `device_requests`: synthetic Web device catalogs                                                                                                                                                                                                                                                                                                                                                                                              |
| OFF + loud-warn | `diagnostics`         | recorder, `diagnostics_note` (the read-side queries ride `read`)                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OFF + loud-warn | `canvas`              | `canvas_capture`, `canvas_query`, `canvas_world_to_screen`, `canvas_screen_to_world`, `gesture_chain` (figma / tldraw / excalidraw plugins); `canvas_diff` is `read`                                                                                                                                                                                                                                                                                                                               |
| OFF + loud-warn | `replay`              | `.browx` session-replay artifact capture (DOM stream + network + console)                                                                                                                                                                                                                                                                                                                                                                                                                          |
| OFF + loud-warn | `native-device`       | the ten `device_*` / `app_*` tools, and the `ios-app` / `android-app` engines at `open_session`: install and launch apps, drive OS-level input; a real iPhone also needs `BROWX_IOS_TARGET=device` and both allowlists                                                                                                                                                                                                                                                                             |
| OFF + loud-warn | `native-desktop`      | the five `desktop_*` tools, and the `macos-app` / `windows-app` / `linux-app` engines at `open_session`: a plain desktop app through the OS accessibility API and OS input; a session also needs the app on env-only `BROWX_DESKTOP_APPS`. macOS (`macos/desktop-helper/`), Linux X11 + AT-SPI2 (`backend-linux`, verified on Xvfb CI), and Windows UIA (`backend-windows`, unverified on Windows hardware) helpers ship; Linux/Windows D20 release pins stay empty until signed binaries publish. |
| OFF + loud-warn | `native-secrets`      | a native `fill` may take a registered `<NAME>` alias for a verified password field; needs `secrets`, `native-device`, env-only `BROWX_NATIVE_SECRET_NAMES`, an `app://` scope and the person-only `native_secret_type` hook on a real phone. `ios-app` types through WebDriverAgent and `android-app` over a stdin-fed helper (never `input text`), in chunks with focus re-checked                                                                                                                |
| OFF + loud-warn | `self-approval`       | `approve_actions`: the agent pre-approves the confirm hooks that hold its own actions                                                                                                                                                                                                                                                                                                                                                                                                              |
| OFF + loud-warn | `human-gate-override` | `set_*_policy` may move a policy off `ask-human`; `grant_permissions` may grant what it holds                                                                                                                                                                                                                                                                                                                                                                                                      |
| OFF + loud-warn | `operator-channel`    | `await_human` and the confirm hooks go to the host daemon's Unix socket, and only its answer counts                                                                                                                                                                                                                                                                                                                                                                                                |
| OFF + loud-warn | `live-view`           | the socket's daemon can stream browser pixels to the operator (needs `operator-channel`)                                                                                                                                                                                                                                                                                                                                                                                                           |

Two writers ride their own capability: the `.browx` archive (`replay`) and the diagnostics JSONL (`diagnostics`). Reading a workspace file needs no `file-io`.

Per-capability rationale, ActionResult shape, and threat-model rows live in [`docs/threat-model.md`](docs/threat-model.md) and [`docs/ai-context/architecture/capability-posture-map.md`](docs/ai-context/architecture/capability-posture-map.md).

## Stable surface + semver

`docs/tool-reference.md` "Stability & semver" is the canonical statement. Frozen surface today: tool names, documented input/output shapes, `ActionResult` shape, default capability set. Anything behind an off-by-default capability is explicitly experimental and not covered.

- A change to the stable surface resets the "API stable ~1 week" clock. Capability-gated or behaviour-only changes do not.
- Config-input deprecation is graceful via the `RETIRED_*` registry pattern (canonical implementation: `RETIRED_CAPABILITIES` in `src/util/capabilities.ts`). The parser accepts the retired value, ignores it, and emits a non-fatal deprecation warning that says what to do instead. Genuine typos still error loudly. Full removal only at a major version bump with a CHANGELOG entry. See [`docs/ai-context/release-process/retired-registry-pattern.md`](docs/ai-context/release-process/retired-registry-pattern.md).

## Build + run discipline: the dist-rebuild trap

The MCP server runs the compiled `dist/cli.js`. Source changes are not live until `pnpm build`. A stale `dist/` that predates a config-parser change can crash the server at MCP handshake.

- After any source change, rebuild `dist/`.
- A running Claude Code / Codex / Pi session holds the daemon process in memory because Node's `import()` is one-shot at boot. Any `dist/` rebuild after the daemon started means the running daemon is executing stale code. Restart the daemon and tell the operator the new PID before calling the change verified.
- Before pushing: `pnpm typecheck && pnpm test && pnpm test:keystone && pnpm lint && pnpm format:check && pnpm build`. All must exit 0. CI runs the same gate.

See [`docs/ai-context/agent-process/dist-rebuild-discipline.md`](docs/ai-context/agent-process/dist-rebuild-discipline.md).

## Page-side function pattern

Server-owned, fixed in-page functions only. Agent-supplied JS is gated behind `eval_js` capability and never the default path. A page-side function must be a real TypeScript function literal with `/// <reference lib="dom" />` at the file head, not a stringified arrow expression.

The dom*export / element_export bug class is the root-cause lesson: a stringified arrow expression evaluates to a function \_value*, CDP cannot serialize functions across the boundary, and the return becomes `undefined`. Keystone tests against real Chromium are the regression gate. Unit tests with a mocked `locator.evaluate` silently pass when the page-side code is broken.

Do not loosen the keystone gate. See [`docs/ai-context/page-side-functions/dom-export-trap.md`](docs/ai-context/page-side-functions/dom-export-trap.md).

## Tool registration

Adding a new MCP tool is done when it has:

- Gate definition: Zod schema for input + output in the tool handler file.
- Capability: set `capability` (and `batchable` / `deep` where they apply) in the `host.register` metadata. The central capability, batch and deep maps are derived from it, and so is the attached-session hold: a tool under `action`, `navigation`, `eval`, `file-io`, `clipboard`, `canvas`, `extensions` or `device-emulation` waits on `byob_action` in an attached session. Set `byobConfirm: false`, with a reason comment, only for a tool that changes nothing in the browser, and pin it in `test/architecture/byob-hold-completeness.test.ts`. Set `byobConfirm: true`, pinned the same way, for a tool under another capability whose result carries the attached browser's cookie values or stored app data (web storage, IndexedDB). The pending-prompt hold derives from the same capability: while `await_human` waits on a session, a tool under those capabilities or `native-device` / `native-desktop` refuses with `human-prompt-pending`, unless it has `byobConfirm: false`. Override with `humanHold`, with a reason comment, and pin it in `test/architecture/human-hold-completeness.test.ts`. A held tool must take `session`.
- Page text: a tool whose result carries page text says in its description that the text is untrusted, and is listed in `test/architecture/untrusted-text-descriptions.test.ts`.
- Handler implementation: under `src/page/<tool>.ts` (page-touching) or `src/session/` (session-scope). Returns an `ActionResult`.
- Registry: put the `host.register` call in the matching `src/tools/<area>-tools.ts` module. `src/server.ts` composes those modules and holds no registrations.
- Threat-model row: `docs/threat-model.md`.
- Keystone test: real Chromium, asserting both success and capability-blocked paths.
- Tool reference: `docs/tool-reference.md` row.
- CHANGELOG entry: `## Unreleased ### Added`.

See [`docs/ai-context/tool-registration/server-tool-registry.md`](docs/ai-context/tool-registration/server-tool-registry.md).

## Architecture enforcement

Every architectural invariant in the doctrine
([`docs/ai-context/architecture/architecture-principles.md`](docs/ai-context/architecture/architecture-principles.md)
§4a) has a machine that fails on regression: a fitness function, a custom lint
rule, or a CI gate. Prose is not a guard. The hexagonal layer map and the words it
is shaped in (where new code goes, what to call it) are in
[`docs/ai-context/architecture/hexagonal-and-ddd.md`](docs/ai-context/architecture/hexagonal-and-ddd.md);
the one-reason-to-change file/module size budget, and the ratchet rule that tightens
it only as modules shrink, are
[`docs/ai-context/architecture/module-and-file-size.md`](docs/ai-context/architecture/module-and-file-size.md).
Before a boundary, world-touching-surface, or engine change, the macro
guardrails apply:

- **Engines are pluggable.** A new engine is a new adapter + a `CAPABILITIES` row +
  one registry registration, never an edit to `src/session/{managed,incognito,byob}.ts`
  or a `engine === "<literal>"` branch in a handler. The `no-engine-literal-branches`
  lint rule and the `ocp-engine-contract` fitness test enforce it.
- **Metadata is declared once.** Capability / batchable / deep live at
  `host.register`, not in a hand-edited central list. The completeness fitness tests
  enforce it.
- **`server.ts` is composition-only**, under 400 lines, importing `src/tools/*` not
  `src/page/*`. The dependency-cruiser layering gate enforces it.
- The architecture fitness suite (under `pnpm test`) plus
  `pnpm depcruise` (dependency layering) are part of the quality gate for any
  boundary change.

The single index of every check is
[`docs/ai-context/architecture/fitness-functions.md`](docs/ai-context/architecture/fitness-functions.md).
A guardrail is relaxed only via an RFC amendment, never an inline disable. The
PR-time `architecture-fitness-auditor` agent re-runs the suite against the diff.

## UI and copy rules

Any change to `website/`, the README, published docs or user-visible strings follows [`docs/ui-rules.md`](docs/ui-rules.md). Every surface that draws UI, including the replay player, the in-page control and the macOS and Windows apps, also follows the Kalebtec UI engineering standard, rules U1 to U6 in [`docs/ai-context/ui-engineering.md`](docs/ai-context/ui-engineering.md). `node scripts/check-design-rules.mjs` enforces the statically checkable rows. The rules in short:

- Flat look, `--space-*` tokens, 44px tap targets, visible `:focus-visible`, transitions on `transform` and `opacity` only with a reduced-motion substitution, no horizontal scroll at 320px.
- Plain copy. No em dashes, no "rather than" or "not just", no operator detail on public pages. A copy change updates every locale.
- The "Design engineering checks" table in `docs/ui-rules.md` has 14 rows with stable ids (M1, A3, S7 and so on). Cite the row id in a PR or review.
- The 25 web design standards (W1 to W25) and the 9-check browser gate in `docs/ui-rules.md` apply to every UI change. Reading the code never closes one.
- Verify at 390, 768 and 1280, light and dark, every shipped locale, each touched page plus the home page. Name anything not captured as unchecked. Captures stay outside the repo.
- Every PR body carries `ui-rules checked: yes, <what was checked>` (with an `unchecked:` list), or `ui-rules checked: n/a docs only`. A UI or copy PR without it is sent back.

## Workspace + paths

All file IO is `$BROWX_WORKSPACE`-rooted, never `cwd`. The chokepoint is `resolveWorkspacePath` in `src/util/workspace.ts`. The no-trace contract (recorded session artifacts leave no trace outside the workspace) is enforced by tests in `src/util/no-trace.test.ts`. Any new code path that touches the filesystem must go through `resolveWorkspacePath`.

## Worktree conventions

Parallel agents that modify the same working tree collide. Dispatch multi-agent work into git worktrees under `.claude/worktrees/` (or `<repo-parent>/<repo>-worktrees/<phase>/`). One agent = one worktree = one branch. Sibling agents declare ownership boundaries up front to avoid file conflicts at merge.

## Documentation contracts

Three doc surfaces with distinct contracts:

- **`docs/`**: public adopter contract. Published to browxai.com by Netlify via the Astro + Starlight site in `website/` (which syncs an allowlisted set of `docs/*.md` at build time). Every public behavior change updates `docs/tool-reference.md`, `docs/threat-model.md`, `docs/plugin-authoring.md`, `docs/plugins.md`, etc.
- **`docs/ai-context/`**: agent-facing routing layer. Discipline + architecture notes + lessons. Not published. Read before touching the relevant area. Subtree IA: `agent-process/`, `architecture/`, `tool-registration/`, `page-side-functions/`, `recorder-and-replay/`, `plugin-runtime/`, `secrets-and-egress/`, `testing/`, `release-process/`, `adopter-reports/`, `investigations/`. The macro-layer architecture doctrine (dependency direction, proven-seam test, performance budgets) is `architecture/architecture-principles.md`. Read it with `agent-process/code-quality.md` for any boundary, world-touching-surface, or hot-path change.
- **Colocated `README.md`**: per-package and per-subdirectory internal contracts (e.g. `packages/plugins/<name>/README.md`).

Every behavior-change diff includes a docs-impact pass: update `docs/tool-reference.md`, the relevant `docs/threat-model.md` row, the relevant capability table, AGENTS.md if a rule changed, and CHANGELOG. See [`docs/ai-context/agent-process/docs-impact.md`](docs/ai-context/agent-process/docs-impact.md).

## Adopter-feedback loop

Adopter reports become surface changes through this lane:

1. Report lands as `docs/ai-context/adopter-reports/<YYYY-MM-DD>-<slug>.md`.
2. Triage: each ask gets a verdict (in v0.x surface / behind capability / RFC / declined).
3. Capability lane: anything posture-broadening goes off-by-default with a capability gate.
4. Keystone coverage: a regression test in `test/` against real Chromium.
5. CHANGELOG entry + `docs/tool-reference.md` row.
6. The originating adopter report's "durable lessons captured" section points at the resulting CHANGELOG entry or roadmap item.

Current reports: see [`docs/ai-context/adopter-reports/`](docs/ai-context/adopter-reports/).

## Multi-harness auto-discovery

`AGENTS.md` is the single source of truth. Per-harness pointer files reference this file and never duplicate content:

- **Claude Code:** `CLAUDE.md` at repo root, a three-line pointer to `AGENTS.md`. Claude-Code-specific addenda (hooks, Skills) live under `.claude/`.
- **Cursor:** `.cursor/rules/00-substrate.mdc`, MDC frontmatter with `alwaysApply: true`, body `@AGENTS.md`.
- **Codex:** `.codex/config.toml` references `AGENTS.md` as the canonical rules file. Expert agent definitions live in `.codex/agents/`.
- **AGENTS.md-conformant harnesses** (future): load `AGENTS.md` directly. No further config needed.
- **Shared skills:** `.agents/skills/` holds per-domain skill definitions reusable across every harness adapter.

Adding a new harness: place a pointer file in the harness's discovery location, reference `AGENTS.md`. Do not copy rules.

## Expert agents

Repository-bundled expert agent definitions live in three mirrored locations:

- `.claude/agents/<name>.md`: Claude Code subagent registry.
- `.codex/agents/<name>.toml`: Codex agent registry.
- `.agents/skills/<name>.md`: cross-harness source of truth for non-harness-specific role logic.

Current agents: `tool-author`, `plugin-author`, `keystone-writer`, `capability-gate-auditor`, `security-reviewer`, `docs-impact-auditor`, `release-engineer`, `tracker-id-auditor`, `architecture-fitness-auditor`.

## Quality gate contract

All of the following must exit 0 on a clean branch:

```
pnpm typecheck
pnpm test
pnpm test:keystone
pnpm lint
pnpm format:check
pnpm build
```

Run this gate locally before pushing a behavior-change diff. CI runs the same gate.

The architecture fitness lane runs inside `pnpm test`; the dependency graph
(`pnpm depcruise`) and the duplication budget (`pnpm jscpd:check`) are separate
commands. A boundary change (engine seam, substrate port, tool-registration
host, dependency layering, a budget) additionally runs `pnpm depcruise` directly
for fast feedback. See
[`docs/ai-context/architecture/fitness-functions.md`](docs/ai-context/architecture/fitness-functions.md).

### Playwright specs and waits

New Playwright specs follow the Kalebtec E2E component-object standard: scoped Locator roots, components of at most 120 lines, lazy row handles, state-based waits, and shared test ids and fixtures. Keystones are tool-level vitest tests that drive the MCP server, so only the zero-sleep rule applies to them. Use `waitFor` from `test/keystone/fixture.ts` and add no new fixed sleeps. Existing sleeps migrate when a keystone is touched. The Playwright scripts under `scripts/` wait on real state (finished animations, a loaded result list, an attribute) and use no `waitForTimeout`.

## Related

- [`SECURITY.md`](SECURITY.md): vulnerability reporting + threat model summary.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): contributor workflow + DCO/CLA posture.
- [`RELEASING.md`](RELEASING.md): release ritual.
- [`docs/ai-context/README.md`](docs/ai-context/README.md): agent-facing routing layer index.
