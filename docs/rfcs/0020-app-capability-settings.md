# RFC 0020: Capability and desktop app settings in the Browxai.app companion window

**Date:** 2026-12-04
**Status:** Accepted. Owner decisions in section 9 are settled and the slices S1 to S4 and the Q2 owner authentication are written, not yet run on a Mac. Section 10 (2026-12-06) amends it with a per-app web accessibility tree switch, slices S6 to S10. S6 shipped as RFC 0023 S1 (the `axTreeApps` settings key and handoff, 0.29.0). The pane switch (S7 to S10) has no model or view; only the confirmation sheet strings (`settings.axTree.sheet.*`, en and es) exist.
**Amended by:** [RFC 0025](0025-desktop-app-permissions.md) (2026-12-07, slices P1 to P8 shipped in 0.29.0): `desktopApps` becomes the Permanent Allow list with a Permaban list and a seal, T4's self refusal becomes a built-in ban family, and the Q3 replace rule becomes a union for the two desktop lists.
**Extends:** [RFC 0012](0012-signed-macos-app.md) (the app and its login agent), [RFC 0013](0013-stdio-socket-bridge.md) (the bridge and the shared daemon), [RFC 0016](0016-native-desktop-engines.md) (`native-desktop` and `BROWX_DESKTOP_APPS`).

---

## Problem statement

The owner asked for a pane in the Browxai.app companion window that turns capabilities on and off (`native-desktop`, `byob-attach`, `eval`, `file-io`, `diagnostics` and the rest) and manages the desktop apps a `macos-app` session may reach, with safe writes, explicit confirmation and honest risk copy.

It came up after a failure. A server started with `BROWX_CAPABILITIES=read,navigation,action,human,native-desktop` and `BROWX_DESKTOP_APPS=company.thebrowser.Browser` refused a desktop session with a `native-desktop` gate refusal. `~/.browxai/config.json` held an older `user.capabilities` list without `native-desktop`. A saved list replaces the env list in the merge, and the ceiling then drops whatever the env list does not hold, so the effective set is the saved list intersected with the env list. Nothing on screen said which of the two removed `native-desktop`.

Three facts in the code shape the design more than the request does:

1. **A saved list can only narrow.** Writing `native-desktop` into `config.json` turns nothing on. The ceiling comes from the server's environment, and that is deliberate (section 1).
2. **The app's daemon gets almost no environment.** The login agent's plist sets only `PATH`, and the launcher passes on `BROWX_*` from its own environment. With nothing set, the daemon's ceiling is the four default capabilities, and no saved config can raise it.
3. **The MCP clients the companion connects do not use the daemon.** The MCP Clients pane writes an entry that runs the app's `browxai` command with no arguments, which starts a separate stdio server per client. That server's ceiling is whatever `env` the client entry carries. A daemon restart does not touch it.

So a pane that only edits `config.json` can repair the incident above and cannot turn anything on. This RFC designs a pane that can do both without giving an agent a new way to widen its own reach.

---

## Grounded codebase baseline

Line numbers are as of the commit this RFC lands on and drift with edits; the function names are the stable reference.

| Area                         | What the code does today                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Config precedence            | `src/util/config-store.ts`: `PRECEDENCE` (around line 326) applies env, `user`, `project`, session over the built-in defaults. `apply()` replaces arrays, so a saved `capabilities` list replaces the env list.                                                                                                                                                                            |
| Ceiling                      | `ConfigStore.resolve()` ends in `clampPolicy(..., this.ceiling())`. `ceiling()` and `capabilityCeiling()` (around lines 368 and 383) take the env layer, else `BUILTIN_DEFAULTS`. `src/util/config-ceiling.ts` `clampPolicy()` filters `capabilities` to the ceiling; the header comment lists the rule for every policy key.                                                              |
| Env layer                    | `envLayer()` (around line 142) maps `BROWX_CAPABILITIES`, `BROWX_CONFIRM_REQUIRED`, the origin lists, `BROWX_PLUGINS`, `BROWX_DISABLE_WEB_SECURITY`, `BROWX_CHROMIUM_SANDBOX` and a few display keys. No desktop variable appears.                                                                                                                                                         |
| File I/O of `config.json`    | `ConfigStore.load()` throws on a malformed file (the server will not start). `save()` is a plain `writeFileSync` of the in-memory object, with no temp file, no backup and no re-read. `parsePersisted()` keeps only the `user` and `project` sections, so a top-level key browxai does not know is dropped on the next save.                                                              |
| `set_config`, `reset_config` | `src/tools/config-approval-tools.ts`: `set_config` refuses a `capabilities` entry outside the live set (`capabilities-not-widenable`) and any other loosening (`policy-not-loosenable`, via `policyWidening()`). `reset_config` clears a layer. Neither needs a capability. `BROWX_CONFIG_READONLY=1` leaves all three policy tools unregistered.                                          |
| `get_config`                 | Reports the live capability set in the resolved view and a `capabilitiesPendingRestart` block when the saved list differs. `scope:"env"` returns the env layer. Nothing reports `BROWX_DESKTOP_APPS`.                                                                                                                                                                                      |
| Why-off reasons              | On the unmerged branch `fix/config-narrowing-and-chrome-status`: `capabilityOffReason()` in `src/util/capabilities.ts` and `ConfigStore.capabilitySources()` name `not-requested`, `saved-config` or `ceiling`. Not on `main` (verified by `git log origin/main..` on that branch).                                                                                                        |
| Protected workspace files    | `src/util/workspace.ts` `PROTECTED_FILES` holds `config.json`, `plugins.json` and others. A tool that writes an agent-chosen path refuses them after resolving links. It does not stop a process that writes the file directly.                                                                                                                                                            |
| Desktop allowlist            | `src/engine/adapters/desktop/desktop-config.ts`: `BROWX_DESKTOP_APPS`, `BROWX_DESKTOP_APP` and the desktop limits are read from the environment only, and the header says so on purpose. `desktop-identity.ts` `BUNDLE_ID` is `/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/`, compared without case. `desktop-app-policy.ts` holds the allow, confirm and refuse table.                             |
| High-reach list              | `desktop-high-reach.ts` `MACOS`: terminals, script editors, browsers, password managers, system settings, installers, remote access, security tools. `company.thebrowser.Browser` (Arc) is on the browser list. `com.kalebtec.browxai` is not on it.                                                                                                                                       |
| Launcher environment         | `macos/launcher/main.swift` `agentEnvironment()` (around line 250): `PATH`, a fixed pass-through list, every `BROWX_*` from the launcher's own environment, then `BROWX_SOCKET`. `runCLI()` keeps the caller's whole environment.                                                                                                                                                          |
| Login agent plist            | `macos/launchagent.plist.in`: `EnvironmentVariables` holds `PATH` only. The plist sits inside the signed bundle at `Contents/Library/LaunchAgents/`, so editing it breaks the signature.                                                                                                                                                                                                   |
| Companion MCP entries        | `status-mcp-json-model.swift` writes `mcpServers.browxai = { "command": <wrapper> }`; `status-mcp-model.swift` runs `claude mcp add ... -- <wrapper>`. `macos/wrappers/browxai` execs `browxai-launcher cli`, and `src/cli.ts` with no subcommand starts a stdio server. `browxai init` run from the app writes `bridge` entries instead (threat model, "The bridge and a shared daemon"). |
| Bridge env                   | `src/cli/bridge.ts` `ignoredSettings()`: a bridge ignores every `BROWX_*` in a client entry except `BROWX_SOCKET`.                                                                                                                                                                                                                                                                         |
| Safe JSON writer             | `macos/launcher/status-mcp-json-io.swift`: trusted directory chain, regular file owned by the user, no symlink, 8 MB cap, read through the checked descriptor, `O_EXCL`/`O_NOFOLLOW` backup at 0600, temp file in the same directory, fsync, original mode, byte-compare before `rename(2)`, prune only this app's backups beyond the newest 3.                                            |
| Daemon restart               | `status-actions.swift` `performDaemonRestart()`: `launchctl` stop, wait for stopped, start, wait for running, fixed label.                                                                                                                                                                                                                                                                 |
| Helper peer roles            | `macos/desktop-helper/peer-auth.swift`: the launcher's role (`launcherStatus`) may call `hello`, `close` and `requestPermissions` only. `apps` is not allowed for it.                                                                                                                                                                                                                      |
| Self-check                   | `macos/launcher/status-model-check.swift`: a standalone Swift program that checks the pure models and the JSON writer. Local only; CI does not build or run Swift.                                                                                                                                                                                                                         |

