# RFC 0024: First-run experience

**Date:** 2026-12-06
**Status:** Implemented (manual hardware and live-site checks still open). Shipped by 0.29.0: the findings registry (S1), the CLI output layer (S2), the en and es CLI catalogs (S3), the no-argument menu (S4), the command link rule and writer (S5), the short command in `init` and doctor output (S6), doctor codes and `--fix` (S7), the shared setup record (S8), `browxai setup` (S9), the app first-run state model (S10), the app wizard model (S11) and views (S12), the app command line tool step (S13), the Health pane (S14), the error text pass (S15), and the Linux and server installer (S19). S16 (app localization: `en.lproj` and `es.lproj` catalogs, `CFBundleLocalizations`, `build-app.sh` bundling, wizard chrome, popover first-run state, Health strings, and pane catalogs) shipped by 0.30.0 (unverified on a live Spanish macOS run). S0 (stable `https://github.com/kalebteccom/browxai/releases/latest` download page URL for versioned per-architecture macOS zips alongside `brew install --cask kalebteccom/tap/browxai`, `browxai.com/install.sh` 302 redirects in 0.29.1, and refreshed tap notes in `docs/roadmap.md` and `RELEASING.md`; no separate versionless direct macOS zip URL) is verified complete. S17 (download section, Step 1 split on README, site hero and getting-started, site `locales` config with `es` pages for hero and getting-started, link from `guides/runtime-updates.md`, updated `browxai setup` and interactive menu guidance, and static guard tests) is verified complete (live site build and Netlify deploy not run locally). S18 (threat-model rows `SR1` to `SR4` for `setup-record.json` and `DF1` to `DF5` for `doctor --fix`, CHANGELOG, and the section 12 manual checklists for macOS and Linux) is verified complete (unreleased; no live clean-account macOS or clean Linux VM run recorded yet). Defaults are taken for every open question in section 14, except Q1, which the owner overruled on 2026-12-06 (section 15), and Q3, which the owner confirmed the same day.
**Extends:** [RFC 0012](0012-signed-macos-app.md) (the app, its login agent, the cask), [RFC 0013](0013-stdio-socket-bridge.md) (the bridge), [RFC 0015](0015-runtime-updates.md) (the npm runtime and its launcher link), [RFC 0020](0020-app-capability-settings.md) (capability settings, owner authentication, the safe writer, the section 10 amendment), [RFC 0022](0022-app-update-check.md) (updates, its S10 docs slice), [RFC 0023](0023-all-settings-in-the-app.md) (every setting in the app, its registry, slices S1 to S15).
**Input:** [Onboarding and CLI first-run UX audit](../ai-context/investigations/2026-12-06-onboarding-ux-audit.md). Gap ids (G1.1 and so on) below are that audit's.

---

## Decisions

Owner rulings on open questions, newest last. Section 14 holds the full table and the other defaults.

| Q   | Decision                                                                                                                                                             | Status                          | Date       | Where                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------- | ------------------------------------ |
| Q1  | Add a one-line curl-pipe-to-shell installer for Linux and servers. The macOS app and the Homebrew cask stay the primary path on a Mac. The default was no installer. | Decided, overruling the default | 2026-12-06 | Section 15, slice S19, section 14 Q1 |
| Q3  | Desktop permissions (Accessibility and Screen Recording) are required in the wizard only when `native-desktop` is enabled.                                           | Confirmed                       | 2026-12-06 | Section 2.2, section 14 Q3           |

---

## Problem statement

A person who installs browxai today meets it in one of four disconnected places: an npm quickstart that never mentions the Mac app, a three-step app welcome that marks itself complete on any close, a CLI with no setup command, and error text that reads as a broken install before anything was set up. The audit found two first-use breaks (no documented way to get the app, and a Start button that likely fails on a fresh install) and 30 more gaps.

This RFC turns the audit into one design: one first-run flow with two front ends (the CLI wizard and the app wizard), one fact model both read, one small shared record for what only the person can say, and one doctor whose findings carry the same codes in the app and the CLI.

---

## Product standards

These come from a company-wide onboarding and CLI direction set by the owner. Every section below cites the one it serves.

| #   | Standard                                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PS1 | Desktop-app-first on personal computers. Where an app exists for the OS, step 1 asks Personal device (download the app as the primary path, the CLI as the alternative) or Server or VM (CLI wizard). Browxai.app exists for macOS only.                  |
| PS2 | One unified wizard that handles every first-time state inline: missing permissions, initial setup, missing consent. No bouncing across disconnected pages.                                                                                                |
| PS3 | No scary first-time empty states. Listing sessions, devices or apps, or connecting, never shows an error before first setup completes. A solo user is never told they wait on an admin.                                                                   |
| PS4 | A polished CLI install and setup: human step output, no raw log walls, product ASCII branding, English and Spanish, the short command name everywhere, and the command runnable in the same terminal right after install.                                 |
| PS5 | The wizard exists in the CLI and in Browxai.app. Every step has a way back with its state kept, a visible way to leave, and a way to resume. No one-way dead ends.                                                                                        |
| PS6 | A self-service doctor in the app and in the CLI. Every setup, connection, permission, key or approval problem is a finding with a stable code, one fix action, and no internal path in its text. One registry feeds both surfaces.                        |
| PS7 | Anything that needs setup or a setting on any surface is handled in onboarding and stays in sync across the CLI wizard, the app wizard and any web surface. Setup state is read from reality; one small shared record holds what only the person can say. |

---

## Grounded codebase baseline

Line numbers drift; file and function names are the stable reference. Read on the commit this RFC lands on.

| Area                    | What the code does today                                                                                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No-argument start       | `src/cli.ts`: with no subcommand it starts the MCP server on stdio. When `process.stdin.isTTY` it writes a hint to stderr. Info logs (`starting {...}`, `policy {...}`, `MCP server up on stdio`) print around the hint. stdout is never checked.                               |
| Commands                | `src/cli/register-commands.ts`: `doctor`, `chrome`, `init`, `serve`, `tools`, `call`, `bridge`, `runtime`, `desktop`, `plugin`. No `setup`.                                                                                                                                     |
| Doctor                  | `src/cli/doctor.ts` builds `Check` rows (`name`, `ok`, `detail`, `fix`, `info`, `warn`). `doctor-summary.ts` groups them into areas, prints `next:` lines and suggests `npx -y browxai`. `--json` prints `{ version, ok, checks }`, which `browxai runtime` compares. No codes. |
| Runtime link            | `src/cli/runtime-link.ts` `linkLauncher()`: links only to `~/.local/bin/browxai`, only with `--link`, never replaces a file that is not a link to this launcher, and warns when the directory is not on `PATH`.                                                                 |
| App welcome             | `macos/launcher/status-onboarding-model.swift`: three steps (Welcome, Set up, Done), `requiredReady` covers service, helper and both permissions. Completion is one `UserDefaults` flag, `com.kalebtec.browxai.onboarding.completed.v1`, set by any close.                      |
| App state               | `status-model.swift`: `DaemonState` (`running`, `stopped`, `unknown`), login item states (`enabled`, `requiresApproval`, `notRegistered`, `notFound`, `unsupportedMacOS12`), helper (`reachable`, `notRunning`, `unreachable`).                                                 |
| Approvals               | `status-operator-host-model.swift`: `OperatorHostState` `off(unsigned / anotherInstance / failed)`, `waiting`, `ready`. `waiting` reads "Approvals: Not connected" on every fresh install.                                                                                      |
| App build               | `scripts/macos/build-app.sh` compiles the launcher and helper with `swiftc`, no Xcode project, so no String Catalog compile step exists. `CFBundleDevelopmentRegion` is `en` with no `CFBundleLocalizations`.                                                                   |
| Localization            | None in the CLI, the app or the site.                                                                                                                                                                                                                                           |
| Shared registry pattern | RFC 0023 section 2.2: a JSON registry under `src/`, a generator script writing a checked-in Swift file, and a TS test that regenerates it and fails on any difference. CI builds no Swift but compares text.                                                                    |
| Work in flight          | The app's Start button registering the login agent through `SMAppService` when it is not registered (audit G2.1, G2.2) is in progress on branch `fix/app-start-registers-agent`. This RFC builds on it and does not repeat it.                                                  |

---

## 1. Entry points

| Where the person starts           | What they see first                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The site, README, getting-started | Step 1 is a choice: "Personal Mac: download the app" (the release zip and `brew install --cask kalebteccom/tap/browxai`) or "Server, VM, Linux or Windows: the command line". The CLI path stays one click away on a Mac. On Linux and servers the command line choice shows the one-line installer of section 15 beside the npm route. A Mac never sees the installer in this choice. |
| Browxai.app, first launch         | The app wizard (section 3).                                                                                                                                                                                                                                                                                                                                                            |
| `browxai setup`                   | The CLI wizard (section 4). Step 1 asks personal or server, default from detection.                                                                                                                                                                                                                                                                                                    |
| `browxai` with no arguments       | In an interactive terminal (section 4.1 guard), the banner and a short menu whose default is setup until setup has completed once. Anywhere else, the MCP server, unchanged.                                                                                                                                                                                                           |
| An MCP client before setup        | Connect and tool errors in the first-run voice of section 7, each naming one next step.                                                                                                                                                                                                                                                                                                |

**PWA.** browxai has no PWA and this RFC recommends none. Every setup step touches the operating system: login items, privacy permissions, `PATH`, client config files in the home directory. A web page cannot do any of them, so a PWA wizard would need a local HTTP listener with write access to those places. That listener is a new attack surface (DNS rebinding, cross-site requests to localhost) and buys no step the app or the CLI cannot already do. No use case asks for one today. If one appears (setting up a remote server from a phone, say), it gets its own RFC and reads the same shared record (section 2.4). The public site stays documentation: it holds no setup state and shows commands and download links only.

---

## 2. State model

One model drives both wizards, the doctor and the app's first-run display.

