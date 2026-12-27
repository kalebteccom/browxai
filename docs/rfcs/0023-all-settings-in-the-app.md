# RFC 0023: Every daemon setting in the Browxai.app window

**Date:** 2026-12-06
**Status:** Draft, partly built. S1 in part (the `axTreeApps` key and handoff, RFC 0020 S6), S2 to S4 and S6 shipped in 0.29.0 and S7 (Approvals and Sites panes) in 0.29.1. The Tools part of S9 and the Diagnostics part of S11 are merged and unreleased. The Desktop Apps lists pane shipped under [RFC 0025](0025-desktop-app-permissions.md) P7, and the rest of S5 is not verified. For S13 and S14, the pure-TS export, import, and launch-environment adoption contract and shared golden fixture are implemented in `src/settings/settings-portability.ts` and `test/fixtures/app-settings/settings-portability.json` (Swift UI wiring pending). For S15, threat-model rows (`SP1` to `SP4` in `docs/threat-model.md`), unrun manual checklist item 32 (`docs/ai-context/testing/macos-manual-checks.md`), and `CHANGELOG.md` entries are synced (app guide update awaits Swift UI wiring). No code was found for S8, S10, S12, or the Browser and Storage panes, and live Mac verification remains open. Defaults are taken for every open question in section 9.
**Amended by:** [RFC 0025](0025-desktop-app-permissions.md) (2026-12-07, slices P1 to P8 shipped in 0.29.0): three new settings file keys for the desktop lists, a version bump, a gate per list write, and one sentence added to H6.
**Extends:** [RFC 0020](0020-app-capability-settings.md) (the app-owned settings file, the launcher handoff, the safe writer, owner authentication, the section 10 web accessibility tree amendment), [RFC 0012](0012-signed-macos-app.md) (the app and its login agent), [RFC 0022](0022-app-update-check.md) (the Settings pane and its Updates section).

---

## Problem statement

The product direction for Browxai.app: a person using the app sets every user-facing setting of the app's daemon from the app's window, the way a person sets up a menu-bar network client, and no setting needs a shell variable or `launchctl setenv`.

Today the window reaches a small part of the daemon's settings. RFC 0020 gave the app a settings file, `~/Library/Application Support/Browxai/daemon-settings.json`, that may set three keys (`capabilities`, `desktopApps`, `desktopApp`), and its section 10 amendment designs a fourth (`axTreeApps`), not yet built. The launcher turns those keys into `BROWX_CAPABILITIES`, `BROWX_DESKTOP_APPS` and `BROWX_DESKTOP_APP` before it starts the daemon. Every other setting the daemon reads comes from its environment or from `<workspace>/config.json`, and the app's login agent passes the daemon an environment that holds almost nothing (RFC 0020, "Grounded codebase baseline").

This RFC widens the settings file to every user-facing setting, keeps the rules RFC 0020 set for posture (owner authentication on the widening direction, fail closed on a bad file, no agent path to the file), and names the settings that stay out of the window.

---

## Grounded codebase baseline

Line numbers drift; function and file names are the stable reference. Everything below was read on the commit this RFC lands on.

| Area                        | What the code does today                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config store keys           | `ResolvedConfig` and `ConfigLayer` in `src/util/config-store.ts`: `testAttributes`, `capabilities`, `confirmRequired`, `allowedOrigins`, `blockedOrigins`, `headless`, `actionTimeoutMs`, `disableWebSecurity`, `channel`, `defaultDevice`, `defaultViewport`, `hideOverlaySelectors`, `plugins`, `toolList`, `toolProfile`, `chromiumSandbox`, `unstable`.               |
| Env layer of the store      | `envLayer()` maps 13 variables onto store keys: `BROWX_TEST_ATTRIBUTES`, `BROWX_CAPABILITIES`, `BROWX_CONFIRM_REQUIRED`, `BROWX_ALLOWED_ORIGINS`, `BROWX_BLOCKED_ORIGINS`, `BROWX_HEADLESS`, `BROWX_HIDE_OVERLAY_SELECTORS`, `BROWX_CHANNEL`, `BROWX_DISABLE_WEB_SECURITY`, `BROWX_PLUGINS`, `BROWX_TOOL_LIST`, `BROWX_TOOL_PROFILE`, `BROWX_CHROMIUM_SANDBOX`.           |
| Ceiling                     | `src/util/config-ceiling.ts` `clampPolicy()`: saved layers may narrow `capabilities`, `confirmRequired`, both origin lists, `disableWebSecurity`, `plugins` and `chromiumSandbox`, never widen them past the env layer.                                                                                                                                                   |
| `unstable`                  | Shallow-merged across layers. No code reads a key from it today.                                                                                                                                                                                                                                                                                                          |
| Env-only readers            | Every other `BROWX_*` name is read straight from `process.env` by its owning module: the desktop engines (`desktop-config.ts`, `desktop-limits.ts`, `desktop-budget.ts`), the phone engines (`ios/device-settings.ts`, `android-app/device-settings.ts`, `device-limits.ts`), attach (`attach-pool.ts`, `byob-attach.ts`), credentials, captcha, diagnostics, extensions. |
| App settings file           | `macos/launcher/status-capability-model.swift` `DaemonSettings` holds `capabilities`, `desktopApps`, `desktopApp`; `parseDaemonSettings` refuses an unknown key and any `version` other than 1. `axTreeApps` from RFC 0020 section 10 is not in the Swift model yet.                                                                                                      |
| Handoff                     | `status-daemon-env-model.swift` `daemonSettingsHandoff` and `applyDaemonSettingsHandoff`: a key the file sets replaces the inherited variable, a key it leaves out passes the inherited one on, an invalid file starts the default capability set and no desktop app.                                                                                                     |
| Launcher environment        | `macos/launcher/main.swift` `agentEnvironment()`: `PATH`, `agentPassThroughKeys`, every inherited `BROWX_*`, the handoff, then `BROWX_SOCKET`.                                                                                                                                                                                                                            |
| Operator channel            | `status-operator-handoff-model.swift`: `run` sets `BROWX_OPERATOR_SOCKET` and `BROWX_OPERATOR_TOKEN` itself, drops inherited values, and adds `operator-channel` only after its own checks. `src/helper/operator-protocol.ts` deletes both variables from the environment after reading them.                                                                             |
| Drift guards                | `test/architecture/app-settings-golden.test.ts` and `app-settings-write-golden.test.ts` hold goldens under `test/fixtures/app-settings/` to the TS sources; the Swift self-checks read the same files locally. CI builds no Swift.                                                                                                                                        |
| Companion panes             | `CompanionPane` in `status-companion-model.swift`: Overview, Permissions, Capabilities, MCP Clients, Settings. Settings holds the Updates section (RFC 0022) and a General section with the login item.                                                                                                                                                                   |
| Logging                     | `src/util/logging.ts` has three levels and no variable that sets one. The launcher's `redirectAgentLogs()` picks the daemon log path.                                                                                                                                                                                                                                     |
| Proposed, not read anywhere | `BROWX_DESKTOP_BACKGROUND_AX` (RFC 0021 section 4). `desktop-launch.ts` passes `backgroundAx: false`. It joins the registry when RFC 0021 builds it.                                                                                                                                                                                                                      |