---

## 1. What is saved config and what is env-only

### 1.1 Saved keys

`ConfigLayer` in `config-store.ts` holds: `testAttributes`, `capabilities`, `confirmRequired`, `allowedOrigins`, `blockedOrigins`, `headless`, `actionTimeoutMs`, `disableWebSecurity`, `channel`, `defaultDevice`, `defaultViewport`, `hideOverlaySelectors`, `plugins`, `toolList`, `toolProfile`, `chromiumSandbox`, `unstable`. They live in `<workspace>/config.json` under `user` and `project`. The `project` section is a key in the same file. There is no separate project file.

The policy keys among them (`capabilities`, `confirmRequired`, both origin lists, `disableWebSecurity`, `plugins`, `chromiumSandbox`) are bounded by the env ceiling in `config-ceiling.ts`. A saved layer can tighten each and never loosen it.

### 1.2 Env-only settings

Everything the desktop engines read is env-only: `BROWX_DESKTOP_APPS`, `BROWX_DESKTOP_APP`, `BROWX_DESKTOP_QUIT_ON_CLOSE`, `BROWX_DESKTOP_HUMAN_IDLE_MS` and the `BROWX_DESKTOP_MAX_*` limits (`desktop-config.ts`, lines 1 to 12). So are the phone allowlists (`BROWX_IOS_DEVICE_*`, `BROWX_ANDROID_DEVICE_*`), `BROWX_NATIVE_SECRET_NAMES`, `BROWX_EXTENSIONS_DIR`, `BROWX_ATTACH_CDP`, `BROWX_ATTACH_CLAIM_EXISTING` and `BROWX_CONFIG_READONLY`.

**The desktop allowlist is env-only by design.** RFC 0016 section 2.2 says no desktop variable becomes a `set_config` key, following the rule RFC 0014 set for phones, and adds that a later key must be bounded by `config-ceiling.ts`. The threat model repeats it under `native-desktop`: "No config-store key ... so `set_config` and a saved layer cannot widen them." The reason is that `set_config` is an MCP tool the agent can call, and the allowlist names what the agent may act on.

### 1.3 What stops an agent from widening a saved list today

- `set_config` checks `patch.capabilities` against the live set and refuses with `capabilities-not-widenable` (`config-approval-tools.ts`, around line 196). Other policy keys go through `policyWidening()` and refuse with `policy-not-loosenable`.
- At every start `ConfigStore.resolve()` clamps the saved layers to the env ceiling, whatever the file says, and `policyAdjustments()` and `droppedCapabilities()` feed a start warning. A list written into the file by hand is clamped the same way.
- Path-taking tools refuse `config.json` as a protected file (`workspace.ts`).
- A malformed file stops the server (`ConfigStore.load()`), so corrupting it cannot drop a saved restriction.

What the agent can do: `set_config` to narrow, and `reset_config` to clear a layer. Clearing removes the operator's saved narrowing, back to the env ceiling. The threat model says this in "Only the environment holds a restriction against the agent".

---

## 2. Threat model for a settings UI

The settings UI is human-operated and writes either the same `config.json` an agent can write through `set_config`, or a file that sets the ceiling. The question is whether an agent can use the app, the file or the launcher to widen its own capabilities or its desktop allowlist.

The boundary browxai defends is the agent's tool surface. The threat model puts same-user code outside it ("Code running as your user" and "`BROWX_*` settings reaching the macOS app's daemon" rows, and RFC 0016 section 8.4). This RFC keeps that line and checks each path an agent could take.