### 2.1 Facts

A fact is something the system can check right now. Step completion is computed from facts every time a wizard or the doctor looks. Nothing stores "this step is done" for a fact-backed step.

| Fact                         | Meaning                                                                 | App reads it from                                     | CLI reads it from                                                                  |
| ---------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `service.registered`         | Login agent registered and allowed                                      | `SMAppService` status                                 | the launcher's `login-item status` (macOS with the app), else n/a                  |
| `service.running`            | The daemon process runs                                                 | `launchctl print`                                     | same, through the launcher                                                         |
| `service.answering`          | The daemon socket answers an MCP `initialize`                           | socket probe                                          | socket probe (`browxai bridge` code path)                                          |
| `helper.running`             | The desktop helper answers `hello`                                      | helper socket                                         | `browxai desktop permissions` code path                                            |
| `permission.accessibility`   | The helper holds Accessibility                                          | helper `hello`                                        | same                                                                               |
| `permission.screenRecording` | The helper holds Screen Recording, and whether it needs a relaunch      | helper `hello`                                        | same                                                                               |
| `command.onPath`             | `browxai` resolves on `PATH` to this install                            | `PATH` from the login shell (section 9)               | the current process `PATH`                                                         |
| `clients.connected`          | Client configs that name this install (bridge entry or short command)   | the MCP Clients detection in `status-mcp-*`           | `init-clients.ts` detection                                                        |
| `capabilities.effective`     | The capability set the daemon starts with                               | the RFC 0023 effective record, else the settings file | `get_config` over the socket when a daemon answers, else the env and `config.json` |
| `browser.available`          | Chrome or a bundled Chromium is launchable                              | the daemon's doctor rows                              | doctor `chrome` and `chromium` rows                                                |
| `workspace.writable`         | The workspace exists and is writable                                    | doctor rows over the socket                           | doctor `workspace` row                                                             |
| `approvals.channel`          | Operator channel state                                                  | `OperatorHostState`                                   | n/a (app-only fact; the CLI says "see Browxai, Health")                            |
| `app.installed`              | A signed Browxai.app with bundle id `com.kalebtec.browxai` is installed | itself                                                | Launch Services lookup by bundle id on macOS                                       |

Probes return facts, a pure function turns facts into findings (section 5), and a step is done when no finding maps to it (section 5.1 `step` field). The wizard and the doctor therefore agree by construction.

### 2.2 Steps

| Step id       | App wizard                      | CLI wizard                                             | Done when (facts)                                            | Required                                                  |
| ------------- | ------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------ | --------------------------------------------------------- |
| `welcome`     | Welcome                         | Banner and language                                    | always                                                       | n/a                                                       |
| `device`      | not shown (the app is personal) | Personal or server                                     | record holds `deviceKind`                                    | yes (CLI)                                                 |
| `app-offer`   | not shown                       | Install the Mac app (macOS personal)                   | `app.installed`, or the person chose the CLI                 | no                                                        |
| `service`     | Background service              | Background server (app installed only)                 | `service.registered`, `service.running`, `service.answering` | yes with the app                                          |
| `command`     | Command line tool               | Command on your `PATH`                                 | `command.onPath`                                             | no in the app, yes in the CLI                             |
| `browser`     | not shown (daemon checks)       | Browser                                                | `browser.available`                                          | yes in the CLI                                            |
| `clients`     | Connect your AI tool            | Connect your AI tools                                  | `clients.connected` non-empty                                | no                                                        |
| `consent`     | What agents may do              | What agents may do                                     | record holds `consent` for the current default set version   | yes                                                       |
| `permissions` | Desktop permissions             | Desktop permissions (Linux AT-SPI2, macOS via the app) | both permissions held                                        | only when `native-desktop` is in `capabilities.effective` |
| `check`       | folded into Done                | Check                                                  | no blocking finding                                          | n/a                                                       |
| `done`        | Done                            | Done                                                   | n/a                                                          | n/a                                                       |

Permissions come after consent, so a person who only drives browsers is never asked for Accessibility or Screen Recording. Today's `requiredReady` requires both permissions for everyone; this RFC narrows it (Q3, confirmed by the owner on 2026-12-06).

A step that does not apply (no app installed, `native-desktop` off) is left out of the count, so the footer reads "Step 3 of 5" with no gaps.

### 2.3 Navigation

- **Back** on every step but the first. Back never undoes an action that already changed the system (a registered service, a written client entry); the step shows it as done. Choices not yet applied (selected clients, consent switches, the device answer) are kept in memory and in the record's per-surface draft (section 2.4), so Back then Next shows them as left.
- **Next** is enabled when the step is done or not required. A required step that is not done shows its fix action and, where safe, "Skip for now". Skipping a required step leads to "Almost there" at Done with the open items listed.
- **Leave** is always visible: a "Finish later" button in the app's window footer, and `q` or Ctrl+C in the CLI. Leaving saves the position and says how to come back: "Setup paused. Run `browxai setup` to continue." The app keeps a "Finish setup (step 3 of 5)" row at the top of the popover and on Overview until setup completes.
- **Resume** opens at the first step that is not done, computed from facts, so a step completed elsewhere never shows as pending. If the saved position is earlier than that, the wizard says "Picked up at step 4. Steps 1 to 3 are done." and Back still reaches them.
- **No dead end.** Every screen has Back, Leave, or both. Done has "Review setup", which reopens step 1 with everything shown as done.

### 2.4 The shared setup record

Facts cover what the system can check. A handful of things only the person can say. They live in one record that the app's launcher and the CLI both read and write.

**Location.**

| Platform | Path                                                                       | Notes                                                                                                                                               |
| -------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | `~/Library/Application Support/Browxai/setup-record.json`                  | Beside `daemon-settings.json`. The CLI uses this path on macOS whether or not the app is installed, so a later app install finds the CLI's answers. |
| Linux    | `$XDG_CONFIG_HOME/browxai/setup-record.json`, default `~/.config/browxai/` | No app; the CLI is the only writer.                                                                                                                 |
| Windows  | `%APPDATA%\browxai\setup-record.json`                                      | No app; the CLI is the only writer.                                                                                                                 |

The directory is outside every workspace. RFC 0023 section 4 already refuses a workspace that contains `~/Library/Application Support/Browxai`; S8 extends the same refusal to the Linux and Windows directories, so no workspace tool can resolve to the record.

**Contents.** Version 1:

```json
{
  "version": 1,
  "deviceKind": { "value": "personal", "by": "cli", "at": "2026-12-06T10:02:11Z" },
  "language": { "value": "es", "by": "app", "at": "2026-12-06T10:05:40Z" },
  "consent": {
    "defaultsVersion": 1,
    "desktopApps": false,
    "by": "app",
    "at": "2026-12-06T10:06:02Z"
  },
  "skipped": { "clients": { "by": "cli", "at": "2026-12-06T10:03:00Z" } },
  "completedOnce": { "by": "app", "at": "2026-12-06T10:07:30Z" },
  "drafts": {
    "app": { "step": "clients", "selectedClients": ["claude-desktop"] },
    "cli": { "step": "browser" }
  }
}
```

- `deviceKind`: `personal` or `server`.
- `language`: `en`, `es`, or absent (follow the system).
- `consent`: the person saw and confirmed the "What agents may do" step for one version of the default set, and gave the desktop apps answer. It records the answer. The capability set itself lives in RFC 0020's settings file (app) or the env and `config.json` (CLI), written through their own gates.
- `skipped`: steps the person chose to skip, so a wizard does not ask again on resume. A skipped step whose facts later turn true is simply done.
- `completedOnce`: set on the first Done with every required step done. It is history, so it is stored. It switches the app from first-run display to normal display (section 7).
- `drafts`: per surface, the step position and choices not yet applied. Each surface owns its own draft and never edits the other's.

The record never holds secrets, tokens, paths, client config contents, origins or app names. A field outside the schema makes the reader ignore the whole record and start from facts only, and the next write replaces it after a backup.

**Writes.** Owner-only, file mode 0600, directory 0700 when browxai creates it. Both writers follow the RFC 0020 safe-writer rules: trusted directory chain, a regular file owned by the user, no symlink, size cap 64 KB, temp file in the same directory, fsync, `rename(2)`. Each write re-reads the record first and changes only the fields it sets (the W9 rule), so the app and the CLI writing at once lose nothing except in a same-field race, where the later write wins. The app writes through the existing Swift safe writer; the CLI gets a TS writer with the same rules and tests (S8). No daemon code reads or writes the record, and a fitness test fails when any `src/` module outside `src/setup/` names it.

**Conflict rules.**

1. Reality wins over a stored field. A fact-backed step is done when its facts say so, whatever any record or draft says, and pending when they say otherwise, even after `completedOnce`.
2. For person-only fields, the newest `at` wins. Each field carries its own `by` and `at`, so a CLI answer to `deviceKind` and an app answer to `language` never clobber each other.
3. A draft never overrides a fact or a person-only field. It only restores unapplied choices and the position.
4. `consent` with an older `defaultsVersion` than the running build counts as missing, so a release that changes the default set asks once again.
5. The legacy `UserDefaults` flag is read once, on the first launch of a build with this RFC. Set, with every required step done by facts, it writes `completedOnce` with `by: "app-legacy"`. Set but not done, it writes nothing, opens no wizard, and shows the "Finish setup" row. The flag is then left alone.

**What a step shows when the other surface completed it.** For a person-only step, done with its source: "Done in the command line on 6 December" or "Done in the Browxai app". For a fact-backed step, "Done" alone, since the fact is the evidence. For `consent`, the recorded answer and a "Change" action that opens the same screen with those answers preselected.

### 2.5 Settings outside onboarding