---

## 1. Inventory

Every `BROWX_*` name under `src/` and `macos/` (tests excluded), found with `rg -o 'BROWX_[A-Z0-9_]+' src macos`, and every `config.json` key, with the reading module checked for each. Names that are not settings (placeholders, constants, reserved names, values set by browxai for its own children) are listed in section 1.10 so the inventory test in section 7 can account for every match.

Column values:

- **Kind.** `widening`: one direction of the value gives the agent more reach. `narrowing`: the only non-default direction gives it less. `operational`: no posture effect. `path`: a file system location. `secret-adjacent`: a secret's name, location or recipient, never the secret itself. A row can carry two kinds.
- **Layer.** `env-only`; `store`: `config.json` only; `both`: env layer and `config.json`; `+file`: RFC 0020's settings file already sets it.
- **Gate.** What a write in the widening direction needs beyond the Apply sheet every daemon-restarting write shows (section 5.4): `none`, `sheet` (the sheet carries the setting's risk copy and its own confirm), `owner` (sheet, then owner authentication). A narrowing write never asks for more than the Apply sheet.
- **Restart.** `daemon`: read from the daemon's environment, so a change applies at the next daemon start. `session`: a store key re-resolved when a session opens.

### 1.1 Posture and policy

| Name                                               | What it does                                                                                          | Kind                    | Layer       | Proposed UI home                                          | Gate                                                    | Restart |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------- | ----------- | --------------------------------------------------------- | ------------------------------------------------------- | ------- |
| `BROWX_CAPABILITIES`, `capabilities`               | Capability ceiling; a saved list narrows it.                                                          | widening                | both, +file | Capabilities, switch per capability (RFC 0020)            | sheet; owner for `self-approval`, `human-gate-override` | daemon  |
| `BROWX_CONFIRM_REQUIRED`, `confirmRequired`        | Hooks that ask a person before an action. Removing one widens, except the stricter-when-absent two.   | widening                | both        | Approvals, switch per hook                                | owner                                                   | daemon  |
| `BROWX_ALLOWED_ORIGINS`, `allowedOrigins`          | `navigate` allowlist; empty means any origin, off-list asks through a hook.                           | widening                | both        | Sites, origin list editor                                 | sheet                                                   | daemon  |
| `BROWX_BLOCKED_ORIGINS`, `blockedOrigins`          | `navigate` blocklist, beats the allowlist.                                                            | widening (on removal)   | both        | Sites, origin list editor                                 | sheet                                                   | daemon  |
| `BROWX_NAVIGATE_EXTRA_SCHEMES`                     | URL schemes `navigate` opens beyond the default set; `file` and `javascript` stay refused.            | widening                | env-only    | Sites, scheme list                                        | owner                                                   | daemon  |
| `BROWX_DISABLE_WEB_SECURITY`, `disableWebSecurity` | Launches managed sessions with SOP and CORS off.                                                      | widening                | both        | Browser, switch under "Unsafe for real sites"             | owner                                                   | daemon  |
| `BROWX_CHROMIUM_SANDBOX`, `chromiumSandbox`        | Chromium OS sandbox `auto`, `on`, `off`.                                                              | widening (toward `off`) | both        | Browser, three-way picker                                 | owner for `off`; none otherwise                         | daemon  |
| `BROWX_PLUGINS`, `plugins`                         | Plugins a saved list may name; plugins run code in the daemon.                                        | widening                | both        | Tools, plugin list from `plugins.json` with a switch each | owner                                                   | daemon  |
| `BROWX_CONFIG_READONLY`                            | Leaves `set_config`, `reset_config`, `approve_actions` out of `tools/list`; the store refuses writes. | narrowing               | env-only    | Advanced, read-only row (hard line H5)                    | not settable                                            | daemon  |

### 1.2 Browser and tools

| Name                                                   | What it does                                                                             | Kind        | Layer    | Proposed UI home                     | Gate | Restart |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ----------- | -------- | ------------------------------------ | ---- | ------- |
| `BROWX_ENGINE`                                         | Default engine for a session that names none.                                            | operational | env-only | Browser, engine picker               | none | daemon  |
| `BROWX_CHANNEL`, `channel`                             | Chromium channel (`chrome`, `msedge`, `chromium`, ...); unset launches installed Chrome. | operational | both     | Browser, channel picker              | none | daemon  |
| `BROWX_FIREFOX_CHANNEL`                                | Channel for firefox sessions.                                                            | operational | env-only | Browser, Firefox channel picker      | none | daemon  |
| `BROWX_HEADLESS`, `headless`                           | Managed sessions launch headless.                                                        | operational | both     | Browser, switch                      | none | daemon  |
| `BROWX_AUTOMATION_SWITCH`                              | Restores Playwright's `--enable-automation` switch.                                      | operational | env-only | Browser, Advanced disclosure, switch | none | daemon  |
| `BROWX_TEST_ATTRIBUTES`, `testAttributes`              | Ordered attributes used as tier-1 selector anchors.                                      | operational | both     | Browser, ordered list                | none | daemon  |
| `BROWX_HIDE_OVERLAY_SELECTORS`, `hideOverlaySelectors` | Selectors neutralised by an init script on every navigation.                             | operational | both     | Browser, selector list               | none | daemon  |
| `actionTimeoutMs`                                      | Per-action anti-wedge deadline, default 5000.                                            | operational | store    | Browser, number field                | none | session |
| `defaultDevice`                                        | Device preset for new sessions.                                                          | operational | store    | Browser, preset picker               | none | session |
| `defaultViewport`                                      | Viewport for new sessions.                                                               | operational | store    | Browser, width and height fields     | none | session |
| `BROWX_EXTRACT_STRICT`                                 | `1` turns `extract` unknown-key warnings into refusals.                                  | operational | env-only | Tools, switch                        | none | daemon  |
| `BROWX_TOOL_LIST`, `toolList`                          | `enabled` lists only runnable tools; `all` lists every tool.                             | operational | both     | Tools, picker                        | none | daemon  |
| `BROWX_TOOL_PROFILE`, `toolProfile`                    | `full`, `core`, or `agy-compact` tool list.                                              | operational | both     | Tools, picker                        | none | daemon  |
| `unstable`                                             | Feature-flag bag; nothing reads a key today.                                             | operational | store    | None until a key exists              | n/a  | n/a     |

### 1.3 Workspace, profile, extensions, diagnostics

| Name                               | What it does                                                            | Kind           | Layer    | Proposed UI home          | Gate  | Restart |
| ---------------------------------- | ----------------------------------------------------------------------- | -------------- | -------- | ------------------------- | ----- | ------- |
| `BROWX_WORKSPACE`                  | Root of all file IO, `config.json` and profiles; default `~/.browxai`.  | path, widening | env-only | Storage, folder picker    | owner | daemon  |
| `BROWX_DEFAULT_PROFILE`            | Profile directory a persistent session uses when it names none.         | path           | env-only | Storage, folder picker    | sheet | daemon  |
| `BROWX_EXTENSIONS_DIR`             | Extra directory `extensions_install` may load unpacked extensions from. | path, widening | env-only | Storage, folder picker    | owner | daemon  |
| `BROWX_DIAGNOSTICS_RETENTION_DAYS` | Days diagnostics JSONL directories are kept, default 30, `0` keeps all. | operational    | env-only | Diagnostics, number field | none  | daemon  |

Logging has no setting today. The Diagnostics pane shows the daemon log path read-only and offers Reveal in Finder.

### 1.4 Attach (BYOB)

| Name                          | What it does                                                                | Kind        | Layer    | Proposed UI home                          | Gate  | Restart |
| ----------------------------- | --------------------------------------------------------------------------- | ----------- | -------- | ----------------------------------------- | ----- | ------- |
| `BROWX_ATTACH_CDP`            | Loopback CDP endpoint the default session attaches to; needs `byob-attach`. | widening    | env-only | Attach, endpoint field with a Test button | sheet | daemon  |
| `BROWX_ATTACH_CLAIM_EXISTING` | An attached session may claim a tab the person already had open.            | widening    | env-only | Attach, switch                            | sheet | daemon  |
| `BROWX_ATTACH_POOL_MAX`       | Leases per endpoint, default 8.                                             | operational | env-only | Attach, number field                      | none  | daemon  |
| `BROWX_ATTACH_LEASE_TTL_MS`   | Idle time before a lease may be reclaimed, default 5 minutes.               | operational | env-only | Attach, duration field                    | none  | daemon  |

### 1.5 Desktop apps

| Name                                                                                                                       | What it does                                                                | Kind                   | Layer           | Proposed UI home                                   | Gate                              | Restart |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------- | --------------- | -------------------------------------------------- | --------------------------------- | ------- |
| `BROWX_DESKTOP_APPS`                                                                                                       | Apps a desktop session may reach.                                           | widening               | env-only, +file | Desktop Apps, list editor (RFC 0020 section 5.3)   | sheet                             | daemon  |
| `BROWX_DESKTOP_APP`                                                                                                        | Default target, must be on the list.                                        | operational            | env-only, +file | Desktop Apps, default picker                       | none                              | daemon  |
| `BROWX_DESKTOP_AX_TREE_APPS`                                                                                               | Listed apps whose web accessibility tree a session turns on.                | widening               | env-only        | Desktop Apps, row switch (RFC 0020 section 10)     | owner                             | daemon  |
| `BROWX_DESKTOP_AX_ENHANCED_APPS`                                                                                           | Listed apps whose screen-reader accessibility mode a session turns on.      | widening               | env-only        | Desktop Apps, row switch                           | owner                             | daemon  |
| `BROWX_DESKTOP_QUIT_ON_CLOSE`                                                                                              | Closing a session quits an app it launched.                                 | operational            | env-only        | Desktop Apps, switch                               | none                              | daemon  |
| `BROWX_DESKTOP_HUMAN_IDLE_MS`                                                                                              | Input waits this long after the person's last input, default 1500, `0` off. | widening (toward 0)    | env-only        | Desktop Apps, Limits disclosure, number field      | sheet when lowered; owner for `0` | daemon  |
| `BROWX_DESKTOP_MAX_INPUTS_PER_SECOND`, `BROWX_DESKTOP_MAX_INPUTS`, `BROWX_DESKTOP_MAX_LAUNCHES`, `BROWX_DESKTOP_MAX_FOCUS` | Per-session rate limits, defaults 10, 5000, 20, 60.                         | widening (when raised) | env-only        | Desktop Apps, Limits disclosure, number field each | sheet when raised                 | daemon  |
| `BROWX_DESKTOP_MAX_NODES`, `BROWX_DESKTOP_MAX_SNAPSHOT_MS`                                                                 | Tree read ceilings, defaults 1500 nodes and 2000 ms.                        | operational            | env-only        | Desktop Apps, Limits disclosure, number field each | none                              | daemon  |

### 1.6 Phones

| Name                                                                                                             | What it does                                                        | Kind                   | Layer    | Proposed UI home                       | Gate                    | Restart |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------- | -------- | -------------------------------------- | ----------------------- | ------- |
| `BROWX_IOS_TARGET`                                                                                               | `simulator` or `device`.                                            | widening (`device`)    | env-only | Phones, iOS, target picker             | sheet                   | daemon  |
| `BROWX_IOS_DEVICE`                                                                                               | Simulator or allowlisted phone to use.                              | operational            | env-only | Phones, iOS, device picker             | none                    | daemon  |
| `BROWX_IOS_APP_ID`                                                                                               | App under test.                                                     | operational            | env-only | Phones, iOS, bundle id field           | none                    | daemon  |
| `BROWX_IOS_APP_PATH`                                                                                             | `.app` to install before launch.                                    | path                   | env-only | Phones, iOS, file picker               | none                    | daemon  |
| `BROWX_IOS_WDA_URL`                                                                                              | WebDriverAgent address.                                             | operational            | env-only | Phones, iOS, URL field                 | none                    | daemon  |
| `BROWX_IOS_DEVICE_ALLOWLIST`                                                                                     | Phones a `device` target may use.                                   | widening               | env-only | Phones, iOS, device list               | sheet                   | daemon  |
| `BROWX_IOS_DEVICE_APPS`                                                                                          | Apps a phone may launch, terminate, install without asking.         | widening               | env-only | Phones, iOS, app list                  | sheet                   | daemon  |
| `BROWX_IOS_DEVICE_URL_SCHEMES`                                                                                   | Deep link schemes `navigate` may open on a phone.                   | widening               | env-only | Phones, iOS, scheme list               | sheet                   | daemon  |
| `BROWX_IOS_DEVICE_MAX_INSTALLS`, `_MAX_LAUNCHES`, `_MAX_DEEP_LINKS`, `_MAX_INPUTS`, `_MAX_INPUTS_PER_SECOND`     | Per-session phone limits, defaults 5, 30, 20, 3000, 5.              | widening (when raised) | env-only | Phones, iOS, Limits disclosure         | sheet when raised       | daemon  |
| `BROWX_ANDROID_APP_SERIAL`                                                                                       | `adb` serial an `android-app` session leases.                       | operational            | env-only | Phones, Android, device picker         | none                    | daemon  |
| `BROWX_ANDROID_SERIAL`                                                                                           | Emulator or device serial for Android Chrome attach.                | operational            | env-only | Attach, Android section, device picker | none                    | daemon  |
| `BROWX_ANDROID_DEVICE_ALLOWLIST`                                                                                 | Physical devices allowed.                                           | widening               | env-only | Phones, Android, device list           | sheet                   | daemon  |
| `BROWX_ANDROID_DEVICE_APPS`                                                                                      | Packages allowed without confirmation.                              | widening               | env-only | Phones, Android, package list          | sheet                   | daemon  |
| `BROWX_ANDROID_APP_ID`                                                                                           | Package under test.                                                 | operational            | env-only | Phones, Android, package field         | none                    | daemon  |
| `BROWX_ANDROID_DEVICE_URL_SCHEMES`                                                                               | Deep link schemes allowed.                                          | widening               | env-only | Phones, Android, scheme list           | sheet                   | daemon  |
| `BROWX_ANDROID_DEVICE_MAX_INSTALLS`, `_MAX_LAUNCHES`, `_MAX_DEEP_LINKS`, `_MAX_INPUTS`, `_MAX_INPUTS_PER_SECOND` | Per-session device limits, defaults 5, 30, 20, 3000, 5.             | widening (when raised) | env-only | Phones, Android, Limits disclosure     | sheet when raised       | daemon  |
| `BROWX_ANDROID_WEBVIEW_APP`                                                                                      | Attach to an app's WebView in place of Chrome.                      | operational            | env-only | Attach, Android section, package field | none                    | daemon  |
| `BROWX_ANDROID_TARGET_ID`, `BROWX_ANDROID_TARGET_URL`                                                            | Attach to one existing Android tab by id or exact URL.              | widening               | env-only | Attach, Android section, field         | sheet                   | daemon  |
| `BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT`                                                                       | Android blind fill refuses unless the phone hides typed characters. | narrowing              | env-only | Credentials, switch                    | sheet (when turned off) | daemon  |

### 1.7 Credentials, captcha, native secrets

| Name                                                                                     | What it does                                       | Kind                      | Layer    | Proposed UI home                                    | Gate         | Restart |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------- | -------- | --------------------------------------------------- | ------------ | ------- |
| `BROWX_CREDENTIALS_PROVIDER`                                                             | Vault backend for `get_credential` and `get_totp`. | secret-adjacent, widening | env-only | Credentials, provider picker                        | owner        | daemon  |
| `BROWX_CREDENTIAL_ORIGINS`                                                               | Origins each vault account may be typed into.      | secret-adjacent, widening | env-only | Credentials, account to origins editor              | owner        | daemon  |
| `BROWX_OATHTOOL_BIN`, `BROWX_1PASSWORD_BIN`, `BROWX_BITWARDEN_BIN`, `BROWX_LASTPASS_BIN` | Executable the provider runs.                      | secret-adjacent, path     | env-only | Credentials, file picker per provider               | owner        | daemon  |
| `BROWX_CAPTCHA_PROVIDER`                                                                 | `2captcha` or `capmonster`.                        | secret-adjacent, widening | env-only | Credentials, Captcha section, picker                | owner        | daemon  |
| `BROWX_CAPTCHA_API_BASE`                                                                 | Provider endpoint; the challenge and key go there. | secret-adjacent           | env-only | Credentials, Captcha section, URL field             | owner        | daemon  |
| `BROWX_CAPTCHA_POLL_MS`, `BROWX_CAPTCHA_TIMEOUT_MS`                                      | Poll interval and overall timeout.                 | operational               | env-only | Credentials, Captcha section, number fields         | none         | daemon  |
| `BROWX_NATIVE_SECRET_NAMES`                                                              | Secret names a native `fill` may take as an alias. | secret-adjacent, widening | env-only | Credentials, Native secrets section, name list      | owner        | daemon  |
| `BROWX_OATHTOOL_SEEDS`                                                                   | TOTP seeds as values.                              | secret                    | env-only | Advanced, "set" or "not set" only (hard line H3)    | not settable | daemon  |
| `BROWX_CAPTCHA_API_KEY`                                                                  | Captcha provider key.                              | secret                    | env-only | Credentials, "set" or "not set" only (hard line H3) | not settable | daemon  |

### 1.8 Launcher-owned and trust inputs

| Name                                                                                 | What it does                                                                 | Kind            | Layer                    | Proposed UI home                                            | Gate         | Restart |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | --------------- | ------------------------ | ----------------------------------------------------------- | ------------ | ------- |
| `BROWX_SOCKET`                                                                       | The daemon's socket; the launcher chooses it.                                | path            | env-only (launcher sets) | Advanced, read-only (H2)                                    | not settable | daemon  |
| `BROWX_OPERATOR_SOCKET`, `BROWX_OPERATOR_TOKEN`                                      | Operator channel socket and shared secret; `run` sets both after its checks. | secret-adjacent | env-only (launcher sets) | Overview, channel status read-only (H1)                     | not settable | daemon  |
| `BROWX_DESKTOP_HELPER_SOCKET`                                                        | Override for the macOS helper socket path.                                   | path            | env-only                 | Advanced, read-only warning when set (H4)                   | not settable | daemon  |
| `BROWX_DESKTOP_HELPER_PATH`, `BROWX_DESKTOP_HELPER_DIR`, `BROWX_DESKTOP_HELPER_PIPE` | Linux and Windows helper binary, install directory, pipe overrides.          | path            | env-only                 | Not shown on macOS (H4)                                     | not settable | daemon  |
| `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER`                                           | The helper's own escape hatch admitting unsigned same-user peers.            | widening        | helper env only          | Advanced, read-only warning when the helper reports it (H4) | not settable | helper  |
| `BROWX_ANDROID_PINCH_DEX_PATH`                                                       | Helper DEX browxai pushes to a phone.                                        | path            | env-only                 | Advanced, read-only (H4)                                    | not settable | daemon  |

### 1.9 npm runtime and shell client

`BROWX_RUNTIME_CHANNEL`, `BROWX_RUNTIME_AUTO_UPDATE` and `BROWX_RUNTIME_DAEMON_RESTART` are settings of the npm runtime updater (RFC 0015), read from the environment or `<runtime>/runtime.json`. `BROWX_RUNTIME_DIR`, `BROWX_RUNTIME_VERSION` and `BROWX_RUNTIME_NODE` are set by the runtime launcher for its child. The app's daemon runs the bundled Node and `dist/cli.js` from the signed bundle and is updated by RFC 0022, so none of these apply to it. `BROWX_SESSION` is read by `browxai call`, a client of the socket. None get a UI home here; the registry lists them as `not-app` so the inventory test accounts for them.

### 1.10 Not settings

`BROWX_PAGE_STUB` is a constant name in `src/helper/browx-page.ts`. `BROWX_STYLE__`, `BROWX_ARTIFACT__`, `BROWX_RRWEB__`, `BROWX_PLAYER__` are placeholders in the replay player template. `BROWX_ATTACH_BIDI` is a reserved name only quoted in an error. `BROWX_VERSION` is a test override of the replay manifest version. `BROWX_DOCTOR_TARGET_PATH` is set by `browxai doctor` for its own PowerShell child. `BROWX_OATHTOOL_SEEDS_FILE` appears only in a comment and error hint and is not read by `src/` today. Wildcard comment tokens ending in `_*` (such as `BROWX_DESKTOP_*`) are stripped during inventory scanning, and dynamic `BROWX_*` name construction is forbidden.

---

## 2. Architecture

### 2.1 One settings file, version 2

The file stays `~/Library/Application Support/Browxai/daemon-settings.json`, outside every workspace, written only by the companion window through the RFC 0020 safe writer (W1 to W16). Version 2 keeps the four RFC 0020 keys at the top level with their meaning unchanged and adds one object:

```json
{
  "version": 2,
  "capabilities": ["read", "navigation", "action", "human", "native-desktop"],
  "desktopApps": ["company.thebrowser.Browser"],
  "axTreeApps": ["company.thebrowser.Browser"],
  "settings": {
    "desktop.humanIdleMs": 1500,
    "desktop.quitOnClose": true,
    "sites.allowedOrigins": ["https://*.example.com"],
    "attach.poolMax": 4
  }
}
```

- Keys under `settings` are registry ids (section 2.2), with typed JSON values: lists are arrays, numbers are numbers, switches are booleans. The launcher serialises each to its variable in the form the TS reader expects.
- A key absent from the file means "not set by the app": the inherited variable passes on, else the daemon's default applies.
- The launcher reads version 1 and version 2. The app reads both and writes version 2 on its first write, with the usual backup. A launcher from before this RFC refuses version 2 as `unsupportedVersion` and fails closed (default capabilities, no desktop app), the RFC 0020 Q4 rule. That is the downgrade cost and the release notes name it.
- Config-store keys with no env variable (`actionTimeoutMs`, `defaultDevice`, `defaultViewport`) are written to `config.json` `user` through the same writer RFC 0020 uses for the narrowing repair, re-read before write and touching only that key (W9). They are operational, and `set_config` can already change them; the row says so.

### 2.2 The registry

One data file, `src/settings/registry.json`, is the single description of every setting. Each entry:

| Field                                  | Meaning                                                                                                                                                                                                                                                                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                   | Stable key in the settings file, `area.name`.                                                                                                                                                                                                                                                                     |
| `env`                                  | The variable the launcher sets, or null for a store-only key.                                                                                                                                                                                                                                                     |
| `configKey`                            | The `config.json` key when the store also holds it.                                                                                                                                                                                                                                                               |
| `kind`                                 | One or more of section 1's kinds.                                                                                                                                                                                                                                                                                 |
| `type`                                 | `bool`, `int`, `enum`, `list`, `path`, `bundleIdList`, `originList`, `schemeList`, `nameList`, `url`, `map`.                                                                                                                                                                                                      |
| `validator`                            | Named rule, implemented once in TS and once in Swift, pinned by goldens. It accepts exactly what the TS reader accepts.                                                                                                                                                                                           |
| `default`                              | The value the daemon uses when unset, for display and reset.                                                                                                                                                                                                                                                      |
| `widens`                               | Direction: `add`, `remove`, `up`, `down`, `true`, `false`, `set`, `order:[...]`, or `none`.                                                                                                                                                                                                                       |
| `widensExceptions`                     | Item values that widen in the reverse direction of `widens` (not items that never widen). For example, `approvals.confirmRequired` has `widens: remove` and `widensExceptions: [native_device_app, native_desktop_app]`, so adding either hook widens (default refusal becomes a prompt) and removing it narrows. |
| `emptyWidens`                          | Boolean. When true, transitioning a non-empty list to empty widens because an empty list removes the restriction (for example, `sites.allowedOrigins`, where empty means any origin); transitioning from empty to non-empty narrows.                                                                              |
| `gate`                                 | `none`, `sheet` or `owner`, applied when a write moves the effective value in the `widens` direction.                                                                                                                                                                                                             |
| `ownerValues`                          | Specific values that upgrade a widening transition's gate to `owner` (such as `self-approval`, `off`, or `0`).                                                                                                                                                                                                    |
| `onInvalid`                            | `fail-closed`, `ignore`, or `strictest`.                                                                                                                                                                                                                                                                          |
| `restart`                              | `daemon` or `session`.                                                                                                                                                                                                                                                                                            |
| `pane`, `control`, `title`, `keywords` | UI placement and search terms.                                                                                                                                                                                                                                                                                    |
| `export`                               | False for every secret-adjacent key.                                                                                                                                                                                                                                                                              |
| `status`                               | `settable`, `hard-line` (with `reason` and `showReadOnly`), `not-app`, or `not-a-setting`.                                                                                                                                                                                                                        |

The Swift side never hand-copies it. `scripts/gen-settings-registry.mjs` writes `macos/launcher/status-settings-registry.generated.swift` from the JSON, and a TS test regenerates it in memory and fails when the checked-in file differs. CI cannot build Swift, but it can compare text, so the launcher's and the pane's view of the registry cannot drift without a red CI run. The TS daemon does not read the registry at run time; its readers stay where they are. The tests in section 7 hold the registry to those readers.

### 2.3 The handoff

`daemonSettingsHandoff` becomes registry-driven. For each settable entry with an `env` name:

1. **File sets the key.** The serialised value replaces the inherited variable (RFC 0020 Q3). The file is the visible control, and a hidden `launchctl setenv` beating it is how the RFC 0020 incident happened.
2. **File leaves the key out.** The inherited variable passes on unchanged. The pane shows it with source "launch environment".
3. **Hard-line and launcher-owned entries.** The file may not name them; the parser refuses with `hard-line-key` and the whole file fails closed. The launcher keeps its own handling of `BROWX_SOCKET` and the operator channel unchanged.

### 2.4 Invalid files and invalid values

- **The file as a whole** (not JSON, not an object, unknown version, unknown key, a hard-line key, unreadable): fail closed. Every posture-widening entry is cleared regardless of status (so a widening variable never survives from the inherited environment even if its status is not `settable`) whenever its inherited value is strictly wider than the registry default or unparseable/invalid, while inherited values proven equal-or-stricter than the registry default (such as stricter `BROWX_CONFIRM_REQUIRED`, tighter `up` caps, higher `down` thresholds like `BROWX_DESKTOP_HUMAN_IDLE_MS`, `BROWX_CHROMIUM_SANDBOX=on`, origin allow/block restrictions, and `BROWX_DESKTOP_PERMABAN`) are preserved so a broken file can never loosen operator-configured restrictions. `BROWX_CAPABILITIES` gets the default set, `BROWX_DESKTOP_APP` and `BROWX_DESKTOP_APPS_SOURCE` are cleared, and operational entries fall back to inherited or default. This generalises today's rule, which clears the desktop variables and resets the capability set.
- **Settings seal (`browxai-desktop-lists-seal-v4`, RFC 0025 section 2.3):** the login-keychain HMAC-SHA-256 seal covers `desktopListsGeneration`, `desktopAlwaysAllow` (including signer `teamId`), `desktopPermaban`, `desktopApp`, `axTreeApps`, and the full normalized `settings` map (leaving only top-level `capabilities` temporarily unsealed per RFC 0025). When the seal is missing, malformed, mismatched, or stale, the launcher drops file desktop allows and every widening, secret-adjacent, fail-closed, or gated `settings.*` entry while keeping bans, purely operational entries, and strictest narrowing values. A locked or unreadable login keychain blocks every sealed settings write (narrowing writes included) as an accepted fail-closed invariant, because advancing the monotonic generation counter and re-sealing the file requires live keychain access.
- **One value, `fail-closed` entry** (every widening entry): the whole file fails closed, as `default-not-listed` and `ax-tree-app-not-listed` do today. Dropping one bad entry would start a daemon the pane did not describe.
- **One value, `ignore` entry** (operational and plain path entries): that key is ignored, the inherited value or default applies, the launcher logs `setting-ignored <id> <code>` with no value, and the pane shows a notice on the row.
- **One value, `strictest` entry** (narrowing entries such as `credentials.requireMaskedInput`): an invalid value is treated as its strict setting.

Every refusal code is stable and names the id, never the value, so the log and a diagnostics copy carry no origin, path or app name.

### 2.5 What the daemon actually runs with

`get_config` reports store keys only, and RFC 0020 section 10.5 keeps it that way for desktop settings. So the launcher records the handoff: at each daemon start it writes `daemon-effective.json` beside the settings file, through the W1 to W4 writer, at 0600, including its own PID (preserved across `execve`). Per registry id it holds the source (`file`, `launch-environment`, `default`, `fail-closed`), the serialised value for non-secret-adjacent entries (with userinfo, query, and fragment stripped from URL and origin values, and default-deny redaction on any invalid value), and only `set: true|false` for secret-adjacent and secret entries. The daemon never reads this file and no tool resolves to it. `daemon-effective.json` is informational only and is never an enforcement input; a same-user attacker can influence it, so the launcher replaces any planted file or link atomically via `rename(2)` on start and the window flags a record whose PID does not match the running daemon. The Advanced pane reads it, plus `get_config` for store keys, to show effective values (section 5.5). The Approvals and Sites panes also resolve inherited environment values from a fresh PID-matched `daemon-effective.json` record before falling back to the app process environment; the Capabilities pane still uses the app-process fallback and should be aligned in a follow-up.

### 2.6 Owner authentication for widening

RFC 0020 computes the need for authentication from the write: `humanGateCapabilitiesTurnedOn` and the section 10.3 tree rule. This RFC generalises both into one pure function over the registry:

- For every id whose effective value differs between the file the pane read and the file it will write, compare in the entry's `widens` direction. A list entry with `widens: add` widens when the new list holds an item the old did not; `remove` the reverse; items named in `widensExceptions` widen in the reverse direction of `widens` (for example, adding `native_device_app` or `native_desktop_app` to `approvals.confirmRequired` widens, while removing them narrows); when `emptyWidens` is true, transitioning a non-empty list to empty widens (while transitioning from empty to non-empty narrows); `up`, `down` and `order` compare values; booleans compare to the widening value.
- The write's gate is the strongest gate among the ids that widen. `owner` means the sheet, then `LAContext` `.deviceOwnerAuthentication`, then the write; a cancelled, failed or unavailable authentication writes nothing and says "Nothing was changed."
- One authentication covers one Apply. The reason macOS shows names up to three settings and a count: "change Approvals, Sites and 2 more settings in its settings file".
- The pane never copies an inherited value into the file without the gate the copy would need (section 6).
- A reset (section 5.3) is a write like any other. Resetting `sites.blockedOrigins` to its empty default removes entries, and resetting a non-empty `sites.allowedOrigins` to its empty default removes the allowlist restriction (`emptyWidens: true`, allowing any origin); both widen and show the sheet.
- **Launch-environment pass-through residual (accepted):** Removing a key from the settings file compares against the registry default, because the gate evaluates the settings file diff alone. When the launch environment sets a wider value for that key, removing the key exposes the inherited launch-environment value (for example, resetting `desktop.maxInputs` from a file value of `5000` while `BROWX_DESKTOP_MAX_INPUTS=1000000` is inherited, or removing `browser.disableWebSecurity` while `BROWX_DISABLE_WEB_SECURITY=1` is inherited: the file diff compares to the registry default and yields gate `none`, while the daemon runs with the inherited environment value). This is an accepted residual: it is the documented section 2.3 pass-through of an operator-set value, and only same-user code can set the launch environment (RFC 0020 T5). The pane still warns on reset when an inherited value exists ("Reset (the launch environment value applies)", section 5.3).

What authentication protects is the click in the window, together with the `desktop-app-self` refusal (RFC 0020 T4). A same-user process that writes the file directly does not pass through it, the RFC 0020 T5 case. A signed file whose key needs user presence was considered and left out: the login agent starts with no person present, so it could not verify the signature without a prompt, and a same-user process can still ask the person.

---

## 3. Hard lines

These do not become settable from the window under this mandate.

| #   | What                                                                                                                                                                                                                                                                                                                                                       | Why                                                                                                                                                                                                        | Shown read-only                                                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| H1  | `BROWX_OPERATOR_SOCKET`, `BROWX_OPERATOR_TOKEN`, `operator-channel`, `live-view`                                                                                                                                                                                                                                                                           | `run` derives them from the signed app's own socket and token file after its checks. A file value would let a same-user write point the daemon's approvals at another listener, and the token is a secret. | Channel state and its reason code on Overview; never the token |
| H2  | `BROWX_SOCKET`                                                                                                                                                                                                                                                                                                                                             | The launcher chooses the socket and the MCP Clients pane's bridge entries depend on it.                                                                                                                    | Path in Advanced                                               |
| H3  | Secret values: `BROWX_CAPTCHA_API_KEY`, `BROWX_OATHTOOL_SEEDS`, any future token                                                                                                                                                                                                                                                                           | A plain JSON file in Application Support is no place for a secret, the safe writer keeps backups, and an export would carry it.                                                                            | "set" or "not set" from the effective record                   |
| H4  | Helper and signing trust inputs: `BROWX_DESKTOP_HELPER_SOCKET`, `_PATH`, `_DIR`, `_PIPE`, `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER`, `BROWX_ANDROID_PINCH_DEX_PATH`, and the code-level pins (the helper peer signing identifiers in `peer-auth.swift`, the RFC 0016 D20 helper pins, the RFC 0018 DEX pin, the RFC 0022 designated requirement and team) | Each decides which code browxai trusts to act on the desktop or a phone. They are development and CI overrides or constants in signed code. A window switch would turn a trust anchor into a preference.   | A warning row in Advanced when any override is set             |
| H5  | `BROWX_CONFIG_READONLY`                                                                                                                                                                                                                                                                                                                                    | It is the deployment's lock on the config store and on `approve_actions`. Whoever deploys browxai sets it; a switch in the same window it locks would make the lock optional.                              | Advanced row and a banner on panes that write `config.json`    |
| H6  | Any setting that lets an agent change its own posture or approvals: a registry key, `set_config` key or tool that writes the settings file, a standing pre-approval list in the file, a "let agents change settings" switch                                                                                                                                | An agent with such a path widens itself. Approvals stay per request through the confirm hooks and the operator channel; the file holds posture, never a decision about one action.                         | Not applicable                                                 |
| H7  | npm runtime updater settings and internal variables (section 1.9, 1.10)                                                                                                                                                                                                                                                                                    | They do not apply to the app's daemon, or browxai sets them for its own children.                                                                                                                          | Not shown                                                      |

---

## 4. Agent self-service refusal

No tool path writes the app's settings file or its effective record.

- **No MCP tool.** No tool takes the file's path or names a registry id. `set_config` gains no key: the registry's env-only entries stay out of `ConfigLayer`, as RFC 0016 section 2.2 and the threat model require for the desktop and phone lists. Store keys the pane writes to `config.json` are the operational three, which `set_config` can already change.
- **No path resolution.** Workspace path tools resolve under `BROWX_WORKSPACE`. The Storage pane refuses a workspace that is the home directory, a parent of `~/Library/Application Support/Browxai`, or inside it, so the file cannot fall inside a workspace (T2).
- **No window input.** `desktop-app-self` refuses a `macos-app` session on Browxai and its helper (RFC 0020 T4).
- **No daemon reader.** `src/` never opens the settings file or the effective record. A fitness test fails when any `src/` file names either file.
- **Shell.** `browxai call` reaches the same tools as MCP and gains nothing. A coding agent with a shell, running as the person, can edit the file; that is RFC 0020 T5, outside the boundary, and the Advanced pane shows the file's modification time and whether the last write came from the window.

---

## 5. Settings UI

### 5.1 Sidebar

Panes, in order. Existing panes keep their content; new panes are pure models next to `status-companion-model.swift`, covered by the Swift self-check.

1. **Overview** (existing). Adds the operator channel state (H1) and a pending-changes line.
2. **Permissions** (existing).
3. **Capabilities** (existing, RFC 0020). The desktop apps editor moves to its own pane; the capability rows stay.
4. **Desktop Apps** (new, from RFC 0020 section 5.3 and 10). List, default, web accessibility tree switch per row, quit on close, Limits disclosure.
5. **Approvals** (new). One switch per confirm hook, with the hook's description and what turning it off lets through.
6. **Sites** (new). Allowed and blocked origins, extra schemes.
7. **Browser** (new). Engine, channels, headless, sandbox, web security, test attributes, overlay selectors, timeout, device and viewport, automation switch.
8. **Attach** (new). CDP endpoint, claim existing, pool and lease, Android attach targets.
9. **Phones** (new). iOS and Android sections, Limits disclosures.
10. **Credentials** (new). Vault provider, origins, provider binaries, captcha, native secret names, masked input. Secret values show "set" or "not set" only.
11. **Storage** (new). Workspace, default profile, extensions directory.
12. **Diagnostics** (new). Retention, log path.
13. **Tools** (new). Tool list, profile, plugins, extract strict.
14. **MCP Clients** (existing).
15. **Settings** (existing). Updates (RFC 0022), General.
16. **Advanced** (new, section 5.5).

A pane whose every row needs a capability that is off shows the rows with a line naming the capability and a button to Capabilities.

### 5.2 Search

A search field at the top of the sidebar matches registry `title`, `keywords` and `env` (so `BROWX_DESKTOP_HUMAN_IDLE_MS` finds the idle field). Results list the pane and title; choosing one opens the pane and highlights the row. The index is built from the generated registry, so a new setting is searchable with no UI change.

### 5.3 Rows and reset

Each row shows the control, the source of its effective value ("Browxai settings", "launch environment", "default", "saved config"), and a pending marker when the file differs from what the daemon started with. A row menu offers "Reset to default", which removes the key from the file. When an inherited value exists, the menu says "Reset (the launch environment value applies)". Resets go through section 2.6.

### 5.4 Apply

Edits collect into a pending set. An Apply bar names the count. Apply opens one sheet that lists every change with its old and new value, the risk copy of each widening entry, the restart, and the open session count from `list_sessions`. Owner authentication follows when any change needs it. The write is one file write; the restart is one `performDaemonRestart()`. A change whose `restart` is `session` applies without the restart and the sheet says so. Discard drops the pending set.

### 5.5 Advanced

A table of every registry entry with `status` `settable` or `hard-line` and `showReadOnly`: title, env name, effective value, source (`settings file`, `launch environment`, `default`, `saved config (user)`, `saved config (project)`, `launcher`, `fail-closed`), and pending state. Secret-adjacent values show "set" or "not set". The header shows the settings file path, its version, its last write, and the handoff result of the last daemon start (applied, or fail-closed with its code). The Advanced pane is informational only: a same-user attacker can influence it, and neither the pane nor `daemon-effective.json` is ever an enforcement input.

Import and export sit here. Export writes the settings file's non-secret-adjacent keys as a version 2 file through a save panel; secret-adjacent keys are left out and the panel says which. Import reads a file, refuses secret-adjacent and hard-line keys, and opens the Apply sheet with the diff, so every gate applies. Both actions are disabled while `BROWX_CONFIG_READONLY` is inherited, with that reason.

---

## 6. Migration

A person with values in the launch environment today (`launchctl setenv`, a shell profile that starts the app, an MDM profile):

- **Nothing changes on update.** A key the file does not set passes through, so every inherited value keeps working. A version 1 file keeps working.
- **The window shows them.** Each row with an inherited value shows "launch environment" as its source, and Overview shows one line: "4 settings come from the launch environment."
- **Adopt.** A row action and an "Adopt all" button in Advanced copy inherited values into the file. Adoption is a write like any other: the gate is computed against the file as it stands, so adopting an inherited `BROWX_CONFIRM_REQUIRED` that removes a hook needs owner authentication. Secret values and hard-line keys are never adopted. After adoption the row shows the `launchctl unsetenv` command for the variable, for the person to run; the app runs nothing outside its own files.
- **Invalid inherited values.** An inherited value the registry validator refuses is shown with the refusal code and is not adopted. The daemon's own reader still decides at start, as today.
- **Stdio servers.** A client entry with its own `env` is unaffected, as in RFC 0020; the MCP Clients pane already offers bridge entries.
- **npm installs.** No change. The environment and `config.json` stay the interface outside the app.

---

## 7. Test plan

- **Inventory fitness test** (TS, CI). Scans `src/`, `macos/`, `helpers/`, and `scripts/` for `BROWX_[A-Z0-9_]+` outside tests (stripping `_*` wildcard comment tokens) and fails when a match is not a registry `env` name, an alias listed under it, or a `not-a-setting` entry, or when any scanned source constructs a `BROWX_*` name dynamically. A new variable cannot land without a registry decision.
- **Registry parity** (TS, CI). Regenerates `status-settings-registry.generated.swift` and compares it with the checked-in file. Checks every store key in `ConfigLayer` appears once, every `envLayer()` variable carries its `configKey`, and the `widens` direction of each policy key matches `config-ceiling.ts` (for example `confirmRequired` widens on `remove` except the `STRICTER_WHEN_ABSENT` hooks).
- **Validator goldens.** `test/fixtures/app-settings/daemon-settings-v2.json`: per registry type, accepted and refused values with the expected code and `onInvalid` outcome; whole-file cases (version 1 read as 2, unknown key, hard-line key, unknown version). The TS test feeds each accepted value, serialised, to the real TS reader (`desktopAppsFrom`, `resolveRetentionDays`, `attachPoolMax`, the origin and scheme parsers and so on) and expects acceptance, and each refused value and expects the reader to refuse or the registry to mark it `strictest`. The Swift self-check runs the same file through the Swift parser.
- **Handoff goldens.** Pairs of file and inherited environment with the expected daemon environment, including fail-closed clearing of inherited widening values. Swift self-check only; the TS test checks each expected environment parses in the TS readers.
- **Gate goldens.** Before and after files with the expected gate. Swift self-check, plus a TS test that the expected gate matches the registry direction.
- **Self-service fitness test** (TS, CI). No `src/` file names `daemon-settings.json` or `daemon-effective.json`; no registry entry with `status: settable` has a `configKey` outside the three store-only operational keys and the `envLayer()` keys; no tool name or schema mentions a registry id.
- **Pure pane models** (Swift self-check). Rows and sources, search ranking, reset wording with and without an inherited value, Apply sheet contents, batched authentication, Advanced redaction, export omission, import refusals, adopt gating, the workspace path refusals.
- **Manual on a Mac.** New items in `docs/ai-context/testing/macos-manual-checks.md` per slice, with the companion window screenshots in the PR.

---

## 8. Slices

Smallest first. CI covers TS tests, the generated-file comparison and static checks; it builds no Swift, so every Swift slice also runs the local self-check and a manual pass and says so.

| Slice | Scope                                                                                                                                                                                                                                                                                             | Depends on           |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| S1    | The web accessibility tree switch: RFC 0020 slices S6 to S8 as designed, on the version 1 file.                                                                                                                                                                                                   | RFC 0021 S6 (merged) |
| S2    | Registry JSON with every inventory row, the generator, the generated Swift file, the inventory and parity tests. No behaviour change.                                                                                                                                                             | none                 |
| S3    | Version 2 parser and registry-driven handoff in the launcher, the `onInvalid` rules, version 1 compatibility, validator and handoff goldens.                                                                                                                                                      | S2                   |
| S4    | The gate function of section 2.6 and its goldens, replacing `humanGateCapabilitiesTurnedOn` and the tree rule.                                                                                                                                                                                    | S3                   |
| S5    | Desktop Apps pane: move the editor out of Capabilities, add quit on close, idle pause, the four rate limits and two tree ceilings.                                                                                                                                                                | S1, S4               |
| S6    | Effective record written by the launcher, the Advanced pane read-only, hard-line rows.                                                                                                                                                                                                            | S3                   |
| S7    | Approvals and Sites panes.                                                                                                                                                                                                                                                                        | S4                   |
| S8    | Sidebar search, per-row reset, the Apply bar and batched sheet.                                                                                                                                                                                                                                   | S5, S6               |
| S9    | Browser and Tools panes, and the `config.json` writer for the three store-only keys.                                                                                                                                                                                                              | S8                   |
| S10   | Attach and Phones panes.                                                                                                                                                                                                                                                                          | S8                   |
| S11   | Storage and Diagnostics panes, with the workspace refusals.                                                                                                                                                                                                                                       | S8                   |
| S12   | Credentials pane; `credentials` and `native-secrets` move out of the needs-setup tier once their settings exist in the file. `captcha` stays needs-setup while its key is a hard line.                                                                                                            | S8                   |
| S13   | Migration: inherited value display, Adopt, `launchctl unsetenv` hint.                                                                                                                                                                                                                             | S6, S8               |
| S14   | Import and export.                                                                                                                                                                                                                                                                                | S13                  |
| S15   | Docs: threat-model rows (`SP1` to `SP4` in `docs/threat-model.md`), unrun manual checklist item 32 (`docs/ai-context/testing/macos-manual-checks.md`), and `CHANGELOG.md` are synced; app guide update and live Mac verification remain open pending Swift UI wiring for S8, S10, and S12 to S14. | S14                  |

---

## 9. Open questions, defaults taken

| #   | Question                                                                 | Default taken                                                                                                               |
| --- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Q1  | Does the file beat an inherited value for every key?                     | Yes, the RFC 0020 Q3 rule. Hard-line keys are never in the file, so H5 keeps an inherited `BROWX_CONFIG_READONLY` in force. |
| Q2  | Secret values in the Keychain, handed to the daemon by the launcher?     | Not in this RFC. H3 holds; a later RFC can add a Keychain-backed secret store with its own threat model.                    |
| Q3  | Same file name with version 2, or a new file?                            | Same file. One place for the person and one writer.                                                                         |
| Q4  | Unknown key in a version 2 file: fail closed or ignore?                  | Fail closed, as version 1 does. A newer app's file read by an older launcher starts safe.                                   |
| Q5  | Store-only keys: write `config.json` or add variables?                   | Write `config.json` `user`. They are operational and already agent-settable.                                                |
| Q6  | Should the workspace path be settable?                                   | Yes, owner-authenticated, with the refusals of section 4.                                                                   |
| Q7  | Registry as generated Swift or a bundle resource read at start?          | Generated Swift with a CI text comparison. The launcher does not depend on a resource lookup to start.                      |
| Q8  | Should an inherited `BROWX_CONFIG_READONLY` also lock the settings file? | No. It keeps its meaning for the config store; the window shows a banner, and import and export are disabled.               |
| Q9  | Restart per change or per Apply?                                         | Per Apply, one restart for the batch.                                                                                       |
| Q10 | `BROWX_DESKTOP_BACKGROUND_AX` from RFC 0021?                             | A registry row with gate `owner` when RFC 0021 builds the variable.                                                         |
| Q11 | A logging level setting?                                                 | None today. Diagnostics shows the log path. A level setting would be an operational registry row.                           |
| Q12 | Windows and Linux settings UI?                                           | Out of scope. The registry is platform-neutral, so another app can reuse it.                                                |

---

## Unverified

- That every TS reader's accept and refuse set can be expressed by a small set of named validators. S2 lists them; a reader that needs its own validator gets one.
- That `launchctl setenv` values reach the SMAppService login agent (carried from RFC 0020).
- The open session count from `list_sessions` within the Apply sheet's deadline (carried from RFC 0020).

## Non-goals

- A config-store key for any env-only setting.
- Any change to the ceiling rules in `config-ceiling.ts`.
- Secrets stored by the app.
- A settings UI outside macOS.

## References

- `src/util/config-store.ts`, `src/util/config-ceiling.ts`, `src/util/capabilities.ts`, `src/util/workspace.ts`, `src/util/logging.ts`, `src/util/diagnostics.ts`
- `src/engine/adapters/desktop/desktop-config.ts`, `desktop-limits.ts`, `desktop-budget.ts`, `helper-pins.ts`, `helper-layout.ts`
- `src/engine/adapters/ios/device-settings.ts`, `src/engine/adapters/android-app/device-settings.ts`, `src/session/attach-pool.ts`, `src/session/byob-attach.ts`
- `src/util/credentials-providers.ts`, `src/page/solve-captcha.ts`, `src/policy/navigation-scheme.ts`, `src/helper/operator-protocol.ts`, `src/cli/runtime-settings.ts`
- `macos/launcher/main.swift`, `status-capability-model.swift`, `status-daemon-env-model.swift`, `status-operator-handoff-model.swift`, `status-companion-model.swift`, `status-companion.swift`, `macos/desktop-helper/peer-auth.swift`
- `test/architecture/app-settings-golden.test.ts`, `test/fixtures/app-settings/`
- `docs/tool-reference.md` environment tables, `docs/threat-model.md`