| #   | Path                                                                                                                                                      | Covered today by                                                                                                                                                                                                                | New risk from this RFC and the mitigation                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T1  | `set_config` writes a wider `user.capabilities`                                                                                                           | `capabilities-not-widenable`; clamp at start                                                                                                                                                                                    | None. The pane cannot widen through `config.json` either.                                                                                                                                                                                                                                                                                                                                                                      |
| T2  | A path-taking tool (`dom_export`, `asset_export`, ...) overwrites `config.json` or a new settings file                                                    | `PROTECTED_FILES` for `config.json`                                                                                                                                                                                             | A ceiling file inside the workspace would need a `PROTECTED_FILES` and read-protection entry. Option B puts it outside the workspace, where no workspace-path tool resolves.                                                                                                                                                                                                                                                   |
| T3  | `reset_config` clears a narrowing the owner saved in the pane                                                                                             | Documented residual                                                                                                                                                                                                             | Unchanged. The pane says a saved narrowing is a preference the agent can clear, and points at the ceiling for a restriction that must hold.                                                                                                                                                                                                                                                                                    |
| T4  | **A `macos-app` session drives the companion window and clicks the toggles or the confirmation**                                                          | Nothing. `com.kalebtec.browxai` is not on the high-reach list. Unlisted, it goes to the person-only `native_desktop_app` hook; listed by the operator, it opens with no prompt.                                                 | **This is the key new threat.** A pane that raises the ceiling is a privilege control reachable by OS input. Mitigation: a hard refusal for the app's own bundle id and the desktop helper's bundle id in `desktop-app-policy.ts`, ahead of the allowlist and not overridable by listing it (a new `desktop-app-self` code), plus refusing an attach to the companion's pid. The pane also refuses to list them (section 5.3). |
| T5  | An agent with a shell (a coding agent running as the same user) edits `config.json`, the ceiling file, a client entry's `env`, or runs `launchctl setenv` | Out of boundary (same-user code)                                                                                                                                                                                                | Unchanged and stated in the pane's help text. The ceiling file adds one more same-user-writable input, of the same class as the client entries the operator already edits. The launcher validates it and refuses a bad file (section 6), so a corrupted file cannot turn into "no list".                                                                                                                                       |
| T6  | `browxai call set_config` over the daemon socket                                                                                                          | Same tool checks as T1; socket is 0600, same user                                                                                                                                                                               | None.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| T7  | A running server overwrites the pane's edit                                                                                                               | Nothing. `ConfigStore.save()` writes the in-memory copy, so the next `set_config` or `reset_config` in any running server (the daemon or a stdio server) undoes an edit made after it started, and drops unknown top-level keys | Not a widening path (it restores an older saved list, still clamped) but it makes the pane lie. Mitigation in S2: `ConfigStore` re-reads the file before a write, applies only the patched scope, keeps unknown keys, and writes through a temp file and rename. CI can test it.                                                                                                                                               |
| T8  | A client entry sets `BROWX_CAPABILITIES` for its own stdio server                                                                                         | It is the operator's file                                                                                                                                                                                                       | The pane shows that such a server exists and does not follow the pane (section 3, conflicts). A bridge entry ignores it (`ignoredSettings()`).                                                                                                                                                                                                                                                                                 |
| T9  | The helper's `apps` list feeds the app picker                                                                                                             | Launcher role may not call `apps`                                                                                                                                                                                               | Use `NSWorkspace.runningApplications` in the app, which needs no helper role change. The picker only suggests; the person still confirms each id.                                                                                                                                                                                                                                                                              |

A tenth path came with the Q2 decision (section 9.1). T10: the pane turns on `self-approval` or `human-gate-override`, which remove a check that asks the person. Covered by T4 (no desktop session can drive the window) and by owner authentication on every write that turns one on. A same-user write to the file stays T5.

`grant_permissions` is unrelated to this pane. It grants browser permissions inside a session under `action`, and its human gate is `human-gate-override`. It is listed here because the request named it; it neither reads nor writes capability state.

---

## 3. Where the app stores the choice

### Option A: edit `user.capabilities` in `config.json`

The pane writes `user.capabilities` with the safe writer.

- **What the daemon sees:** the saved list on its next start, clamped to the ceiling. With the app's default environment the ceiling is the four default capabilities, so turning on `native-desktop`, `eval` or any off-by-default capability has no effect. The desktop allowlist cannot be stored here at all without adding a config-store key, which RFC 0016 section 2.2 rules out.
- **Restart:** every server that shares the workspace reads the file at start: the daemon and every stdio server a client started. The app can restart the daemon. It cannot restart a client's stdio server.
- **Conflicts:** a running server can overwrite the edit (T7). A client entry with `BROWX_CAPABILITIES` sets a different ceiling for its own server.
- **Display:** the saved list is easy to show; the effective set depends on which server you ask.
- **Verdict:** matches the precedence and keeps one file, and it can only narrow or remove a narrowing. It fixes the incident and fails the request.

### Option B: an app-owned settings file the launcher turns into environment

The pane writes `~/Library/Application Support/Browxai/daemon-settings.json` (name open, section 9). `browxai-launcher run` reads it before `execve` and sets `BROWX_CAPABILITIES`, `BROWX_DESKTOP_APPS` and `BROWX_DESKTOP_APP` in `agentEnvironment()`.

- **What the daemon sees:** ordinary env values at start. Every existing rule holds unchanged: the ceiling, the start warnings, `capabilityOffReason()`, the env-only desktop reader and its fail-closed parse.
- **Restart:** the app restarts the daemon with `performDaemonRestart()` after a confirmed change, and says so in the confirmation. Open sessions on the daemon end.
- **Conflicts:** a `BROWX_*` already in the launcher's environment (from `launchctl setenv`) competes with the file; section 9 Q3 picks the rule. Stdio servers that clients started are unaffected, and the pane must say so.
- **Display:** the launcher knows what it passed, and `get_config` over the socket returns the live set, so the pane can show the requested ceiling and the live result side by side.
- **Agent reach:** outside the workspace, so no tool path resolves to it (T2). Same-user shell code can edit it (T5), as it can edit every other input.
- **Verdict:** turns things on, keeps the desktop allowlist env-only, adds no config-store key. It does not fix a saved `user.capabilities` that narrows the new ceiling, so the incident recurs unless the pane also shows and clears that narrowing.

### Option C: hybrid, capabilities in `config.json`, allowlist in an app-owned file or the LaunchAgent environment

- The capability half has option A's limit: it cannot raise the ceiling, so `native-desktop` stays off unless the ceiling already holds it.
- The LaunchAgent variant does not work for the SMAppService agent: its plist is sealed in the signed bundle, and changing `EnvironmentVariables` breaks the signature. Only the `launchctl` fallback plist under `~/Library/LaunchAgents` is editable, and it exists only on Macs without SMAppService.
- **Verdict:** two sources of truth and the same dead end as A for turning a capability on.

### Comparison

|                                          | A                     | B                                 | C                     |
| ---------------------------------------- | --------------------- | --------------------------------- | --------------------- |
| Can turn on an off-by-default capability | No                    | Yes, for the daemon               | No                    |
| Desktop allowlist stays env-only         | Not storable          | Yes                               | Yes (file variant)    |
| New config-store key                     | No                    | No                                | No                    |
| Agent tool can write it                  | `set_config` (narrow) | No                                | `set_config` (narrow) |
| Reaches stdio servers clients started    | Yes, on their restart | No                                | Partly                |
| Fixes the incident                       | Yes                   | Only with the repair action below | Yes                   |

