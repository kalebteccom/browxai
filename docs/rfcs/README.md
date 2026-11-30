# RFCs

Numbered RFCs for substantive design proposals. Each RFC is `NNNN-short-slug.md` with sequential numbering. Not published to the site (the sync takes an allowlist of `docs/*.md` files); they live in the repo as design archive.

## Status

| #                                           | Title                                                                                                                                                                     | Status                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [0001](0001-extract-ergonomics.md)          | Extract ergonomics                                                                                                                                                        | Tracked. See CHANGELOG for landed proposals.                                                                                                           |
| [0002](0002-multi-engine-bidi.md)           | Multi-engine browser support (driver-port abstraction; Firefox/Safari/mobile, WebDriver BiDi)                                                                             | Draft. Research complete ([references/](references/)); Safari real-device lane pending reference 05.                                                   |
| [0003](0003-capability-ports-decoupling.md) | Capability-ports decoupling (engine-blind tool surface via capability substrates)                                                                                         | Landed. Action/Capture/Storage/Script/Emulation substrates shipped; see CHANGELOG.                                                                     |
| [0004](0004-architecture-hardening.md)      | Architecture hardening (a safety-critical maintainability standard + fitness-function guardrails)                                                                         | Draft. Adversarial audit, ten-law standard and phased plan complete, held to an iterate-until-clean review ([references/](references/) `0004-01..09`). |
| [0005](0005-attached-target-pool.md)        | Attached-target pool (per-session target identity, leases, heartbeat)                                                                                                     | Landed. Target identity, refcounted connection, lease table, ceiling, reclamation, dispatch-as-heartbeat, real-Chromium keystone, public docs.         |
| [0006](0006-flow-files-as-connectors.md)    | Flow files as connectors (typed inputs/outputs, assertions, compile to MCP)                                                                                               | Draft. Prerequisite 1 (recording read tools into the trace) has landed; the format additions and compile targets are unbuilt.                          |
| [0007](0007-session-replay.md)              | Session replay: append-only capture log, offline player, retroactive devtools                                                                                             | Phases 1-3 shipped in v0.10.1 (2026-09-14). P4 (panel plugin API) and P5 (tier-b re-execution) not built.                                              |
| [0008](0008-native-app-control.md)          | Native app control (iOS simulator and Android emulator as engines, one `.browx` archive)                                                                                  | Draft. Both engines are built. Section 10 plans the real-device lane (a manual runbook). Closes D8 in the decision matrix.                             |
| [0009](0009-page-free-session-port.md)      | A Page-free session port (close the `page()` bypass; Target / Event / Element substrates)                                                                                 | P1 shipped (#89): ports split, `TargetSubstrate`, declaration-keyed selection. P2-P5 not built.                                                        |
| [0010](0010-core-tool-profile.md)           | A core tool profile (a named subset of tools, listed only when asked for, to cut `tools/list` cost)                                                                       | Proposed, decision pending. Design only, nothing built.                                                                                                |
| [0011](0011-shell-route.md)                 | A shell route (call one tool from the command line against `serve --socket`, for agents with shell access)                                                                | Accepted, built. `browxai tools` and `browxai call`, a client of `serve --socket`.                                                                     |
| [0012](0012-signed-macos-app.md)            | A signed, notarized macOS app that hosts the server (login agent, bundled Node, optional bundled helper)                                                                  | Proposed. Owner direction recorded. Design, release scripts and the app sources written, nothing built on a Mac yet.                                   |
| [0013](0013-stdio-socket-bridge.md)         | A stdio-to-socket bridge (a CLI mode that relays an MCP client's stdio to the `serve --socket` daemon, so clients use the macOS app's server)                             | Accepted. S1 built (`browxai bridge`, the daemon listing, the socket check). S2 and S3 written, not yet run on a Mac.                                  |
| [0014](0014-ios-real-device-engine.md)      | The `ios-app` engine on a real iPhone (device discovery with `devicectl`, lifecycle and screenshots through WebDriverAgent, guard rails)                                  | Proposed, awaiting reviewer sign-off. Design only, nothing built.                                                                                      |
| [0015](0015-runtime-updates.md)             | A staged, auto-updating runtime and launcher for npm installs (side-by-side versions, a stable launcher path, verified updates, offline rollback)                         | Accepted. D1 to D21 signed off with their defaults and five refinements. Design only, nothing built.                                                   |
| [0016](0016-native-desktop-engines.md)      | Native desktop engines (`macos-app`, `windows-app`, `linux-app` over the OS accessibility trees, a signed helper per OS, the `native-desktop` capability and guard rails) | Proposed, awaiting reviewer sign-off. Design only, nothing built.                                                                                      |
| [0017](0017-android-physical-device.md)     | The `android-app` engine on a physical Android device (emulator-only gate S1, opt-in allowlisted device path with G1 to G14 guard rails, `doctor` checks and manual lane) | Accepted. D1 to D16 signed off with their recommended defaults. Design only, nothing built in this PR.                                                 |

## Reference corrections

- [`references/03-browxai-coupling-audit.md`](references/03-browxai-coupling-audit.md)
  was captured before the tool-registration decomposition. Its line counts are
  accurate **as of its commit** but stale now: `src/server.ts` is ~382 lines
  (composition only; the audit cites 12,889), and the tool registrations live in
  `src/tools/*-tools.ts` behind the `ToolHost` seam. Its coupling _map_
  (engine-agnostic vs. CDP-hard substrates) remains valid and is the input to
  [RFC 0004](0004-architecture-hardening.md)'s engine-seam work. For current
  structure see
  [`../ai-context/architecture/repo-map.md`](../ai-context/architecture/repo-map.md)
  and the enforced boundaries in
  [`../ai-context/architecture/fitness-functions.md`](../ai-context/architecture/fitness-functions.md).

## Adding an RFC

- A deep RFC may break its evidence, patterns, and specs into a companion suite
  `references/NNNN-NN-<slug>.md` (see 0004's suite). The spine stays the decision
  record; the references carry the depth.

- Reserve the next number.
- Filename: `NNNN-short-slug.md` (kebab-case slug).
- Body: problem statement, alternatives considered, recommendation, open questions.
- Add a row to the table above.
- Reference from CHANGELOG when implemented.