PS7 asks that any setting a person must set to use browxai be reachable in onboarding. The rule: a setting with no safe default that a first session needs is a wizard step. Today that is the background service, the command, a browser, a client entry, consent with the desktop apps answer, and the desktop permissions. Everything else in RFC 0023's registry has a working default and stays in its pane. A new setting that lands without a default must add a step or a finding, and an S1 parity test checks that every RFC 0023 registry entry with no default and `status: settable` names one.

---

## 3. The app wizard

A new pure model replaces the three steps in `status-onboarding-model.swift`. The view stays one window.

| Step                 | Content                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Welcome              | One line on what Browxai does, one line that the app asks GitHub for updates once a day and sends nothing about you (RFC 0022 Q1). Language follows the system; a small picker writes `language`.                                                                                                                                                                                         |
| Background service   | One row with Start, which registers the agent when needed (the in-flight branch), and a feedback line under it fed by the popover's `ActionFeedback` (G2.2). "Needs your approval" shows Open Login Items with one line on why macOS asks, and the row polls until it turns green (G2.9).                                                                                                 |
| Connect your AI tool | The MCP Clients cards inline, detected clients first, each with Connect and its result. Entries use the bridge form, and terminal snippets use `browxai` when `command.onPath` is true (G2.5, G4.6). Optional.                                                                                                                                                                            |
| What agents may do   | The default capability set in plain words, a switch for desktop apps (`native-desktop`, through RFC 0023 S4's gate), and two lines on approvals: Browxai asks you before some actions, and some answers ask for Touch ID or your password. "Show an example" renders the approval prompt from `status-prompt-model.swift` with sample text marked "Example"; nothing is sent or recorded. |
| Desktop permissions  | Only when desktop apps are on. One permission per row, each with a line that the macOS prompt names "Browxai Desktop Helper". Allow on a row that was never asked, Open Settings on a denied row, a relaunch hint when Screen Recording needs it, live polling (G2.3, G2.4).                                                                                                              |
| Command line tool    | "Use browxai in Terminal" with the target directory named in words ("in your Homebrew folder", "in your personal bin folder"), Install, and the result. Skipped when the cask already linked it (section 9). Optional.                                                                                                                                                                    |
| Done                 | "You're all set" only when every required step is done, else "Almost there" with the open items and a button each (G2.7). "Review setup" goes back to step 1.                                                                                                                                                                                                                             |

The helper protocol's `requestPermissions` gains an optional `kind` (`accessibility`, `screenRecording`) so the wizard asks one at a time. The launcher role keeps the same three allowed methods in `peer-auth.swift`.

The app opens the wizard at launch when `completedOnce` is absent and the person did not press "Finish later" in the last run. After "Finish later" it waits for the person: the popover row, the Overview line, or Settings, General, "Set up again".

---

## 4. The CLI wizard

`browxai setup` runs the steps of section 2.2 in a terminal.

| Step                   | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Banner and language    | Banner (section 6.2), then the language in use with "change with `--lang`".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Personal or server     | Default from detection: macOS with a GUI session (`launchctl managername` reports Aqua and `SSH_CONNECTION` is unset) is personal; Linux with no `DISPLAY` and no `WAYLAND_DISPLAY`, or any `SSH_CONNECTION`, is server; Windows is personal. The answer changes defaults only (headed or headless, which steps show), never posture.                                                                                                                                                                                                                                                                                   |
| Install the Mac app    | macOS and personal only. If the app is installed: "Open Browxai to finish setting up" opens it on the wizard and the CLI exits 0 with a line saying so. If not: install with `brew install --cask kalebteccom/tap/browxai` after an explicit yes when `brew` is on `PATH`, else open the download page. "Continue in the command line" is always offered.                                                                                                                                                                                                                                                               |
| Background server      | Only with the app installed and the person continuing in the CLI: registers and starts the login agent through the launcher's `login-item` commands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Command on your `PATH` | Runs the section 9 rule. On a runtime install it links by default (G4.5). When nothing safe exists it links into `~/.local/bin` and prints one line to paste into this terminal (`export PATH="$HOME/.local/bin:$PATH"`) plus an offer to add it to the shell profile. On Linux with the answer Server or VM, when this copy is a temporary one (an `npx` run), it also offers the section 15 installer: an explicit yes in a terminal, the script saved to a private temporary file, its address and `--dry-run` shown first, then run as `sh <file>`. `--yes` and `CI` never run it, and nothing is piped to a shell. |
| Browser                | Uses Chrome when found; otherwise offers the install route the doctor's `chrome` row names today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Connect your AI tools  | Detected clients as a numbered multi-select, then "Write these entries? [Y/n]" and "Show changes? [y/N]". Entries use the short command (G4.2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| What agents may do     | The default set in plain words. On a server, how to widen is one line pointing at the capabilities guide; the wizard writes no widening.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Desktop permissions    | Linux: the AT-SPI2 check and its one command. macOS without the app: the System Settings route for the terminal's own grant, and a line that the app keeps grants across updates.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Check                  | The `init` smoke check and the doctor findings, one line each.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Done                   | Three next commands at most, all short form.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Prompts: Enter takes the default, `b` goes back, `q` leaves. `--yes` takes every default with no prompt and is the only way to run with stdin not a TTY; without it, a non-interactive stdin exits 2 with "Run `browxai setup` in a terminal, or add `--yes`." Other flags: `--device personal|server`, `--clients <list>`, `--lang en|es`, `--verbose`, `--json` (section 6.1). `init <dir>` stays as the non-interactive workspace writer and gains the short-command output.

### 4.1 The no-argument menu guard

`browxai` with no arguments is the stdio MCP server, and MCP clients spawn it with piped stdio. A banner or a menu on stdout would corrupt the wire. The menu shows only when all of these hold:

- `process.stdin.isTTY` and `process.stdout.isTTY` are both true;
- there are no arguments at all (a server flag such as `--engine` means server);
- `CI` is unset.

Otherwise the server starts exactly as today. `--stdio` forces server mode for a client that spawns through a pseudo-terminal. The guard itself writes nothing, and the menu writes to stdout only after the guard passes. The existing stderr hint stays for server starts with a TTY on stdin.

| stdin TTY | stdout TTY | Arguments    | `CI` | Result                   |
| --------- | ---------- | ------------ | ---- | ------------------------ |
| yes       | yes        | none         | no   | banner and menu          |
| yes       | yes        | none         | yes  | server, stderr hint      |
| yes       | no         | none         | no   | server, stderr hint      |
| no        | yes        | none         | no   | server                   |
| no        | no         | none         | no   | server (MCP client case) |
| yes       | yes        | `--stdio`    | no   | server, stderr hint      |
| yes       | yes        | `--engine x` | no   | server, stderr hint      |

Menu: "1 Set up browxai", "2 Check this machine", "3 Start the MCP server here", "4 Help", "q Quit". Enter picks setup until `completedOnce`, then the check.

---

## 5. The doctor

### 5.1 The finding registry

One file, `src/doctor/findings.json`, describes every finding. The pattern is RFC 0023's: `scripts/gen-doctor-findings.mjs` writes `macos/launcher/status-doctor-findings.generated.swift`, and a TS test regenerates it in memory and fails when the checked-in file differs.

| Field       | Meaning                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `code`      | Stable id, `area.condition` in kebab case. Never renamed; a retired code moves to `retired` with its replacement.           |
| `area`      | Grouping for display, matching the doctor summary areas.                                                                    |
| `severity`  | `blocking` (browxai cannot do its main job), `attention`, `info`.                                                           |
| `detect`    | The fact expression that raises it, evaluated by the pure `findingsFrom(facts)` in TS and Swift.                            |
| `step`      | The wizard step it maps to, or null. Before `completedOnce`, a finding with a step shows as that step not done (section 7). |
| `surfaces`  | `app`, `cli` or both.                                                                                                       |
| `platforms` | `macos`, `linux`, `windows`.                                                                                                |
| `fix.app`   | An action id from a closed Swift enum, shown as one button.                                                                 |
| `fix.cli`   | A `browxai ...` command, an action id `doctor --fix` runs, or an instruction key.                                           |
| `text`      | Catalog keys for title and body, resolved in `en` and `es` (section 6.4).                                                   |
| `details`   | Fields shown only under Details or `--verbose` (paths, errno, raw reasons).                                                 |

Detection is a pure function from facts, so one golden file, `test/fixtures/doctor/facts-to-findings.json`, holds fact sets with the expected codes; the TS test and the Swift self-check both run it.

### 5.2 Initial findings

| Code                                   | Detection                                                                  | Severity  | Fix action (app / CLI)                                                                    | Surface |
| -------------------------------------- | -------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------- | ------- |
| `install.node-too-old`                 | Node below 22 on an npm install                                            | blocking  | n/a / "Install Node 22 or later", with the docs link                                      | cli     |
| `install.incomplete`                   | The built CLI is missing from the install                                  | blocking  | Download Browxai again / the reinstall command for this install kind                      | both    |
| `install.app-signature-invalid`        | The app bundle fails `codesign --verify --strict` or has no team id        | blocking  | Download Browxai again / open the download page                                           | both    |
| `install.app-not-in-applications`      | The app runs from a translocated or download location                      | attention | Move to Applications / instruction                                                        | app     |
| `command.not-on-path`                  | `browxai` does not resolve on `PATH`                                       | attention | Install command line tool / `browxai doctor --fix command.not-on-path`                    | both    |
| `command.shadowed`                     | Another `browxai` comes first on `PATH` and is not this install            | attention | Show which install wins and how to remove it / the same, as an instruction                | both    |
| `service.not-registered`               | Login agent not registered                                                 | blocking  | Turn on / `browxai doctor --fix service.not-registered`                                   | both    |
| `service.needs-approval`               | Login agent waits for approval in Login Items                              | blocking  | Open Login Items / opens the same pane                                                    | both    |
| `service.not-running`                  | Registered, not running                                                    | blocking  | Start / `--fix` starts it through the launcher                                            | both    |
| `service.not-answering`                | Running, the socket does not answer `initialize` in 5 s                    | blocking  | Restart / `--fix` restarts it                                                             | both    |
| `helper.not-running`                   | Desktop apps on and the helper does not answer                             | attention | Start helper / `--fix` starts it                                                          | both    |
| `permission.accessibility-missing`     | Desktop apps on, Accessibility not held                                    | blocking  | Allow, or Open Settings when denied / opens the pane                                      | both    |
| `permission.screen-recording-missing`  | Desktop apps on, Screen Recording not held                                 | blocking  | Allow, or Open Settings when denied / opens the pane                                      | both    |
| `permission.screen-recording-relaunch` | Granted, the helper still reports it missing                               | attention | Restart helper / `--fix` restarts it                                                      | both    |
| `approvals.channel-failed`             | `OperatorHostState.off(.failed)`                                           | attention | Restart Browxai / n/a                                                                     | app     |
| `approvals.another-copy`               | `OperatorHostState.off(.anotherInstance)`                                  | attention | Show the other copy in Finder / n/a                                                       | app     |
| `approvals.unsigned-build`             | `OperatorHostState.off(.unsigned)`                                         | info      | Download the signed app / n/a                                                             | app     |
| `approvals.token-unreadable`           | The channel's token file is missing, not 0600, or not owned by the user    | attention | Restart Browxai (recreates it) / n/a                                                      | app     |
| `owner-auth.unavailable`               | `LAContext` cannot evaluate `.deviceOwnerAuthentication`                   | attention | Open Touch ID and Password / n/a                                                          | app     |
| `client.none-connected`                | No client config names this install                                        | info      | Connect your AI tool / `browxai setup` at the clients step                                | both    |
| `client.entry-stale`                   | A client entry names a command or bundle that no longer exists             | blocking  | Repair entry / `--fix` rewrites it with the short command, after a confirm                | both    |
| `client.entry-own-server`              | With the app installed, a client entry starts its own server               | info      | Use the Browxai service / `--fix` switches it to the bridge entry, after a confirm        | both    |
| `consent.pending`                      | `consent` missing or older than the default set version                    | info      | Review what agents may do / `browxai setup` at the consent step                           | both    |
| `settings.file-invalid`                | The RFC 0023 effective record says the last start failed closed            | blocking  | Open Advanced / an instruction to open the app                                            | app     |
| `settings.saved-list-narrows`          | A saved `config.json` capability list narrows below the ceiling            | attention | Repair (RFC 0020 narrowing repair) / the `reset_config` route as a command                | both    |
| `browser.unavailable`                  | No Chrome and no bundled Chromium                                          | blocking  | Install Chrome (opens the download page) / the install route the `chrome` row names today | both    |
| `workspace.not-writable`               | Workspace missing or not writable                                          | blocking  | Open Storage (RFC 0023 S11) / instruction                                                 | both    |
| `desktop.no-apps-listed`               | Desktop apps on, no app listed                                             | info      | Add an app (Desktop Apps pane) / instruction                                              | both    |
| `desktop.linux-atspi-off`              | Linux, AT-SPI2 bus not reachable                                           | attention | n/a / the one command the Linux desktop row prints today                                  | cli     |
| `credentials.provider-missing`         | `credentials` on and the provider's executable is not found                | attention | Open Credentials (RFC 0023 S12) / instruction naming the provider                         | both    |
| `windows.long-paths-disabled`          | Windows, a long workspace or profile path and `LongPathsEnabled` off       | attention | n/a / instruction                                                                         | cli     |
| `windows.powershell-policy`            | Windows, execution policy `Restricted` or `AllSigned` blocks `browxai.ps1` | attention | n/a / instruction                                                                         | cli     |
| `windows.path-shim-missing`            | Windows, no `PATH` entry holds `browxai.cmd` or `browxai.exe`              | attention | n/a / instruction                                                                         | cli     |
| `windows.not-interactive-session`      | Windows, desktop apps on and the process runs over SSH or in session 0     | attention | n/a / instruction                                                                         | cli     |
| `windows.onedrive-workspace`           | Windows, the workspace or profile is inside a OneDrive folder              | attention | n/a / instruction                                                                         | cli     |
| `windows.defender-quarantine-hint`     | Windows, the desktop helper is missing, blocked or an unsigned override    | attention | n/a / instruction                                                                         | cli     |

Severity before setup: a `blocking` finding with a `step` renders as that step not done, with the neutral first-run look. Findings with no step (`install.app-signature-invalid`, `settings.file-invalid`) render as attention even on first run, since they are real failures. Update status stays with RFC 0022 and is not a finding.

### 5.3 The app's Health pane

A "Health" pane, second in the sidebar after Overview (this amends the order in RFC 0023 section 5.1). One row per finding, worst first: title, one-line body, the fix button, and a Details disclosure with the code and the `details` fields. Overview shows one line, "2 things need attention", linking to it. The pane re-probes on window focus, every 5 seconds while visible, and on "Check again". "Copy report" copies codes, severities, app and macOS versions and the architecture, and nothing else: no paths, user names, origins, app names or tokens.

### 5.4 `browxai doctor`

- Every row that raises a finding prints its code in dim text at the end of its `next:` line, so a person can search for it.
- Before `completedOnce`, with any step-mapped finding, the first line reads "browxai isn't set up yet. Run `browxai setup`." and the rows below use the first-run voice.
- `--fix <code>` runs the finding's CLI fix when it is a closed action id. `--fix` with no code walks each fixable finding with a yes or no prompt, TTY only. Every fix is a local, reversible action on browxai's own state or a confirmed client entry write. No fix runs `sudo`, a shell string from the registry, or anything over the network.
- `--json` keeps `version`, `ok` and `checks` for `browxai runtime` and adds `findings: [{ code, severity, area, title, fix }]` with text in the selected language.
- Exit codes keep today's meaning: non-zero when a row fails. A step-mapped finding before `completedOnce` exits 0 with the lead line, since nothing is broken yet.
- The "All good" line suggests the client entry form that matches the install (G4.7).

---

## 6. The CLI output layer

### 6.1 One renderer

A new module, `src/cli/ui/`, owns every line the interactive commands print (`setup`, `doctor`, `init`, `runtime install`, the menu). Commands emit events (`step`, `ok`, `warn`, `fail`, `note`, `prompt`, `detail`); a renderer chosen once per process prints them.

| Renderer | When                             | Output                                                                                       |
| -------- | -------------------------------- | -------------------------------------------------------------------------------------------- |
| `tty`    | stdout is a TTY, no `--json`     | Banner, step counter, color, glyphs `✓ ⚠ ✗`, wrapping at the terminal width up to 80         |
| `plain`  | stdout not a TTY, or `TERM=dumb` | No banner, no color, the words `ok`, `warn`, `fail`; one event per line                      |
| `json`   | `--json`                         | `setup`: one JSON object per line per event. `doctor`: one document. Nothing else on stdout. |

Color is off when `NO_COLOR` is set to any value, `TERM=dumb`, or stdout is not a TTY; `FORCE_COLOR` turns it on. Glyphs fall back to the words when the locale charset is not UTF-8.

Step lines:

```text
[2/6] Command on your PATH
      ✓ browxai runs in this terminal
[3/6] Browser
      ⚠ Chrome isn't installed
        next: install Chrome, then press Enter
```

`detail` events (paths, JSON dumps, diffs, errno, the absolute launcher path) print only with `--verbose`. Home is shown as `~` even there.

**Logs.** `src/util/logging.ts` gains a process-level threshold. Interactive commands in a TTY set it to `warn` unless `--verbose` is given; server mode keeps today's levels on stderr. No new environment variable, so RFC 0023 Q11 stands.

### 6.2 Banner

At most six lines and 50 columns, printed by the `tty` renderer only, and replaced by `browxai <version>` on one line when the terminal is narrower than 50 columns.

```text
 _                                          _
| |__   _ __   ___  __      ____  __  __ _ (_)
| '_ \ | '__| / _ \ \ \ /\ / /\ \/ / / _` || |
| |_) || |   | (_) | \ V  V /  >  < | (_| || |
|_.__/ |_|    \___/   \_/\_/  /_/\_\ \__,_||_|
```

The version and one tagline line print under it. Final art is a design item in S2, held to those limits.

### 6.3 Short command name

Every line the CLI prints names `browxai`, never a full path, `node dist/cli.js` or `npx -y browxai`, when `command.onPath` is true. When it is false the text uses the runtime launcher's short name if linked, else `npx -y browxai`, and the doctor raises `command.not-on-path`. Written client entries follow the same order (G4.2); GUI clients that cannot see a login shell `PATH` get the absolute path in their JSON only.

### 6.4 Locale and strings

- **Selection.** `--lang`, then the record's `language`, then `LC_ALL`, `LC_MESSAGES`, `LANG` in POSIX order. Any `es` or `es_*` value selects `es`; anything else selects `en`. The app follows the system's preferred languages unless the record sets `language`.
- **Where strings live.** CLI: `src/i18n/en.json` and `src/i18n/es.json`, flat keys (`setup.command.title`, `doctor.service.not-running.title`), named placeholders only (`{client}`), never printf with person-supplied values. The doctor generator also emits the `doctor.*` keys into the generated Swift file, so finding text cannot drift between surfaces. App chrome: `en.lproj/Localizable.strings` and `es.lproj/Localizable.strings` under `macos/launcher/`, copied by `build-app.sh`, with `CFBundleLocalizations` set to `en` and `es`. String Catalogs need an Xcode build step the app does not have.
- **Checks.** A TS test fails when the two CLI catalogs differ in keys or placeholders, or when a catalog value holds an absolute path, `~/`, `.app/Contents`, `dist/`, a `BROWX_` name, an em dash, or a phrase `check-copy-rules.mjs` refuses. The Swift self-check does the same for the two `.strings` files.
- **`es` coverage plan.** From the slice that adds them, these exist in both languages: the CLI wizard, the menu, doctor findings and summary lines, the `runtime install` and `init` step lines, the first-run error texts of S15, the app wizard, the popover's first-run state, the Health pane. CLI `--help` text and the RFC 0023 panes stay English until S16 routes them through the catalog. At run time a missing `es` value falls back to `en` and is logged under `--verbose` only. Neutral Spanish, no regional variants. A native speaker reviews each `es` string before release.

---

## 7. Empty-state and first-run copy rules

| #   | Rule                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Before `completedOnce`, a step-mapped finding is never shown as an error. The status icon is neutral, the headline is "Finish setting up Browxai", and every row says "Not set up yet" with one action (G3.1, G3.8).             |
| E2  | An empty list is "none yet" plus one action: "No apps added yet. Add one to let agents use it." Never a file name (G3.9).                                                                                                        |
| E3  | Second person, solo user. "You", never "the operator", "an admin", "a person", "your organization" (G3.4, G3.7).                                                                                                                 |
| E4  | No internal paths, environment names, socket names, errno, `launchctl` or log lines in default text. They go under Details or `--verbose`.                                                                                       |
| E5  | One next step per message, as a button or a short-form command.                                                                                                                                                                  |
| E6  | After `completedOnce`, a missing piece is a finding with its code shown small, so search and support work.                                                                                                                       |
| E7  | Connecting before setup: `bridge`, `tools` and `call` with the app installed and the service not answering say "Browxai isn't running yet. Open Browxai to finish setting it up." The errno stays for `--verbose` (G3.3, G3.10). |
| E8  | Tool results that depend on setup are app-aware: "Turn on desktop apps in Browxai, Capabilities." under the app, the environment route for npm installs (G3.5).                                                                  |
| E9  | Approvals before the daemon ever connected: "Approvals: ready when Browxai starts" (G3.2). Client cards before any entry: "Not added yet" in a neutral color (G3.6).                                                             |
| E10 | The repository's copy rules apply to both locales: no em dashes, no contrast closers, no banned words. A copy change updates every locale in the same commit.                                                                    |

---

## 8. Operator channel and permission prompts

- **The channel starts at launch** as today. Only its first-run display changes (E9).
- **No surprise prompts.** Neither wizard triggers a macOS privacy prompt before the row that explains it is on screen. On a fresh install the app no longer asks for both permissions when the helper starts; the request comes from the Desktop permissions row, one kind at a time.
- **Approvals during setup.** An approval request from an already-connected client shows at once, above the wizard. The wizard never queues or hides it, and never opens itself while a prompt is on screen. Before `consent` is recorded, the prompt carries one extra line: "Browxai asks you before an agent does this. You can change what it asks about in Approvals."
- **Touch ID.** The consent step says when it is asked: turning on capabilities that let an agent approve its own actions, and answers marked as needing it. `owner-auth.unavailable` covers a Mac with no login password.
- **The CLI path** does not turn on `operator-channel`. Confirmation hooks keep their current route for npm installs, and the consent step says so in one line.

---

## 9. The command on `PATH`

The app's "Command line tool" step and the CLI's step run one decision rule, a pure function in TS (`src/setup/command-link.ts`, `decideCommandLink`) and in Swift (`status-command-link-model.swift`), held together by `test/fixtures/command-link/cases.json`.

**Inputs.** The `PATH` entries in order, each with: absolute or not; exists; is a directory; whether the entry or any ancestor is a symlink, and the resolved directory; owner (`user`, `root`, `other`); mode; writable by the user; inside the app bundle, a temp directory (`/tmp`, `/private/tmp`, `/var/folders`) or the workspace; is a Homebrew prefix `bin`. Per entry, what `browxai` is there: `none`, `link` (resolved target, whether it exists, and its kind), or `file`. Target kinds: `this` (same real path as this install); `browxai`, a recognised browxai install (a `Contents/Resources/bin/browxai` inside a bundle with id `com.kalebtec.browxai`, the RFC 0015 runtime launcher, the npm package's bin, or a dangling link whose path has one of those shapes); `foreign`. Plus whether the cask manages the link.

**Eligible directory.** Absolute; exists; resolves to a directory with no ancestor writable by a user other than this one or root; owned by the user or root; not group- or world-writable; writable by the user without escalation; not in the bundle, a temp directory or the workspace.

**Rule.**

1. Walk `PATH` from the start to the first entry that holds a `browxai`.
   - `this`: result `alreadyLinked`.
   - `browxai` in an eligible entry: result `replace`, which needs a confirm naming the old install in words. After a replace the text adds `hash -r` for shells that cached the old one.
   - `browxai` in an entry that is not eligible, any `foreign` link, or any `file`: result `shadowed`. Nothing is written anywhere, since a link later on `PATH` would never run. The doctor raises `command.shadowed`.
2. If no entry holds one and the cask manages the link, result `caskManaged`.
3. Otherwise pick an eligible directory: first a user-owned directory under home (`~/.local/bin`, `~/bin`) in `PATH` order, then any other eligible directory in `PATH` order, Homebrew prefix directories last. Result `link(dir)`.
4. None eligible: result `noSafeDirectory`, with the fallback of `~/.local/bin` (created 0755) and the one `export` line to paste.

**Write.** Open the chosen directory with `O_DIRECTORY | O_NOFOLLOW`, re-check owner and mode on the descriptor, then `symlinkat` a new link (on `EEXIST` the rule runs again) or, for `replace`, create a link at a temporary name and `renameat` it over the old one. Never `sudo`, never a regular file copy, never a write to a `foreign` entry. The link is recorded in `command-link.json` beside the setup record, so uninstall and `runtime uninstall` remove only links browxai made that still point at it.

**S12/S13 implementation notes.**

- **Cask old-link replacement order.** Step 1 runs before `caskManaged`, so a Homebrew cask link pointing at a removed older `Browxai.app` path triggers `replace` (matching L6). S12 should word the confirm sheet as "replace the old link".
- **Swift vs. TypeScript writer.** The Swift app writer (`macos/launcher/status-command-link-io.swift`) performs `fstatat`, `readlinkat`, `symlinkat`, `renameat`, and `unlinkat` directly on the opened directory descriptor, derives its link target from the verified signed `Browxai.app` under `/Applications` or `~/Applications`, and writes `command-link.json` via the W1-W4 safe writer (surfacing record-write failures and re-adopting verified existing links). Because Node does not expose `symlinkat` or `renameat`, the TypeScript writer (`src/setup/command-link-write.ts`) uses a full-chain `lstat` walk, `open(O_DIRECTORY | O_NOFOLLOW)`, and a post-write descriptor check; recording `command-link.json` on the TypeScript side remains a small follow-up.

**Test cases**, each a golden row:

| #   | Setup                                                                          | Expected                  |
| --- | ------------------------------------------------------------------------------ | ------------------------- |
| L1  | `~/.local/bin` on `PATH`, eligible, empty                                      | `link(~/.local/bin)`      |
| L2  | `/opt/homebrew/bin` first and eligible, `~/.local/bin` later and eligible      | `link(~/.local/bin)`      |
| L3  | Only `/opt/homebrew/bin` eligible                                              | `link(/opt/homebrew/bin)` |
| L4  | `/opt/homebrew/bin/browxai` links to this app's wrapper                        | `alreadyLinked`           |
| L5  | No `browxai` on `PATH`, the cask manages the link                              | `caskManaged`             |
| L6  | First `browxai` links to an older Browxai.app path that no longer exists       | `replace`                 |
| L7  | First `browxai` is the RFC 0015 runtime launcher                               | `replace`                 |
| L8  | First `browxai` is a regular file (a person's own script)                      | `shadowed`                |
| L9  | First `browxai` links to `/usr/local/lib/other-tool/bin/x`                     | `shadowed`                |
| L10 | Candidate directory is world-writable (`0777`)                                 | not eligible              |
| L11 | Candidate directory is group-writable (`0775`)                                 | not eligible              |
| L12 | `~/bin` is a symlink to `/tmp/x`                                               | not eligible              |
| L13 | `~/bin` is a symlink to `~/tools/bin`, user-owned, `0755`                      | eligible (resolved)       |
| L14 | `PATH` holds `.` and an empty entry                                            | both skipped              |
| L15 | Directory owned by another user                                                | not eligible              |
| L16 | `/usr/local/bin` owned by root, not writable by the user                       | not eligible              |
| L17 | No eligible directory                                                          | `noSafeDirectory`         |
| L18 | A recognised `browxai` in a root-owned, non-writable directory first on `PATH` | `shadowed`                |
| L19 | `PATH` entry inside the workspace                                              | not eligible              |
| L20 | `~/.local/bin` eligible, an ancestor of it writable by another user            | not eligible              |

The app reads `PATH` from the person's login shell (`$SHELL -l -c 'printf %s "$PATH"'` with a 3-second limit and no interactive flags), since a GUI app's own `PATH` is launchd's. If that fails it uses the launchd `PATH` and says the result applies to new terminals.

---

## 10. Security considerations

- **stdout is the MCP wire.** The menu guard of section 4.1 is the only gate between a banner and a corrupted client session; its truth table is a test.
- **The `PATH` link** is a new write into a directory other programs trust. Section 9's rule never writes into a directory another user can change, never follows a symlink into one, never replaces a file browxai did not install, re-checks on the descriptor, and never escalates. A threat-model row records it (S5).
- **The setup record** is a same-user input, like RFC 0020's settings file. It holds no posture: a forged `consent` or `completedOnce` changes what the wizard shows, never a capability, an approval or a gate. Capability changes keep the RFC 0020 and RFC 0023 gates, including owner authentication. No daemon code and no tool reads or writes the record.
- **Detection never decides posture.** Personal or server picks the defaults shown to the person.
- **`doctor --fix`** maps codes to a closed set of actions in code. The registry holds action ids and display text, no command strings that run. Client entry rewrites confirm first and use the existing safe writer.
- **Copy report and Health** never show tokens, paths, origins or app names. Token findings report presence and mode only.
- **Catalogs** are data: named placeholders, no format strings from person input, and the catalog lint keeps paths and variable names out of default text.
- **Installers.** The CLI runs `brew` only after an explicit yes and never pipes a download to a shell. The Linux and server installer of section 15 (Q1, decided 2026-12-06) is the one pipe-to-shell path, and it is for people. `browxai setup` saves the script to a private file and runs that file after an explicit yes. Agents and CI never run it. Section 15.2 lists its security requirements and section 15.4 its threat-model rows.
- **First-run softening cannot hide a real failure.** Findings with no step, and every finding after `completedOnce`, render at their real severity.

---

## 11. Overlap with other RFCs

| Other work                          | How this RFC relates                                                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Start registers the agent           | In progress on `fix/app-start-registers-agent`. The Background service step and the `service.*` fixes call it.                                  |
| RFC 0020 settings file and gates    | The consent step writes capabilities only through them.                                                                                         |
| RFC 0023 S2 registry                | The findings registry copies its generator pattern; no shared file. A registry entry with no default must name a step or finding (section 2.5). |
| RFC 0023 S4 gate                    | The desktop apps switch in the consent step uses it.                                                                                            |
| RFC 0023 S5, S6, S7, S11, S12 panes | Health fix buttons and S15's app-aware hints point at them; each lands after its target pane.                                                   |
| RFC 0023 section 5.1 sidebar        | Health goes second.                                                                                                                             |
| RFC 0023 S15 docs                   | Separate. This RFC's S18 adds only first-run rows.                                                                                              |
| RFC 0022 S3 Overview hint           | Same header area as the first-run line. The first-run line goes first, the update line below it.                                                |
| RFC 0022 S10 app updates guide      | S17 writes the download section once and the updates guide links it.                                                                            |
| RFC 0015 runtime link               | S5 replaces the `~/.local/bin`-only link with section 9's rule and makes linking the default.                                                   |
| `AGENTS.md` forbidden commands      | The pipe-to-shell rule stays as written and binds agents. S19 adds one line beside it saying the installer is for people (section 15.3).        |
| Release workflow (`RELEASING.md`)   | S19 publishes the script, the Linux artifacts, their `.sha256` files and a provenance attestation as release assets.                            |

---

## 12. Test plan

- **Pure TS models (CI).** `decideCommandLink` over the section 9 goldens. The menu guard truth table. Locale resolution order. `findingsFrom(facts)` over the fact goldens. The wizard state machine: Back keeps drafts, Leave saves the position, resume opens at the first undone step, steps that do not apply drop out of the count, a fact turning true marks a skipped step done. The setup record: merge per field by `at`, unknown field ignored, an older `defaultsVersion` treated as missing, legacy flag migration, reader and writer refusing a symlink or a file not owned by the user, mode 0600.
- **Registry and catalog parity (CI).** The generated Swift findings file matches a fresh generation. Every finding has `en` and `es` text with the same placeholders and passes the catalog lint. Every finding's `step` names a real step. Every RFC 0023 registry entry with no default names a step or finding.
- **Output goldens (CI).** `test/fixtures/cli-output/` holds the `plain` and `json` renderings of `setup --yes` on fixture facts, and of `doctor` for a fresh, a half set up and a broken machine, in `en` and `es`. The `tty` renderer is checked at a fixed width with `FORCE_COLOR`, and with `NO_COLOR`.
- **Fitness tests (CI).** No `src/` module outside `src/setup/` names `setup-record.json` or `command-link.json`. The no-argument server path writes nothing to stdout before the MCP handshake when stdout is a pipe.
- **Swift self-check.** The same goldens for the link rule and `findingsFrom`, the record merge, the app wizard model (steps, navigation, titles from state), the first-run popover mapping, Health rows, and the `.strings` lint.
- **Manual, clean macOS account.** New entries in `docs/ai-context/testing/macos-manual-checks.md`:
  1. Fresh user account, no Homebrew, no Node. Download the zip and open the app from Downloads: `install.app-not-in-applications` shows with Move to Applications.
  2. Launch from Applications: the wizard opens, the status icon is neutral, the popover says "Finish setting up Browxai".
  3. Start on the service step registers and runs the agent; a Login Items approval, when asked, turns the row green on return.
  4. Back from Connect to Background service and forward again keeps the selected client.
  5. Finish later, quit, relaunch: no wizard, and the "Finish setup" row resumes at the right step.
  6. Consent with desktop apps off: no permission prompt ever appears.
  7. Turn desktop apps on: one prompt at a time, each naming the helper. Deny Accessibility, use Open Settings, grant; the row turns green.
  8. Command line tool step, then a new Terminal window: `browxai --version` and `browxai doctor` run in that window.
  9. Connect Claude Desktop and restart it; a tool call works through the bridge.
  10. Trigger an approval while the wizard is open: the prompt shows above it.
  11. Set the system language to Spanish: the wizard, popover and Health read in Spanish, and `LANG=es_ES.UTF-8 browxai doctor` prints Spanish.
  12. Stop the agent by hand after setup: Health shows `service.not-running` with Start, and the doctor prints the same code.
  13. Run `browxai setup` in Terminal after the app wizard finished: every step shows "Done in the Browxai app" or "Done".
  14. Put a regular file named `browxai` in a directory first on `PATH`: the step reports it is shadowed and writes nothing.
- **Manual, clean Linux VM** (no desktop, SSH only; tracked in `docs/ai-context/testing/linux-first-run-manual-checks.md`):
  1. Install Node 22 and the npm package; run `browxai` with no arguments over SSH: banner and menu.
  2. `echo '{}' | browxai`: no banner on stdout, and the server answers.
  3. `browxai setup`: the default answer is Server or VM, with no app offer.
  4. The command step links into `~/.local/bin` or prints the one `export` line; `browxai --version` runs in the same session.
  5. Leave at the browser step with `q`, run `browxai setup` again: it resumes at the browser step.
  6. `b` on the clients step returns to the browser step with its state.
  7. `browxai setup --yes --json`: one JSON event per line, nothing else on stdout.
  8. `NO_COLOR=1 browxai doctor` and `TERM=dumb browxai doctor`: no color, and word glyphs in the second.
  9. `LANG=es_ES.UTF-8 browxai setup`: Spanish throughout.
  10. Make the workspace read-only: `workspace.not-writable` with its fix line and no path in the default text.
- **Installer (S19).** The CI harness and the manual checklist on a clean Linux VM are in section 15.5.

---

## 13. Slices

Sizes as in the audit: S about a day, M two to four days, L one to two weeks. CI covers TS tests, the generated-file comparisons and static checks. It builds no Swift, so every Swift slice also runs the local self-check and a manual pass and says so.

**In progress on its own branch, outside this table:** the Start button registering the login agent through `SMAppService` when it is not registered, with the wizard's feedback line, on branch `fix/app-start-registers-agent` (audit G2.1, G2.2).

| Slice | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Closes                                     | Depends on                           | Size |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------ | ---- |
| S0    | Release prerequisites: a stable "latest release zip" URL and a refreshed roadmap note about the tap.                                                                                                                                                                                                                                                                                                                                                            | G1.1 (half)                                | none                                 | S    |
| S1    | Findings registry JSON with the section 5.2 table, the generator, the generated Swift file, `findingsFrom` in TS, fact goldens, parity tests. No behaviour change.                                                                                                                                                                                                                                                                                              | none yet                                   | none                                 | M    |
| S2    | CLI output layer: renderers, banner, step lines, color rules, log threshold, `--verbose`. Doctor's text moves onto it.                                                                                                                                                                                                                                                                                                                                          | G4.1 (logs), G4.9                          | none                                 | M    |
| S3    | CLI catalogs `en` and `es`, locale resolution, `--lang`, catalog lint and parity test.                                                                                                                                                                                                                                                                                                                                                                          | G4.10 (CLI part)                           | S2                                   | M    |
| S4    | No-argument menu with the two-TTY guard, `--stdio`, the truth-table test.                                                                                                                                                                                                                                                                                                                                                                                       | G4.1                                       | S2, S3                               | S    |
| S5    | `decideCommandLink` in TS with the section 9 goldens, the descriptor-checked writer, `command-link.json`, default link on `runtime install`, a threat-model row for the `PATH` write.                                                                                                                                                                                                                                                                           | G4.4, G4.5                                 | none                                 | M    |
| S6    | Short command in `init` and doctor output, internals behind `--verbose`.                                                                                                                                                                                                                                                                                                                                                                                        | G4.2, G4.3, G4.7, G4.8                     | S2, S5                               | S    |
| S7    | `browxai doctor` with codes, the pre-setup lead line, `--fix`, `findings` in `--json`.                                                                                                                                                                                                                                                                                                                                                                          | PS6 (CLI)                                  | S1, S3, S6                           | M    |
| S8    | Shared setup record: schema, TS reader and writer with the safe-writer rules, merge and conflict rules, legacy flag rules, workspace refusal for the Linux and Windows directories, the fitness test.                                                                                                                                                                                                                                                           | PS7                                        | none                                 | M    |
| S9    | `browxai setup`: steps, Back, Leave, resume, `--yes`, `--json`, personal or server detection, app offer and handoff, record writes.                                                                                                                                                                                                                                                                                                                             | G1.3, G2.10                                | S4, S5, S6, S7, S8                   | L    |
| S10   | App first-run state model: neutral icon, "Finish setting up", approvals and client card wording, Details disclosure, the record reader and legacy migration in Swift.                                                                                                                                                                                                                                                                                           | G2.8, G3.1, G3.2, G3.6, G3.8               | the in-progress Start branch, S1, S8 | M    |
| S11   | App wizard model: the section 3 steps, navigation, drafts, titles from state, record writes; `findingsFrom` and the record merge in Swift against the shared goldens.                                                                                                                                                                                                                                                                                           | G2.5, G2.6, G2.7, PS5                      | S10, RFC 0023 S4                     | L    |
| S12   | App wizard views, helper `requestPermissions` with `kind`, the relaunch hint, "Show an example" (rendered with the `"Example"` badge completely separate from `status-prompt-coordinator` and `status-prompt-alert`, which answer live requests by request id), and the consent settings writer comparing on-disk bytes against the exact `expectedBeforeBytes` returned by S11's gate result before writing `proposedAfterBytes`.                              | G2.3, G2.4, G2.9                           | S11                                  | M    |
| S13   | App "Command line tool": `decideCommandLink` in Swift against the S5 goldens, the login-shell `PATH`, the writer, snippets with the short name.                                                                                                                                                                                                                                                                                                                 | G1.4, G4.6                                 | S5, S11                              | M    |
| S14   | Health pane, Overview line, Copy report, sidebar order change.                                                                                                                                                                                                                                                                                                                                                                                                  | PS6 (app)                                  | S1, S10                              | M    |
| S15   | Error text pass with finding codes: bridge timeout, desktop permission tool error, app-aware capability hint, socket-less `tools` and `call`, approval wording, desktop apps empty state, the dead macOS 12 hint. Each app-aware hint lands after its RFC 0023 pane.                                                                                                                                                                                            | G3.3, G3.4, G3.5, G3.7, G3.9, G3.10, G3.11 | S1, S10                              | M    |
| S16   | App localization: `.lproj` `en` and `es`, `build-app.sh` copies them, `CFBundleLocalizations`, remaining wizard step chrome copy (step headings, descriptions, footer labels, permission row labels, optional badges, and resume banners, complementing the Example sheet and wizard confirmation/error/refusal/result lines localized in S12), popover first-run state, and Health strings. RFC 0023 pane strings route through it from then on.               | G4.10 (app part)                           | S12, S14                             | L    |
| S17   | Docs and site: download section, the step 1 split on README, site hero and getting-started, site `es` for those two pages with a `locales` entry in the site config. The RFC 0022 S10 guide links the download section.                                                                                                                                                                                                                                         | G1.1 (half), G1.2                          | S0                                   | M    |
| S18   | Docs and checks: threat-model rows for the setup record and `doctor --fix`, CHANGELOG, the section 12 manual checklists for macOS and Linux.                                                                                                                                                                                                                                                                                                                    | all                                        | S1 to S17                            | S    |
| S19   | Linux and server installer (section 15, Q1 decided 2026-12-06): `install.sh` meeting the 15.2 requirements, published with the Linux artifacts, their `.sha256` files and a provenance attestation, `--dry-run`, `en` and `es` strings, `shellcheck` and a stub-`curl` harness in CI, the four 15.4 threat-model rows in `docs/threat-model.md`, one line in `AGENTS.md`, the install docs with the download, inspect, run path, and the 15.5 manual checklist. | G4.11                                      | S0, S2, S3, S5, S8, S17              | L    |

Order: S0, S1, S2, S5 and S8 can start at once. S17 goes early for the other first-use break. S10 follows the in-progress branch once it merges. S16 comes last among the app slices, once its strings have settled. S19 starts once S2, S3, S5 and S8 have landed. S0 gives it the stable release URL and S17 the pages that document it. S18's checklists cover S1 to S17, and S19 carries its own.

---

## 14. Open questions, defaults taken, owner decisions

| #   | Question                                                          | Default taken or decision                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | A one-line `curl` installer for servers?                          | Decided 2026-12-06, overruling the default (no installer): yes, for Linux and servers. Those users have no app and no cask and need Node 22 before the npm route works. The owner accepted a one-line path on the condition that the section 15.2 requirements hold: pinned HTTPS origin, SHA-256 and provenance checks, no `sudo`, an inspect-first path. A Mac keeps the app and the cask. Section 15, slice S19. Agents and CI never run it. |
| Q2  | A PWA wizard?                                                     | No, for the reasons in section 1, until a use case exists.                                                                                                                                                                                                                                                                                                                                                                                      |
| Q3  | Are desktop permissions required for everyone?                    | Confirmed 2026-12-06: no. Accessibility and Screen Recording are required in the wizard only when `native-desktop` is in the effective set.                                                                                                                                                                                                                                                                                                     |
| Q4  | Where the shared record lives                                     | The section 2.4 paths, outside every workspace, beside the app's other files on macOS.                                                                                                                                                                                                                                                                                                                                                          |
| Q5  | A prompt library for the CLI wizard?                              | None. `node:readline` with the S2 renderer; no new runtime dependency.                                                                                                                                                                                                                                                                                                                                                                          |
| Q6  | May the CLI wizard run `brew install --cask`?                     | Yes, after an explicit yes and only when `brew` is on `PATH`; otherwise it opens the download page.                                                                                                                                                                                                                                                                                                                                             |
| Q7  | Spanish variant                                                   | Neutral `es`; every `es_*` locale maps to it.                                                                                                                                                                                                                                                                                                                                                                                                   |
| Q8  | Scope of `doctor --fix`                                           | Local, reversible actions on browxai's own state and confirmed client entry writes. Anything in System Settings opens the pane. No `sudo`.                                                                                                                                                                                                                                                                                                      |
| Q9  | Finding code format                                               | `area.condition`, kebab case, never renamed, retired codes kept with their replacement.                                                                                                                                                                                                                                                                                                                                                         |
| Q10 | Homebrew `bin` as a link target                                   | Last among eligible directories, and skipped when the cask manages the link.                                                                                                                                                                                                                                                                                                                                                                    |
| Q11 | Reopen the app wizard after "Finish later"?                       | No automatic reopen. The popover row and the Overview line stay until setup completes. A quit or crash mid-wizard without "Finish later" reopens it at the next launch.                                                                                                                                                                                                                                                                         |
| Q12 | Setup funnel telemetry                                            | None. browxai sends nothing about setup.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Q13 | Health pane position                                              | Second in the sidebar, after Overview.                                                                                                                                                                                                                                                                                                                                                                                                          |
| Q14 | Site `es` scope                                                   | Getting-started and the hero only. Other pages stay English.                                                                                                                                                                                                                                                                                                                                                                                    |
| Q15 | Force server mode under a pseudo-terminal                         | `browxai --stdio`. Entries written by setup do not need it.                                                                                                                                                                                                                                                                                                                                                                                     |
| Q16 | Ask personal or server on Linux and Windows, where no app exists? | Yes. The answer still sets defaults (headless, which steps show). No app offer.                                                                                                                                                                                                                                                                                                                                                                 |
| Q17 | Same-field conflict in the record from both surfaces              | Newest `at` wins. Facts beat every stored field.                                                                                                                                                                                                                                                                                                                                                                                                |
| Q18 | Does the consent step widen capabilities on the CLI path?         | No. The CLI shows the default set and how to widen; widening stays in the environment and `config.json`.                                                                                                                                                                                                                                                                                                                                        |

---

## 15. Amendment, 2026-12-06: the Linux and server installer

The owner overruled the Q1 default on 2026-12-06 and decided to add a one-line installer for Linux and servers. A person on Linux or a server has no app and no cask, and needs Node 22 before the npm route works. This section specifies the installer. Slice S19 builds it.

### 15.1 What it is

A POSIX `sh` script the person runs in their own terminal. It downloads one release artifact for the machine, verifies it, installs it under the home directory, links the short command and names the next command (`browxai setup`, once S9 ships, else `browxai doctor`).

- **Scope.** Linux on x64 and arm64. A Mac keeps the app and the Homebrew cask as its primary path, and step 1 of section 1 still sends a person on a personal Mac to the app. There is no Windows installer. The script refuses on any other system (requirement 7).
- **Not a second runtime.** It installs the same release the npm package ships, so RFC 0015's update path and `doctor` see one install kind. How the artifact carries Node (bundled, or Node 22 required and checked) is a S19 design item, listed under Unverified.
- **Not a posture change.** The installer touches no capability, no setting and no setup record. A re-run or an uninstall leaves the record directory (section 2.4) as it found it.

### 15.2 Security requirements

The script and its release must meet every item. S19 turns each into a test where a test can check it (15.5).

1. **HTTPS only.** Every download uses `https:` with certificate verification on and no downgrade: `curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail`, or `wget --https-only`. No `-k`, no `--insecure`, no retry over `http:`, and no environment variable that overrides the origin or the URL. After each download the script checks the final address and discards the file when the host is not on a fixed list: the project's own site and the GitHub release hosts.
2. **A pinned, stable origin.** The script is a release asset or lives on the project's own site, at one URL that does not change between releases. S0 provides the stable address for release assets. The docs print that address and no other. By default the script installs the release it was published with, and `--version X.Y.Z` picks another.
3. **Verify before use.** The script downloads the release artifact for this OS and architecture and the `.sha256` file published with the release, and compares the SHA-256 with `sha256sum` or `shasum -a 256`. It refuses and deletes the download on any mismatch, and refuses when neither tool exists. When `gh` (or another attestation verifier) is available it also checks the release provenance attestation, pinned to this repository, the `release.yml` workflow and the release tag, as RELEASING.md pins it for the npm runtime. A failed attestation stops the install. When no verifier is available the script says in plain words that it did not check provenance and that only the SHA-256 matched. It never skips the check silently. The SHA-256 comes from the same release as the artifact, so it catches corruption and a partial download. The attestation is what covers a tampered release.
4. **No `sudo`, no system directories.** The script never calls `sudo` or `su`, and writes nothing outside the home directory and its own temporary directory. It installs under `${XDG_DATA_HOME:-$HOME/.local/share}/browxai`.
5. **The short command, through the S5 rule.** The script does not reimplement section 9. After the artifact is verified and unpacked it runs the installed copy's link step, the same code `runtime install` uses, so one rule and one golden file cover both. It links `browxai` only into an existing directory on `PATH` that the rule judges safe and writable. Unlike section 9 rule 4, it creates no directory on `PATH`. When none is eligible it installs anyway, prints the exact line to add (`export PATH="<install bin>:$PATH"`, with the real directory shown as `~/...`) and, only in a terminal and only after an explicit yes that shows the file and the line, offers to append it to the shell profile. It never edits a profile silently. With no terminal it prints the line and stops there.
6. **Idempotent and safe to re-run.** A re-run upgrades in place: it unpacks the new version beside the old one, switches the active link with an atomic rename, and removes the old version only after the switch worked. The same version again reports "already installed" and changes nothing. A path it would write that exists and was not made by browxai (a regular file named `browxai`, a directory it did not create) stops the script with a sentence naming the situation. It never overwrites such a file.
7. **Refuses what it does not support.** An unsupported OS or architecture ends with one plain sentence and exit 1, for example "Browxai installs on Linux for x64 and arm64. This machine is something else." On macOS the sentence points to the app and `brew install --cask kalebteccom/tap/browxai`. When `CI` is set it refuses with "This installer is for people at a terminal. In CI, install the npm package." (section 15.3).
8. **Shell hygiene.** `set -eu` on the first line after the shebang, every expansion quoted, `umask 077`, a private directory from `mktemp -d` removed by a `trap` on exit, `main` called on the last line of the file so a truncated download runs nothing, and no `eval` or `sh -c` of anything downloaded. The only downloaded content that runs is the script itself, and the artifact is data until it is verified. Unpacking rejects absolute paths and `..` entries. `shellcheck` runs in CI.
9. **Inspect first, and a dry run.** The docs list the download-then-inspect-then-run path first and the one-liner second:

   ```text
   curl --proto '=https' --tlsv1.2 -fsSLo install.sh <pinned address>
   less install.sh
   sha256sum install.sh        # compare with the value on the release page
   sh install.sh --dry-run
   sh install.sh
   ```

   `--dry-run` prints each step it would take (the version, the install directory, the link directory, anything it would replace) with no download of the artifact and no write, and exits 0. The script's own SHA-256 is published with the release for the comparison.

10. **Output in the S2 voice.** Each step prints as an S2 step line, with the `ok`, `warn` and `fail` wording and glyph fallback, honouring `NO_COLOR` and `TERM=dumb`. `curl` and `tar` output stays hidden unless `--verbose`. The text names `browxai`, never an absolute path, and shows the home directory as `~`. The script has no dependency on Node to print.
11. **Locale.** The script carries `en` and `es` strings and selects the language in the section 6.4 order (`--lang`, `LC_ALL`, `LC_MESSAGES`, `LANG`, any `es` or `es_*` value selects `es`). A TS test compares the script's string keys with the S3 catalog so the two cannot drift.
12. **One script, two entry points.** `browxai setup` for Server or VM offers this same script and no second implementation. It downloads the script to a private file, shows its address, offers `--dry-run`, and runs `sh <file>` after an explicit yes. It never pipes, and `--yes` and `CI` never run it.

### 15.3 Agents and CI

`AGENTS.md` forbids agents from running `curl <url> | bash`, because unverified pipe-to-shell is the Codecov-2021 class of supply-chain failure. That rule stays as written. It binds agents. The installer is for a person at a terminal who chose to run it, and it adds the verification the rule asks for (SHA-256 and provenance, 15.2 requirement 3).

- Agents and CI never run the installer. The block hook and the Codex rule keep refusing a pipe-to-shell command, this one included.
- The script refuses when `CI` is set (requirement 7). An agent that sets nothing is still bound by `AGENTS.md`.
- The install docs say so in one line next to the command, and S19 adds one line to `AGENTS.md` beside the rule: the installer exists for people and the rule is unchanged. Agents and CI install through the npm package and its lockfile, or through the download-and-verify route the rule already names.

### 15.4 Threat-model rows

S19 adds these to `docs/threat-model.md`.

| #   | Threat                                                                                                | Control                                                                                                                                                                                                                                         | Residual                                                                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | Supply chain: a tampered artifact or script reaches a release (a stolen token, a bad workflow change) | The release workflow builds and attests the script and the artifacts. The installer checks the attestation against the repository, workflow and tag when a verifier exists. Changes to the script go through the same protected review as code. | With no verifier installed only the SHA-256 protects, and it comes from the same release. The script says so.                                                 |
| I2  | Mirror or CDN compromise: the host serves an altered script or artifact                               | One pinned origin, no override variable, a final-host check on every download, the artifact checked against the SHA-256 and the attestation, the script's own SHA-256 published for the inspect path.                                           | A compromised host can serve an altered script to the one-liner before any check runs. The inspect path and the hash comparison cover a person who uses them. |
| I3  | Partial download: a connection that drops mid-script runs half a script                               | `main` is called on the last line, so a truncated script runs nothing. The artifact goes to a temporary file with `--fail` and is verified whole before it is unpacked. The temporary directory is removed on exit.                             | None beyond a failed install the person retries.                                                                                                              |
| I4  | A script or artifact served over a redirect, including a downgrade to `http:`                         | `--proto '=https' --proto-redir '=https'` on every call, the final address checked against the fixed host list, the file discarded on a miss. The docs one-liner uses the same flags.                                                           | The docs one-liner cannot check the host of its own redirect. `-w '%{url_effective}'` in the inspect path shows it.                                           |

### 15.5 Tests and the manual checklist

**CI (S19).** `shellcheck` on the script. A harness that runs it against a stub `curl` and a fixture release: checksum mismatch, truncated artifact, a redirect to `http:`, a redirect to an unlisted host, an unsupported architecture, `CI` set, an existing regular file at the link path, a re-run of the same version, an upgrade from the previous version, `--dry-run` writing nothing, no profile file touched, and the `es` run. A test that the script's string keys match the S3 catalog.

**Manual, clean Linux VM** (a new `docs/ai-context/testing/` entry, not the section 12 checklist), a default non-root user, `curl` present, no Node, no browxai:

1. Download the script, compare its SHA-256 with the release page, run `sh install.sh --dry-run`: every step prints, and nothing under `~` changed.
2. Run `sh install.sh`: the steps print in the S2 voice with no raw `curl` output and no absolute path, the install lands under `~/.local/share/browxai`, and nothing outside the home and temporary directories changed.
3. With `gh` absent: the output says provenance was not checked and only the SHA-256 matched. With `gh` installed and signed in: the output reports the attestation verified.
4. With a safe directory on `PATH` (for example `~/.local/bin`): `browxai --version` runs in the same terminal. Without one: the exact `export` line prints, no shell profile changed (compare `~/.profile`, `~/.bashrc` and `~/.zshrc` times), and the line works once pasted.
5. Run it again: "already installed", no change. Install the previous release, then run the new script: it upgrades in place and `browxai --version` shows the new version.
6. Put a regular file named `browxai` at the link path and run it: it stops with a sentence, and the file is untouched.
7. Run with `CI=1`: the one-sentence refusal and exit 1.
8. Run with `LANG=es_ES.UTF-8`: Spanish throughout. Run with `NO_COLOR=1` and `TERM=dumb`: no color, and word glyphs in the second.
9. Run `npx -y browxai setup` over SSH and answer Server or VM: it offers the installer, a no continues the wizard, and `--yes` never runs it.
10. On a Mac, run the script: the one-sentence refusal that names the app and the cask.

---

## Unverified

- That the Start button change on the in-progress branch works on a clean user account (audit G2.1 was itself unverified).
- That a login shell `PATH` read from the app with a 3-second limit works for zsh and bash with typical profile files.
- That `launchctl managername` reports Aqua for a local GUI session and something else over SSH on current macOS.
- That macOS shows the Accessibility prompt when the helper asks for that kind alone.
- That a Spanish system language selects the `es.lproj` strings in an app built with `swiftc` and no Xcode project, given `CFBundleLocalizations`.
- Whether the Linux release artifact bundles Node or needs Node 22 on the machine. If it needs Node, the installer checks for it and refuses with one sentence when it is missing.
- That `release.yml` can publish an attestation for the script and the Linux artifacts that `gh attestation verify` accepts with the repository, workflow and tag pin of 15.2. RELEASING.md describes the pin for the npm runtime only.
- That the oldest `curl` and `wget` on supported Linux distributions accept the flags in 15.2 requirement 1.

## Non-goals

- A one-line installer for macOS or Windows. The section 15 installer serves Linux and servers only (Q1).
- A PWA or any local web server for setup.
- A Windows or Linux desktop app.
- Translating the whole CLI help, the docs site or the RFC 0023 panes in this RFC.
- Any change to capability defaults, ceilings or gates.

## References

- [Onboarding and CLI first-run UX audit](../ai-context/investigations/2026-12-06-onboarding-ux-audit.md)
- `src/cli.ts`, `src/cli/register-commands.ts`, `src/cli/doctor.ts`, `src/cli/doctor-summary.ts`, `src/cli/doctor-macos-app.ts`, `src/cli/init.ts`, `src/cli/init-clients.ts`, `src/cli/init-smoke.ts`, `src/cli/runtime-link.ts`, `src/cli/runtime-layout.ts`, `src/cli/bridge.ts`, `src/cli/shell-connect.ts`, `src/util/logging.ts`, `src/util/workspace.ts`
- `macos/launcher/status-onboarding-model.swift`, `status-onboarding.swift`, `status-popover-model.swift`, `status-companion-model.swift`, `status-model.swift`, `status-operator-host-model.swift`, `status-prompt-model.swift`, `status-mcp-json-io.swift`, `macos/desktop-helper/main.swift`, `macos/desktop-helper/peer-auth.swift`, `scripts/macos/build-app.sh`
- `AGENTS.md` (forbidden commands), `RELEASING.md` (release assets, provenance pin)
- `scripts/check-copy-rules.mjs`, `docs/ui-rules.md`, `docs/threat-model.md`, `docs/ai-context/testing/macos-manual-checks.md`