---

## 4. Recommendation

**Option B, plus one `config.json` repair action, plus companion entries that use the bridge.**

1. The ceiling (capabilities, desktop allowlist, default app) lives in the app-owned file and reaches the daemon as environment. This is the only place in the design that can turn a capability on, and it keeps start-time, env-only semantics that the threat model and RFC 0016 rely on.
2. The pane reads `config.json` and shows every saved narrowing with its scope. It offers one write there: remove a capability narrowing from `user.capabilities` (add the missing names back, up to the ceiling, or delete the key), through the safe writer. It never adds a name the ceiling lacks, never writes `project`, never touches another key. This closes the incident.
3. The MCP Clients pane writes `bridge` entries, the same shape `browxai init` writes from the app, so every client the app connects uses the daemon and its single ceiling. Without this, the pane's settings apply to a server those clients never talk to. This changes an existing pane and is section 9 Q1.

Why not A: it cannot do what was asked. Why not C: it splits the source of truth and keeps A's limit for the capability half.

---

## 5. UI model

All fields below belong to pure Swift model types next to `status-companion-model.swift`, with no AppKit, so `status-model-check.swift` can build and test them. A new `CompanionPane` case, `capabilities`, titled "Capabilities", sits between Permissions and MCP Clients.

### 5.1 Capability rows

One row per capability in `ALL_CAPABILITIES`, in that order, grouped by tier.

| Field           | Meaning                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | The capability name, exactly as `BROWX_CAPABILITIES` spells it.                                                                                                           |
| `tier`          | `default`, `standard`, `highReach`, `humanGate` or `needsSetup` (section 5.2).                                                                                            |
| `defaultOn`     | In `DEFAULT_CAPABILITIES`.                                                                                                                                                |
| `requested`     | In the app-owned file's list (the ceiling the launcher will pass).                                                                                                        |
| `inheritedEnv`  | Set in the launcher's own environment, when it differs from the file (section 9 Q3).                                                                                      |
| `savedUser`     | `present`, `absent` or `noList` for `user.capabilities` in `config.json`.                                                                                                 |
| `savedProject`  | The same for `project.capabilities`. When the project list exists it wins over the user list.                                                                             |
| `live`          | In the daemon's live set from `get_config`, or `unknown` when the daemon is stopped or the call failed.                                                                   |
| `reason`        | `on`, `notRequested`, `narrowedBySavedUser`, `narrowedBySavedProject`, `pendingRestart`, `daemonStopped`. Same causes as `capabilityOffReason()` plus the two app states. |
| `reasonText`    | One sentence naming the source: "Off: your saved config (~/.browxai/config.json, user.capabilities) leaves it out."                                                       |
| `toggleEnabled` | False for `needsSetup` rows and while a write, a restart or an authentication sheet runs. `humanGate` rows have a switch (section 9 Q2).                                  |

The header shows one line per source with its file: "Ceiling: Browxai settings file", "Saved: ~/.browxai/config.json (user)", "Live: daemon, started 14:02". A footer names every stdio server the pane cannot reach: "Claude Desktop starts its own server. It follows this pane after you reconnect it with the bridge."

### 5.2 Risk tiers and copy

Tiers come from `CAPABILITY_WARNINGS` and the threat model. Each tier has one paragraph of copy on the confirmation sheet, plus the capability's own warning text from `CAPABILITY_WARNINGS` verbatim, so the pane and the start log say the same thing.

| Tier         | Capabilities                                                                                      | Copy                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default`    | `read`, `navigation`, `action`, `human`                                                           | "On by default. Turning one off narrows what every connected agent can do."                                                                                                                           |
| `standard`   | `file-io`, `clipboard`, `diagnostics`, `canvas`, `replay`, `device-emulation`, `stealth`          | "Off by default. The agent gains the tools listed below. Files it writes stay in the Browxai workspace."                                                                                              |
| `highReach`  | `eval`, `byob-attach`, `network-body`, `secrets`, `extensions`, `native-device`, `native-desktop` | "High reach. Any agent connected to Browxai can use this, including one following instructions it read on a web page. Turn it on for the work you are doing and off afterwards."                      |
| `humanGate`  | `self-approval`, `human-gate-override`                                                            | Offered. "Removes a check that asks you." Turning one on asks for owner authentication after the sheet, and nothing is saved unless it succeeds. Turning one off does not ask (section 9 Q2).         |
| `needsSetup` | `credentials`, `captcha`, `native-secrets`, `operator-channel`, `live-view`                       | Not offered. Each needs another env setting (a provider, `BROWX_NATIVE_SECRET_NAMES`, the operator socket and token). `operator-channel` without its socket and token stops the daemon from starting. |

Confirmation wording for turning a capability on, with the file and the restart named:

> Turn on native-desktop?
>
> native-desktop is on: macos-app, windows-app and linux-app sessions read and act on the desktop apps you allow, with OS-level input.
>
> Any agent connected to Browxai can use this, including one following instructions it read on a web page.
>
> Browxai saves this in its settings file (~/Library/Application Support/Browxai/daemon-settings.json, with a backup) and restarts the Browxai daemon. 2 open sessions will close.
>
> [Cancel] [Turn on and restart]

Turning one off uses the same sheet without the tier paragraph. Removing a saved narrowing names `~/.browxai/config.json`, the key `user.capabilities`, the names it adds back, and that every server reading the file applies it at its next start.

### 5.3 Desktop apps editor

| Field             | Meaning                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entries`         | The list as saved, in order, deduplicated without case.                                                                                                                                                           |
| `defaultApp`      | `BROWX_DESKTOP_APP`. Required when the list has more than one entry, because `desktopTargetFrom()` refuses with no default.                                                                                       |
| `validation`      | Per entry: `valid`, `notBundleId`, `duplicate`, `selfApp`. The bundle id rule is the TS `BUNDLE_ID` pattern. A shared golden list of valid and invalid ids is checked by a TS unit test and the Swift self-check. |
| `verdict`         | What a session open on it gets, from the `desktop-app-policy.ts` table: `allow`, `confirmEveryOpen(category)` for a listed high-reach app, `refuse` for the app itself.                                           |
| `verdictText`     | "Opens with no prompt." or "Browser: every session open asks you first." or "Browxai cannot control itself."                                                                                                      |
| `running`         | From `NSWorkspace.runningApplications`: bundle id and name, for the picker. Apps with no bundle id are left out.                                                                                                  |
| `capabilityState` | Whether `native-desktop` is requested and live. The editor says "These apps are reachable only while native-desktop is on." when it is off.                                                                       |

The pane copies the high-reach table into Swift for the `verdict` display only. Enforcement stays in TS. A golden file lists every high-reach id, and both the TS test and the Swift self-check compare against it so the display cannot drift silently.

Adding an app shows: "Allow agents to read and act on Arc? Sessions on Arc can click, type and read its windows while it is in front. Browxai saves this in its settings file and restarts the daemon."

---

## 6. Safe write rules

Both files go through one Swift writer, a generalisation of `status-mcp-json-io.swift`. Rules W1 to W8 are that file's guarantees; W9 onward are new.

- **W1.** The directory exists, resolves inside the home directory, and passes `directoryChainIsTrusted`. The app never creates `~/.browxai`; it creates `~/Library/Application Support/Browxai` only, at 0700, the directory the launcher already uses.
- **W2.** An existing file is a regular file, not a symlink, owned by the user, at most 8 MB, read through the descriptor that was checked (`O_NOFOLLOW`, `fstat`).
- **W3.** A backup at 0600, created with `O_EXCL | O_NOFOLLOW`, before anything changes.
- **W4.** New bytes go to a temp file in the same directory (`O_EXCL | O_NOFOLLOW`, 0600), synced, given the original mode.
- **W5.** Just before `rename(2)` the file is re-read; if its bytes differ from the bytes the edit was based on, nothing changes and the pane says "changed while it was being edited".
- **W6.** Only backups with this app's name pattern are pruned, beyond the newest 3.
- **W7.** No other path is written.
- **W8.** A failure at any step leaves the original file in place and says "Nothing was changed".
- **W9. Only the touched key changes.** For `config.json` that is `user.capabilities`. Every other key, every unknown key at any level, and key order where JSON serialisation allows stay as they were. A test feeds files with unknown keys and checks the output parses to the same object except the one key.
- **W10. Refuse a malformed `config.json`.** When the file does not parse, or fails the same shape check as `parsePersisted()`, the pane writes nothing and says the daemon will not start until it is fixed. The shape check has a shared golden list of accepted and refused files, checked from TS and Swift.
- **W11. Never write `project`.** The pane shows a project list read-only. When one exists, it says the project list wins and editing the user list will not change the effective set.
- **W12. Never create `config.json`.** If it is missing there is nothing to repair.
- **W13. Never widen past the ceiling in `config.json`.** A repair adds back only names in the requested ceiling. The daemon would clamp them anyway; the pane refuses so its own display stays true.
- **W14. Validate the settings file before writing and the launcher validates it again before using it.** Unknown capability name, a retired name, a bundle id that fails `BUNDLE_ID`, `defaultApp` off the list, more than 64 apps: refused. The launcher's rule on a bad file is section 9 Q4.
- **W15. Respect `BROWX_CONFIG_READONLY`.** When the daemon's environment sets it, the `config.json` repair is disabled with that reason.
- **W16. One writer at a time.** The pane disables its controls while a write or restart runs, and the same-bytes check in W5 covers a second app instance.

---

## 7. Failure modes and refusals

| Situation                                               | What the pane does                                                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daemon stopped                                          | Shows requested and saved states, `live` as unknown, and offers Start.                                                                                              |
| Restart fails or times out                              | Shows the `performDaemonRestart()` result line verbatim, keeps the saved file, and marks every row `pendingRestart`.                                                |
| Daemon starts and exits (bad env value)                 | The launcher validated the file, so this means an inherited variable is bad. Shows the last lines of the daemon log path, never their content in a diagnostic copy. |
| `get_config` over the socket fails                      | `live` unknown, reason "Browxai could not ask the daemon".                                                                                                          |
| `config.json` malformed                                 | W10 refusal. Reads stop there; the pane shows "The saved config cannot be read".                                                                                    |
| `config.json` is a link, not owned, too large           | W2 refusal, "left alone".                                                                                                                                           |
| File changed during edit                                | W5 refusal, offer Reload.                                                                                                                                           |
| `project.capabilities` narrows                          | Read-only explanation, no write.                                                                                                                                    |
| A stdio client server does not follow the pane          | Footer line naming the client and the reconnect action.                                                                                                             |
| An inherited `BROWX_CAPABILITIES` differs from the file | Row field `inheritedEnv` and a header line naming `launchctl setenv` as the likely source.                                                                          |
| Desktop entry invalid                                   | Field error, Save disabled.                                                                                                                                         |
| More than one app and no default                        | Save disabled, "Pick the app sessions open on by default".                                                                                                          |
| The app's own bundle id                                 | Refused at entry, `selfApp`.                                                                                                                                        |
| Open sessions at restart                                | Named in the confirmation with a count from `list_sessions`; unknown count says "Open sessions will close."                                                         |

---

## 8. Slice plan

CI runs TS tests and static checks. It does not build or run Swift, so every Swift slice is verified by the local self-check and a manual run on a Mac, and says so in its PR.

| Slice | Scope                                                                                                                                                                                                                                                                                                                           | CI verifies                                                                                         | CI cannot verify                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| S1    | Pure model and readers, no writes. Swift row builder, tier table, reason mapping, settings-file and `config.json` readers. TS: land the why-off reasons from the narrowing fix branch if not merged; golden files for bundle ids, high-reach ids and `config.json` shapes; the `desktop-app-self` refusal (T4) with a keystone. | Golden files against TS parsers; `desktop-app-self` refusal; `get_config` shape the pane relies on. | Swift model; that the Swift parsers match the goldens (self-check, local).                               |
| S2    | Writers and confirmation. The generalised safe writer, W9 to W16, the confirmation sheet model. TS: `ConfigStore` re-reads before write, keeps unknown keys, writes atomically (T7).                                                                                                                                            | `ConfigStore` write tests, unknown-key round trip, concurrent edit scenario.                        | Swift writer (self-check with temp dirs, like the existing JSON io checks).                              |
| S3    | Pane UI in `status-companion.swift`, desktop apps editor, `NSWorkspace` picker.                                                                                                                                                                                                                                                 | Nothing beyond static checks.                                                                       | Everything; manual run on a Mac with screenshots in the PR.                                              |
| S4    | Launcher reads the settings file into `agentEnvironment()`; restart after confirm; effective-state display from `get_config`; MCP Clients pane writes `bridge` entries (if Q1 is accepted) with a migration line for existing entries.                                                                                          | TS side of `bridge` entries is existing code.                                                       | Launcher env handoff, restart, migration; self-check covers the pure parts, a manual run covers launchd. |
| S5    | Docs and checklist: threat-model rows (settings file as a same-user input, the self-app refusal, the pane's reach), the app guide, troubleshooting entry for "saved list narrows", CHANGELOG, a manual checklist for the pane.                                                                                                  | `format:check`, `check-copy-rules`, `docs:build`.                                                   | The checklist itself is run by hand.                                                                     |

---

## 9. Open questions for the owner

| #   | Question                                                                                                                                                                  | Recommended default                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q1  | Switch the MCP Clients pane to `bridge` entries so every app-connected client uses the daemon?                                                                            | Yes. It matches what `browxai init` writes from the app, and without it the pane governs a server those clients never use. Existing entries keep working until the person reconnects them. |
| Q2  | Offer `self-approval` and `human-gate-override` in the pane?                                                                                                              | Decided: yes, owner-authenticated (section 9.1). Turning one on needs Touch ID, a paired Apple Watch or the login password after the sheet. Turning one off needs only the sheet.          |
| Q3  | When `BROWX_CAPABILITIES` is inherited from launchd and the settings file also sets it, which wins?                                                                       | The settings file, with the pane showing the inherited value as replaced. The pane is the visible control; a hidden `launchctl setenv` silently beating it is how the incident happened.   |
| Q4  | When the launcher finds the settings file invalid at start, should the daemon start with the default set or not start?                                                    | Start with the default set and no desktop apps, and the pane shows the error. A login agent that refuses to start leaves the app without a daemon and the person without an explanation.   |
| Q5  | Should the pane also manage the other desktop settings (`BROWX_DESKTOP_QUIT_ON_CLOSE`, the human idle pause, the rate limits)?                                            | Not in this RFC. Same mechanism, added later if asked.                                                                                                                                     |
| Q6  | Add `com.kalebtec.browxai` and the helper's bundle id to a hard refusal in the desktop policy (T4)?                                                                       | Yes, in S1, before any pane can raise the ceiling.                                                                                                                                         |
| Q7  | `company.thebrowser.Browser` (the browser in the incident) was not on the high-reach browser list, so listing it opened with no prompt. Add it and other common browsers? | Yes, as a separate change to `desktop-high-reach.ts`. Out of this RFC's scope; noted because the incident used it. Arc is added.                                                           |
| Q8  | Settings file name and location.                                                                                                                                          | `~/Library/Application Support/Browxai/daemon-settings.json`, next to the socket directory the launcher already owns.                                                                      |

### 9.1 Q2 decided: human-gate capabilities behind owner authentication

The owner ruled that `self-approval` and `human-gate-override` should not be environment-only and should stay gated by the Mac's own authentication. The pane offers them as switches under their own heading, with these rules:

- **On.** The confirmation sheet first, with the capability's warning, the tier copy and a line saying macOS asks next. Then `LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason:)`: Touch ID, a paired Apple Watch or the login password through the system sheet. Only an authenticated result writes `daemon-settings.json`. A cancelled, failed or unavailable authentication writes nothing and the pane says which, ending "Nothing was changed."
- **Off.** The sheet only. The owner can always tighten at once.
- **Other changes.** Every other switch and every desktop app change uses the sheet only. The need for authentication is computed from the write itself: a write that puts a human-gate name into the file that the file did not hold asks. A human-gate name inherited from the launch environment is not copied into the file by another switch; it stays off, and the sheet says so. Removing a saved `user.capabilities` list that leaves out a human-gate name the ceiling holds asks too, because it turns that name on.
- **Reason text.** macOS shows it as "Browxai is trying to <reason>." The reason is "turn on self-approval in its settings file" (or `human-gate-override`): the capability and the file, no claim and no pressure.
- **Settings file and launcher.** `parseDaemonSettings` and the golden accept the human-gate names. The `needsSetup` names (`credentials`, `captcha`, `native-secrets`, `operator-channel`, `live-view`) stay refused in the file and unoffered in the pane, and the launcher's re-check still fails closed on them.
- **Testing.** The authenticator is a protocol. The pure model drives sheet, authentication and write in order, and `status-model-check.swift` runs it with a fake. The `LAContext` adapter is a few lines that map `LAError` codes to cancelled, failed or unavailable.
- **Build.** The launcher links `LocalAuthentication.framework`, a system framework since macOS 10.10. It needs no entitlement and no Info.plist key, so the hardened runtime signing and notarization path is unchanged, and the launcher target stays macOS 12.

What the authentication protects is the click in the companion window, on top of the `desktop-app-self` refusal (T4). A same-user process that writes `daemon-settings.json` directly does not pass through it. That stays the same-user, out-of-boundary case of T5.

---

## 10. Amendment, 2026-12-06: the web accessibility tree per listed app

[RFC 0021](0021-ax-first-background-input.md) section 4 added `BROWX_DESKTOP_AX_TREE_APPS`, merged as its slice S6: for a listed app, each session open asks the helper to turn on the app's `AXManualAccessibility` flag and puts the prior value back at close. RFC 0021 Q8 left it out of this file: "the file may set only three keys today; adding two is an RFC 0020 change". This amendment adds one of the two. The owner can turn the tree on per listed app from the desktop apps editor (section 5.3), with no environment variable. `BROWX_DESKTOP_BACKGROUND_AX` stays environment-only and out of this amendment.

Nothing in sections 1 to 9 is withdrawn. The settings file grows from three keys to four, the launcher sets or clears four variables, and the desktop apps editor gains one switch per row.

### 10.1 The settings key and the handoff

- **Key.** `axTreeApps`, a list of bundle ids. Every entry must be on `desktopApps`, compared without case like `desktopApp`. `version` stays 1. A launcher from before this amendment refuses the key as `unknown-key` and fails closed (Q4), so a downgrade with the tree on starts the daemon with the default set and no desktop app. The app writes the key only when the list is non-empty, so a file without a tree entry stays readable by that older launcher.
- **Parser.** `parseDaemonSettings` takes `axTreeApps` after `desktopApps` and `desktopApp`. Refusals: `wrong-type`; `invalid-bundle-id`; `self-app`; `duplicate-app`; and a new `ax-tree-app-not-listed` for an entry not on `desktopApps`, including any entry in a file with no `desktopApps` key. An empty list is accepted and means no tree.
- **An entry not on `desktopApps`.** The whole file is invalid and the launcher fails closed, the same rule as `default-not-listed`. Dropping only the bad entry would start a daemon the pane did not describe. Without the launcher check, the daemon's own `axTreeAppsFrom` would refuse every desktop session with `desktop-setting-invalid`, a worse place to learn it. The app never writes such a file: removing an app from `desktopApps` removes it from `axTreeApps` in the same write.
- **Handoff.** `daemonSettingsHandoff` repeats the subset check on the parsed settings and fails closed with `ax-tree-app-not-listed`. `applyDaemonSettingsHandoff` extends the existing rule "a file that sets `desktopApps` owns both" to all three desktop variables. When the file sets `desktopApps`, the launcher removes the inherited `BROWX_DESKTOP_AX_TREE_APPS`, then sets it from `axTreeApps` when that list is non-empty. A file with no `desktopApps` key passes the inherited desktop variables through together, as now. A fail-closed start removes `BROWX_DESKTOP_AX_TREE_APPS` with the other two.
- **A gap this closes.** Since RFC 0021 S6 merged, the handoff leaves an inherited `BROWX_DESKTOP_AX_TREE_APPS` in place when the file sets `desktopApps`. An inherited value naming an app on the pane's list turns the tree on with nothing in the pane saying so. One naming an app off the list refuses every desktop session. The handoff change in S6 below fixes both.
- **Comments.** The header of `status-daemon-env-model.swift`, the doc comment on `agentEnvironment()` and section 3 option B name three variables. S6 updates the code comments to four.

### 10.2 The switch

Each row of the desktop apps editor gets a switch titled "Web accessibility tree", off by default. A new app is added with it off.

| Field           | Meaning                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `axTree`        | On the file's `axTreeApps`.                                                                                                                                                   |
| `axTreeOffered` | Section 10.4. When false, the switch is hidden, or disabled with its reason. A row whose `axTree` is already on always shows an enabled switch, so the owner can turn it off. |
| `axTreeText`    | On: "Sessions on Arc turn on its web accessibility tree until the session closes." Off: nothing. With `native-desktop` off, the editor's existing line covers it.             |

The switch is offered on every listed row. On an app without the attribute, a session opens with RFC 0021's "no web accessibility tree switch" warning and changes nothing, so a row needs no app-kind check.

Confirmation for turning it on, with the app, the reach, the caveat, the authentication and the restart named:

> Turn on Arc's web accessibility tree?
>
> Each session on Arc turns on the app's web accessibility tree until the session closes, so the agent can read and act on the web pages inside it. Browser origin rules and the approval Browxai asks for before an agent acts on a site do not apply. The session can act on any site its window shows.
>
> While a session is open, any app with Accessibility access can read Arc's web pages. Password fields stay hidden only when the app marks them as password fields. [What this exposes]
>
> macOS asks you to authenticate next.
>
> Browxai saves this in its settings file (~/Library/Application Support/Browxai/daemon-settings.json, with a backup) and restarts the Browxai daemon. 2 open sessions will close.
>
> [Cancel] [Turn on and restart]

"What this exposes" opens the threat model's "Web accessibility tree" item, which states the password field residual (RFC 0021 spike X1) and the reach. For a high-reach app the per-open approval still asks a person and names the tree (RFC 0021 Q6). For an app that is not high-reach, this sheet is the only time a person agrees, which is why it states the reach in full. Turning the switch off uses the same sheet without the reach and caveat paragraphs.

### 10.3 Owner authentication

Turning a tree on asks for owner authentication after the sheet, with the Q2 flow of section 9.1 unchanged: `LAContext` `.deviceOwnerAuthentication`, and a cancelled, failed or unavailable result writes nothing. Turning one off asks only for the sheet. The need is computed from the write, like `humanGateCapabilitiesTurnedOn`: a write whose `axTreeApps` holds an id the file the pane read did not hold asks, and an `expected` file that does not parse counts as no list. A write that only removes entries, adds an app with the switch off, changes the default or removes an app never asks. The pane never copies an inherited `BROWX_DESKTOP_AX_TREE_APPS` into the file. The reason macOS shows: "turn on the web accessibility tree for Arc in its settings file".

### 10.4 When the switch is offered

Two preconditions, checked differently.

1. **The helper lists `ax-tree` in `hello.features`.** Checked at run time. The launcher role may already call `hello` (`peer-auth.swift`). `HelperHelloSummary` in `status-model.swift` gains `features`, and an absent field reads as none. With the helper not reachable, or reachable without the feature, the switch is disabled and says why: "The desktop helper is not running." or "This desktop helper cannot turn on a web accessibility tree."
2. **X1 recorded.** Whether a Chromium password input reports the secure subrole with the tree on depends on the browser and its version. No run-time probe answers it. **Recommended: a docs gate plus a hidden preference.** The switch ships behind a default-off app preference, `webAccessibilityTreeSwitch`, which only `defaults write com.kalebtec.browxai webAccessibilityTreeSwitch -bool true` sets. With it off, the editor shows no switch, and a tree entry already in the file still shows, with its off action. Slice S10 removes the preference after the macOS manual check for X1 (item 18) is recorded in a dated investigation note. A per-Mac flag the owner sets after running X1 would make every installer repeat a measurement that belongs to the browser.

The preference gates what the editor offers. It is no security boundary: a same-user process can set it, as it can write the settings file (T5).

### 10.5 Restart and re-probe

The same as a capability switch. A confirmed write restarts a running daemon with `performDaemonRestart()` (`capabilityChangeRestartsDaemon`), and a stopped daemon picks it up at its next start. The tree is read at each session open from the daemon's environment, so nothing short of a restart applies it. Turning one off ends open sessions, and each close restores the prior flag. The helper's restore at connection end covers a daemon that exits first.

After the restart the pane runs the existing live probe (`get_config` over the socket). `get_config` reports no desktop setting, and this amendment adds none to it. The row shows the file's state, labelled "for new sessions", plus whether the daemon is running with `native-desktop` live. Whether the flag is set inside the app now is the session's business, and its warnings carry it.

### 10.6 Agent self-service

No new path. An agent cannot drive the editor: `desktop-app-self` refuses a `macos-app` session on Browxai or the helper (T4). No MCP tool reads or writes `daemon-settings.json` (T2), and `set_config` gains no key, so the tree list stays environment-only in the daemon, as RFC 0016 section 2.2 and the threat model require. Turning a tree on needs owner authentication (section 10.3). A same-user process that edits the file or sets the preference stays T5.

### 10.7 The inherited value

The Q3 rule applies. When the file sets `desktopApps`, its `axTreeApps` replaces an inherited `BROWX_DESKTOP_AX_TREE_APPS`, and the editor header shows the inherited value as replaced, next to the existing `inheritedDesktopApps` line. When the file has no `desktopApps` key, the inherited desktop variables pass through together, and the editor shows the inherited tree list read-only, with "set by the launch environment".

### 10.8 Test plan

- **Shared golden file.** `test/fixtures/app-settings/daemon-settings.json` gains an `axTreeApps` field on every case and new cases. Accepted: one app with the tree; two apps with the tree on one, written in another case; an empty list. Refused: `ax-tree-app-not-listed` for an entry off the list and for the key with no `desktopApps`; `duplicate-app`; `invalid-bundle-id`; `self-app`; `wrong-type`. `app-settings-golden.test.ts` sets `BROWX_DESKTOP_AX_TREE_APPS` for each accepted case and expects `axTreeAppsFrom` to accept it, and expects `axTreeAppsFrom` to throw `desktop-setting-invalid` for each `ax-tree-app-not-listed` case, so the launcher and the daemon agree on the subset rule. The Swift self-check reads the same file.
- **Handoff, Swift self-check only.** TypeScript does not run the handoff, so `status-daemon-env-check.swift` covers it: a file with the tree sets the variable; a file with `desktopApps` and no tree removes an inherited one; a file with no `desktopApps` passes the inherited one through; an empty `desktopApps` removes it; fail-closed removes it; a parsed list off `desktopApps` fails closed with `ax-tree-app-not-listed`.
- **Pane model, Swift self-check.** The switch hidden with the preference off, and shown with an entry already on; disabled with the helper unreachable and without `ax-tree`, each with its reason; turning on needs authentication and the sheet names the app and links the caveat; a cancelled, failed or unavailable authentication writes nothing; turning off, removing an app, adding an app and changing the default never ask; removing an app drops its tree entry in the same write; an inherited tree list is never copied into the file; `axTreeApps` is omitted when empty.
- **Manual on a Mac.** A new item in `docs/ai-context/testing/macos-manual-checks.md` after item 6. With the preference set and `native-desktop` on with Arc listed: turn the tree on and cancel Touch ID ("Nothing was changed"); turn it on and authenticate (the file holds `axTreeApps`, the daemon restarts, a session on Arc shows page content, and the approval names the tree); turn it off with no authentication prompt (the flag probe of item 19 reads the prior value after close); remove Arc from the list (its tree entry is gone); hand-write an entry off the list (the daemon starts fail-closed and the pane shows `ax-tree-app-not-listed`); `launchctl setenv BROWX_DESKTOP_AX_TREE_APPS` with the file owning the list (the editor shows the inherited value replaced, and `get_config({scope:"env"})` over the socket shows no tree variable); stop the helper (the switch is disabled with its reason); clear the preference (no switch).

### 10.9 Slices

| Slice | Scope                                                                                                                                                                                                           | Depends on                            | CI verifies                                      | CI cannot verify                               |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------ | ---------------------------------------------- |
| S6    | `axTreeApps` in `DaemonSettings` and `parseDaemonSettings`, `ax-tree-app-not-listed`, the handoff of section 10.1 including the inherited-value removal, the golden cases, the TypeScript cross-check, comments | RFC 0021 S6 (merged)                  | Golden file against `axTreeAppsFrom`             | Swift parser and handoff (self-check, local)   |
| S7    | Pane model: `HelperHelloSummary.features`, the row fields, the hidden preference, the sheet, the authentication rule and reason, the write                                                                      | S6                                    | Nothing beyond static checks                     | Swift model (self-check)                       |
| S8    | The switch in the desktop apps editor view and the "What this exposes" link                                                                                                                                     | S7                                    | Nothing beyond static checks                     | Everything; manual item with screenshots in PR |
| S9    | Docs: the threat model's "Web accessibility tree" item and settings-file row name the switch and its authentication; the manual item; the app guide; CHANGELOG                                                  | S8                                    | `format:check`, `check-copy-rules`, `docs:build` | The manual item is run by hand                 |
| S10   | Remove the hidden preference                                                                                                                                                                                    | S9, and X1 recorded on Arc and Chrome | Static checks                                    | That the switch shows with no preference set   |

---

## Unverified

- That `launchctl setenv` values reach an SMAppService login agent's environment. The design does not depend on it, but Q3 and the `inheritedEnv` field assume it can happen. Verify on a Mac by setting a variable, restarting the agent and reading `get_config({scope:"env"})`.
- That `browxai call get_config` through the launcher returns the JSON the pane needs within the companion's probe deadlines. Verify in S1 on a Mac.
- That `list_sessions` over the socket is cheap enough to call when the confirmation opens.
- The exact behaviour of the incident's client: whether it ran a stdio server or the bridge. The design covers both, and the narrowing cause is confirmed by the code, but the client's entry was not inspected.
- Whether the narrowing fix branch merges before S1. If it does not, S1 carries the `capabilitySources()` change.

## Non-goals

- A config-store key for any desktop setting.
- Editing `project` in `config.json`, or any key other than `user.capabilities`.
- Writing `env` into client MCP entries.
- Any Windows or Linux settings UI.
- Changing the ceiling rules in `config-ceiling.ts`.

## References

- `src/util/config-store.ts`, `src/util/config-ceiling.ts`, `src/util/capabilities.ts`, `src/util/workspace.ts`
- `src/tools/config-approval-tools.ts`
- `src/engine/adapters/desktop/desktop-config.ts`, `desktop-app-policy.ts`, `desktop-identity.ts`, `desktop-high-reach.ts`
- `src/cli/bridge.ts`, `src/cli.ts`
- `macos/launcher/main.swift`, `macos/launchagent.plist.in`, `macos/launcher/status-mcp-json-io.swift`, `status-mcp-json-model.swift`, `status-mcp-model.swift`, `status-actions.swift`, `status-companion-model.swift`, `status-model-check.swift`, `macos/desktop-helper/peer-auth.swift`, `macos/wrappers/browxai`
- `docs/threat-model.md`: "The bridge and a shared daemon", "What browxai explicitly does NOT defend against", "Configuring" (the ceiling table and "Only the environment holds a restriction against the agent"), the `native-desktop` entry
- `docs/ai-context/architecture/capability-posture-map.md`
