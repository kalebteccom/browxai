# Changelog

All notable changes to browxai are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and browxai adheres to
[semantic versioning](https://semver.org/), see the
[Stability & semver](docs/tool-reference.md#stability-and-semver) policy for what "the stable
surface" covers.

## Unreleased

### Changed

- Native refs without a testID: a ref is stale when its control was renamed, and when an element with the same role and name came or went. It refuses while several elements share its role and name. An `ios-app` ref to an element with a label of its own now follows it to a new place. Take a new `snapshot`. Not tried on a simulator or a phone.
- On `android-app` and desktop engines a ref to a text field whose text changed is stale once the number of text fields changed too. On all native engines this also holds for a text field without a name or testID.
- Desktop refs whose identifier several elements share are told apart by role, name and position, and refuse with `stale-element` when that no longer fits.
- `grant_permissions` without an `origin` covers the origin of the current page, as documented, and a new grant for an origin replaces the earlier one.
- `canvas_capture` returns `no-canvas` when the given `ref` or `selector` names no canvas.
- On an attached session `set_locale` and `seed_random` cover the session's own tab and the popups it opened, before or after the call. Other tabs keep their own values.
- `device_boot` starts the emulator on a port it picks from 5554 to 5584, and refuses with `native-boot-failed` when none is free. Calls that run at once in one server each return their own emulator. Not tried on a device.
- Windows app: a machine without a TPM can use the DPAPI fallback also when its crypto provider only reports that the device is not ready. TPM Base Services has to confirm that there is no TPM, and a settings seal made with a TPM stays refused. Not tried on such a machine.
- The descriptions of `set_locale` and `sw_intercept_fetch` say what each one covers: `set_locale` leaves `Accept-Language` as it is, and `sw_intercept_fetch` answers requests the page makes that no service worker answers.
- Desktop `select` refuses more than one value.
- `linux-app`: password fields of Qt and GTK 4 apps show as `<secure>` and refuse `fill` and typing. On X11 a click where another app's popup covers the target refuses, `scroll` sends one wheel notch per 120 px, and letters refuse while Caps Lock is on.
- `windows-app`: a chord whose character the keyboard layout can't give without another modifier refuses with `desktop-key-invalid` and names the modifier.
- Pipe and socket peers on Windows may hold a filtered token when browxai's own token is filtered too, as on an administrator account under UAC. Tokens with restricting SIDs are refused.
- Codex and JSON client entries: `doctor --fix` keeps every other setting of the `browxai` entry.
- The Browxai Windows app's logon task has no time limit. Turn Start at logon off and on once to update an existing task.

### Fixed

- `text_search` finds plain text, such as the words of a paragraph, on Chromium. Before, it dropped a match whose text had no accessible element of its own as not visible.
- `text_search` counts a heading or button and the same text inside it once. When a registered secret spans several text nodes, it leaves plain text out and says so in `warnings`, as `snapshot` does.
- On Chromium a ref or `find` hint for an image without a testID finds the image. Before, it looked for a role name that Playwright does not know and matched nothing. Exported Playwright scripts, compiled flows and `browxai run` use the same name.
- `browxai serve` converts the input schema of each tool once. Before, every `tools/list` converted all of them again, and the daemon answered no other call meanwhile.
- Windows app: the tray shows when a desktop helper that the service started is running, with its Stop control. Stop ends all of them, and each one can first release a mouse button it holds. A desktop session opened later starts a helper again. Stopping the service ends its helpers the same way. Not tried on Windows.
- Windows app: a service start that was cancelled no longer shows as a failure in the setup wizard and Health.
- Windows app: when writing the settings seal fails part way, the earlier seal stays readable.
- `linux-app` and `windows-app`: the desktop helper releases the mouse buttons it holds when its connection ends. On Windows it keeps track of more than one held button.
- `macos-app`: a mouse button the helper holds is released in place when its `up` is refused. Not tried on a live Mac.
- Desktop engines on Linux and Windows leave the helper's own input out of the human pause, so `drag`, chord sequences and click-then-type work with the pause on. `mouse_up` reaches the helper for a button the session holds. When a check refuses that release, the Linux and Windows helpers let the button go where the pointer is.
- `linux-app` on Wayland waits for the desktop portal's consent dialog, and the answer to it does not count as use of the desktop. A refusal part way through typing says how much was typed.
- `windows-app` works in physical pixels at any display scale, sends the character `press` names in its case, and returns the root with `truncated` for a slow window.
- `find` on native engines returns hints that work as selectors, also for names with quotes or line breaks, and gives each of several equal elements its own box.
- Desktop key chords accept `Control++` and `" "`.
- `device_boot` fails at once when the emulator process fails. Multi-line typing on an Android phone checks the foreground app before each line. `grant_permissions` with `reset` covers only what the current app was granted.
- `desktop_app_launch` uses the live allow and block lists.
- CSS coverage names its style sheets on a page that was already loaded and on later runs. `perf_audit` reports layout thrashing and late fonts, and leaves a running `coverage_start` alone.
- `class X extends Worker` keeps its methods, and binary worker messages are recorded as a type and size.
- `ws_intercept` and `ws_unintercept` reach iframes that are already loaded. `shadow_trees` finds closed roots inside open ones. `device_requests` lists picker requests only. Parallel `heap_snapshot` calls on one session run one after the other.
- Browxai for Windows: the service connects to the app for approvals through its helper and can reconnect; Start and Stop run one at a time; a file replacement that Windows stops half way is completed or undone; prompts follow the chosen language; Health shows a stopped service; a blocked app is never kept as the default; paths with a trailing separator, multi-line Codex arrays and shortcuts with accented names are read.
- Browxai for Windows: a cancelled or failed seal signature leaves the saved settings readable.
- Approval prompt text with an unpaired surrogate is sent with a replacement character.
- Excalidraw plugin: `add_element` fills in the fields the app expects. Tldraw plugin: `delete_shape` reports a shape that is unknown or was not deleted.

## [0.38.1] - 2027-01-02

The first published release of these changes. The `v0.38.0` tag was never published.

**Upgrading from 0.37.0.** On macOS, update the app along with the package, because the desktop helper changed. Remove `target` from `find` steps in flow files. Approve `byob_action` for `caches_get` in an attached session. On macOS and Linux, the server starts only on a `config.json` that its own user or root owns. A server running as root also accepts one owned by the workspace folder's owner.

**Upgrading: approvals need a channel.** When an MCP client starts browxai without `operator-channel` and stderr is not a terminal, an action that needs approval is refused at once. It used to wait for an answer typed in DevTools. Turn on `operator-channel`. For `byob_action` you can also turn on `self-approval` and call `approve_actions`, or remove the hook from `BROWX_CONFIRM_REQUIRED`.

**Upgrading: runtime updates need an HTTPS registry.** `browxai runtime install` and `update` accept a version only when the registry gives `https:` URLs for its tarball and its attestations. With an `http:` registry or mirror in your npm config, the version is held as `verification failed`. Point npm at an `https:` registry, then run `browxai runtime update --version X.Y.Z` to release the hold.

**Upgrading: at-rest key files on Windows.** `BROWX_AT_REST_KEY_FILE` and every `BROWX_AT_REST_OLD_KEY_FILES` entry must grant access only to your account, Administrators and SYSTEM, in a directory no other account can write. Until then, encrypted files are neither read nor written. For each key file, run this in Command Prompt, and move the key if another account can write to its directory: `icacls <key file> /inheritance:r /grant:r "%USERDOMAIN%\%USERNAME%:F"`.

**Upgrading: HAR files hold less.** More API key, token and client secret headers are written with an empty value, and so are entries with those names in the HAR's parsed query and form lists. The URL and the body text keep such a value unless it is a registered secret or has a known token format, so check a file before you share it. Known token formats become `[REDACTED:<kind>]`, and a username or password in a URL is removed. Replaying such a file serves responses without those header values. HAR files written by 0.37.0 or older are not changed, so record them again before you share them.

**Upgrading: plugin pins.** Pins in `plugins-lock.json` are rewritten at the next server start when they match, with nothing to accept. After a downgrade to 0.37.0 or older, run `browxai plugin sync --accept-changed` with the older version. A plugin accepted with that flag loses its registry integrity and `kalebtec` tier until you remove it and install it again.

### Added

- `watch_start`, `watch_read` and `watch_stop` keep a DOM watch on a page between calls, for chats and live dashboards. `watch_start` takes a CSS selector and the event kinds to record, `watch_read` returns the events after a cursor and can wait up to 30 s for the next one, and `watch_stop` ends one watch or all of them. A watch survives navigation within its starting origin. They need the `read` capability and a Chromium engine.

### Changed

- The pin in `plugins-lock.json` covers every file of the installed plugin and records its format in `pinVersion`. A pin from an older browxai is checked the way it was written. When it matches, the next server start or `browxai plugin sync` rewrites it and keeps the plugin's source, integrity and trust tier, with nothing to accept. After a downgrade, the older browxai reads the new pin as a mismatch and needs `browxai plugin sync --accept-changed`.
- A plugin whose changed contents were accepted with `--accept-changed` has no registry integrity and no `kalebtec` tier. Remove it and install it again to get both back.
- The registry integrity of a plugin is recorded when the package manager fetched its files in the same run. `browxai plugin sync` after `plugins-lock.json` was deleted pins installed plugins without it, and says so. Remove the plugin and install it again to record it. With pnpm, removing a plugin also deletes the copy pnpm kept in `.pnpm`, unless another installed package depends on it.
- The server refuses to start on a `config.json` owned by another user. Root may own it, and a server that runs as root also reads one owned by the owner of the workspace folder.
- An Electron app that replaced its user agent attaches as `engine: "electron"` when the call names that engine and the operator set `BROWX_ATTACH_CLAIM_EXISTING=1`. Without the setting, the session attaches as `chromium` and opens its own tab.
- On Windows, at-rest key files and their directories are checked by NTFS ACL, as file modes are on macOS and Linux.
- Updated the header names and value formats that HAR files, replay recordings and tool results mask. The tool reference lists them under HAR record / replay.
- `browxai runtime` reads the staged `package-lock.json` and the signature of the provenance attestation when it checks a version, and needs `https:` URLs for the tarball and the attestations.
- Tool arguments have size limits, and a call over one is refused. `await_human` takes a `prompt` of up to 4000 characters and up to 256 `choices` of up to 500 characters each, which had no limit before.
- A plugin whose `register()` takes longer than 15 s does not load, and neither does one with a namespace over 64 characters.
- `@browxai/plugin-figma`, `@browxai/plugin-tldraw`, `@browxai/plugin-excalidraw` and `@browxai/plugin-example` are 0.1.3. The three canvas plugins refuse numbers that are not finite, and return `eval-failed` with the reason when the page check fails, where they used to return the not-loaded code. The manifests no longer carry a `trust` field, which the host works out itself.
- `linux-app`: the helper's socket directory is removed when the server process exits.
- `macos-app`: a chord whose character the current keyboard layout can't give without an added modifier refuses with `desktop-key-invalid`. On a French layout that can include `Meta+1`.
- The points that `double_click` and `drag` return on a desktop engine are in the unit and origin of `coords`: relative to the window, and pixels of its full-resolution screenshot on `macos-app`. They were screen positions.
- `linux-app`: connecting to a D-Bus peer is limited to 10 s and each call to 5 s. An unanswered call ends the operation with a refusal, where the helper used to wait without limit.
- `linux-app`: setting a field's value refuses with `desktop-secure-field` when the field's role can't be read.
- Flow `find` steps no longer take a `target`; `browxai validate`, `run` and `compile` refuse one with `unsupported-find-target`, and recorded drafts no longer write it. Remove the line from an existing flow file.
- `onError: retry` sends an action or `eval_js` step again only when the failure shows that it stopped before reaching the page, such as a locator refusal or an element that was not found, disabled or covered. This holds for `browxai run` and for compiled runners.
- An `assert` that reads the element fails when its `target` matches no element, in both `run` and compiled runners.
- `browxai compile` refuses an `assert` that reads `actionResult` from a step whose result compiled code cannot reproduce.
- An attached session puts its worker wrapper on its own tab only, not on popups. It handles downloads from its own tab and the popups opened from it, and a popup with no opener, or whose opener has closed, keeps its downloads to the browser.
- An attached session lists and messages only the service workers on the origins of the frames in its own tab.
- In an attached session `caches_get` waits for the `byob_action` approval, as the other storage reads do.
- Action results show the value of a password field as bullets, unless the call itself sent that value or it is a registered secret, which shows as its alias. `verify_value` reads the field as before.
- `copy` and `cut` chords on a focused password field leave the clipboard unchanged, as the browser does.
- `ws_read` `urlPattern` matches the URL as returned, after redaction. A pattern with a query value or an id segment that shows as `:id` no longer matches.
- `redaction.headers` in `start_recording` adds to the default dropped headers.
- `doctor --fix` starts the macOS desktop helper only after the bundle and signature checks a session makes. An ad hoc signed helper is refused there too.
- File pickers opened from a frame of another origin are denied, as the native pickers do.
- A saved `headless`, `defaultDevice` or `defaultViewport` now reaches the next session that opens, and a saved `headless` outranks `BROWX_HEADLESS`, as the documented order says.
- `get_config`, `set_config` and `reset_config` mark `allowedOrigins`, `blockedOrigins`, `confirmRequired` and `testAttributes` as pending a restart when the saved value differs from the one in force.
- `open_session` with options is refused with `session-opening` while another call is still opening the same id.
- `set_permission_policy` and `open_session` on an attached session leave the browser's own permission grants alone. The policy applies through the in-page wrappers, and the browser may still prompt.
- The SDK's `stdio-child` transport passes the parent's `BROWX_*` variables to the server it starts; `env` still overrides them. The in-process transport applies its `config` option, within the environment's policy ceiling, and rejects an unknown key.
- Exported Playwright specs read a recorded `<NAME>` alias from the environment variable `NAME`. `browxai compile` refuses a flow that types one, as it does for `secret` inputs.
- `end_recording` leaves out of the flow draft, and names in `warnings`, a step a flow file cannot hold: an action with no flow form such as `scroll`, or a target inside an iframe or a `contextRef`.
- `ios-app`: `click`, `fill` and `press` refuse an element whose centre is off screen. `scroll({ by })` drags the distance asked for.

### Fixed

- `windows-app`: typing runs its stop, human-pause and focus checks right before each chunk, and every refusal part way through reports in `sent` how many code units were typed.
- Arguments and records masked with `applyMaskDeep`, such as diagnostics and replay data, also mask a number equal to a registered value of six or more digits, at least four after leading zeros, read as a number (`12345` for `012345`).
- `await_human` with `secret: true` on a kind other than `input` names the wrong kind, also when the `secrets` capability is off.
- The `start_har` and `open_session({har})` descriptions name all the kinds of header a written HAR has emptied.
- `scripts/macos/verify-app.sh` reports a failure when `codesign` cannot read a file's entitlements.
- Windows app: an approval that offers no grant, such as a desktop app or secret-typing confirmation, no longer shares the pending limit of page permission and notification prompts. It counts as a confirm hook, as in browxai and Browxai.app.
- `macos-app`: `press` and `shortcut` follow the current keyboard layout, so `Meta+A` is Cmd+A on AZERTY, QWERTZ and Dvorak. Not tried on a live Mac.
- `macos-app`: a pointer move or scroll made while the helper holds a button posts the matching dragged event, which AppKit needs to track a drag. Not tried on a live Mac.
- `BROWX_DESKTOP_QUIT_ON_CLOSE=1` works on macOS and Windows: closing a session asks the apps it started to quit. An app that was already running, has a second instance, is attached to another session or would need approval to quit stays open. A Windows Store app started by its app id stays open too.
- Browxai.app keeps the saved desktop app allows when a settings change can't be written to disk, and the error says what changed. An app blocked by that change is also blocked in the running service while it is connected.
- Browxai.app, MCP Clients: Connect and Update write only the launcher of an app in `/Applications` or `~/Applications`, and ask you to move the app otherwise. The copyable setup commands follow the same rule. The confirmation for Claude Desktop, Cursor and Antigravity shows the launcher, and nothing runs if the command changed after you confirmed it.
- Browxai.app, MCP Clients: a `browxai` entry with no command, such as one with a `url`, shows as a different launcher and is replaced only by Update. A client tool that times out is no longer reported as having changed nothing.
- The first `console_read` of an `ios-app` or `android-app` session waits longer for a slow log process to print, so it no longer comes back empty on a loaded host.
- `browxai run` reads asserts and targeted `extract` steps from the same element it counted for a `role=x[name="Y"]` locator.
- Compiled runners: `chooseOption` matches the option name exactly; predicates agree with `run` on numeric needles, `actionResult`, element `value` and the `matches` time limit.
- A refused navigation ends the flow in a generated MCP server.
- `cookies_delete` with `url` also deletes domain-wide cookies on an attached session, as it does on every other session.
- When a plugin fails part way through registering its tools, the ones already registered are removed.
- Flow YAML: block scalars keep `#`, blank and `---` lines, and fold as YAML does; an apostrophe or quote inside a plain scalar no longer opens a quoted string.
- `click`, `fill`, `hover`, `press` and `select` report why the element was not ready (disabled, covered, not found) instead of a generic deadline error. A `click` that Playwright logged as done before the page stalled returns `ok:true` with a warning and is not sent again.
- A save-picker writable's `write()` sends the contents of a `Blob`, bare or in a `{ type: "write" }` command, and calls that were not awaited reach the file in the order the page made them.
- Each `createWritable()` on a save-picker handle starts a new write, including after `close()`. `keepExistingData: true` keeps the current bytes and writes after them.
- With `redaction.bodyPaths` set, replay frames are cut after the rules run, and a frame or HTTP body over 256000 characters is recorded as the body-rule marker.
- Re-execution plans and `replay diff` count each redirect hop as a response of its request, and list network exchanges and route queues in the order the requests were made.
- Calls made by `batch` and the composing tools are marked as nested in a replay recording. They stay in the player, and a re-execution plan runs them once, through the outer call.
- `replay diff` reports `identical: false` when steps ran with different arguments or assertions have different expected or actual values, and lists each under `inputDiff`.
- `replay flake` errors print archive paths without terminal control characters.
- When an initialized MCP client or `browxai serve --socket` daemon has no `operator-channel` and `stderr` is not a TTY, confirmation prompts fail closed immediately (`ok: false`, `asked: false`) with scope-specific remediation instead of waiting on an unreachable DevTools ticket.
- Cancelled confirmation waits return `human-cancelled` instead of hanging or timing out; `AbortSignal` is now threaded through confirm hooks, `holdAttached`, `navigate`, `checkLanding`, `go_back`, and `go_forward`.
- On macOS, headed persistent launches of an installed Chromium channel outside CI drop `--use-mock-keychain`, preserving Keychain-encrypted cookies and Touch ID / iCloud Keychain passkeys. Ephemeral sessions, bundled Chromium, headless runs, Linux, and CI keep Playwright's default.
- `browxai init` next-step notes (POSIX and Windows) state that actions on `browxai-attached` hold on `byob_action` by default until approved via `operator-channel`, `approve_actions` (with `self-approval`), or removing `byob_action` from `BROWX_CONFIRM_REQUIRED`.
- `structure.newTabs` lists only the pages that opened during the action, also when two tabs show the same URL.
- `sample` ends 5 s after its window when the page's timers or frames never fire, and `act_and_diff` captures run under the action timeout.
- `poll_eval` refuses a result over the `eval_js` size limit, or one that is not JSON.
- `idb_*` tools refuse a database that does not exist and no longer create it.
- `tab_visibility` closes the blank tab it opened once the page is in front again.
- `grant_permissions` keeps the last good list when a new one is refused.
- `diagnostics_search` and `diagnostics_report` refuse a `since` that is not a timestamp.
- An extension path that holds a comma is refused with the reason. Chromium loaded neither half of it.
- `solve_captcha` requests are bounded in time and size.
- `fill` and `press` on Safari refuse a secret alias, which was typed as text.
- `browxai init` leaves a `.mcp.json` link to a missing file alone, and a client config that changed after its diff was shown is not overwritten.
- `browxai doctor` warns on every loopback form of `BROWX_IOS_WDA_URL`, and a phone URL with credentials in it is refused.
- One predicate spends at most about 250 ms matching, and a `matches` that was stopped or skipped never passes under `not`.
- A replay recording holds at most one archive's worth of response bodies in memory and counts the rest in `dropped`.
- Credential command output with non-ASCII text is decoded intact.
- Network capture on Chromium lists each redirect hop, so a form post answered with a redirect is no longer missing from `network_read` and action results.
- Recorded steps with different selectors no longer share one locator name. Recorded `select` values keep commas and empty values, through a new `values` list in flow steps, and `choose_option` keeps its `exact` setting. Exported locators act on the first match, as the recorded action did.
- `press` with a registered `<NAME>` whose value is longer than one character types it.
- `page_archive` and `element_export` rewrite URLs that hold `&`, leave links to other pages alone, work on pages with a `<base href>`, and save and relink the files that style sheets name.
- An attached session keeps an idle session's tab unless it needs one, and applies its emulation settings to its own tab and the popups opened from it.
- Sessions attached to one browser each answer permission, notification, file-picker and device requests for their own tab and its popups. A session that has closed no longer answers.
- An `ask-human` answer to an open-file picker that names a workspace path gives the page the file's contents, under the same limits as `fs_picker_respond`.
- `android-app`: rows that share a resource id are told apart by name; screen size follows rotation; `device_boot` finds the emulator under `ANDROID_HOME`; a permission grant applies the part of a group the app declares and lists the rest in `notApplied`; `stop_video` waits for the device to finish the file on macOS and Linux. Not tried on a device.
- `browxai chrome stop` gives Chrome up to 5 s to exit before it is killed.
- `browxai runtime` reports a Codex client table that it cannot read.
- `start_har` and `open_session({ har })` describe `urlFilter` as a glob, which is what it always was.

### Security

- `linux-app`: the tokens the helper gives desktop portal requests and sessions are random.
- Origin allow and block rules apply to the URL inside `view-source:`, and egress rules check the landed URL on Safari.
- `perf_audit` and `perf_insights` redact URLs. `plan` and `extract` mask page text before cutting it, and the `asset_export` manifest masks its URLs.
- Diagnostics mask the secrets of every open session, and tokens in the recorded head of an `eval_js` expression. A Bitwarden parse error no longer quotes command output.
- A scoped secret is not typed when the focused frame can't be reached.
- `screenshot_on`, `screenshot_schedule`, `layout_thrash_trace` and native video files are owner-only on POSIX.
- `asset_export` and the Android DevTools probe stop reading an oversized reply.
- Capability list and secret masking fixes. A session keeps up to 32 values replaced by registering a secret name again, and refuses the next one.

## [0.37.0] - 2026-12-28

**Upgrading from 0.36.0.** On macOS, update the app along with the package, because the desktop helper and operator approvals changed. On macOS and iOS, `bbox` and `coords` are now pixels of the full-resolution screenshot, and desktop `bbox` is relative to the window on every system. Building the desktop helper from source needs Rust 1.89.

### Added

- Tool results that a person or an operator policy refused carry a `refusalCode` (`confirm-denied`, `navigation-scheme`, `egress`, `human-prompt-pending`). `browxai run` stops on them (`policy-refused`) under every `onError` mode, and never re-sends an action or `eval_js` step whose daemon call was lost or timed out.
- Added `browxai validate <flow.yaml>` for offline RFC 0006 flow validation (schema, capability derivation, secret alias checks, and single-pass template checks without starting a daemon; output carries no terminal control characters) and added flow connector threat-model rows `F1` to `F6` in `docs/threat-model.md`.
- Added `browxai run <flow.yaml>`, which executes an RFC 0006 YAML flow against a running browxai daemon, with typed inputs from `--param` and `--params-json`, a `--dry-run` plan and `--strict-stability`. It counts the matches of each locator through `verify_count`, needs the `read` capability for a flow with a locator target, and refuses a locator that matches several elements, while a `waitFor` target may match nothing yet. In flow asserts, `controlChanged` and `containerTextIncludes` read the owning control and the row of the target around the preceding action. Its output carries no terminal control characters.
- Added `browxai compile <flow.yaml> --target <ts|mcp>`, which turns a flow into a TypeScript runner or a standalone MCP server that exposes the flow as a tool. A generated server's `navigate` steps open `http` and `https` URLs and refuse cloud-metadata and link-local addresses. Compiled runners count locator matches and read `controlChanged` and `containerTextIncludes` as `browxai run` does, and wait for a plain `waitFor` value with no target as visible text.
- Added `browxai replay flake <archive-a> <archive-b> [...]`, which classifies flakiness across 2 to 20 `.browx` archives offline (`--json`, `--fail-on-flake`). Its text output carries no terminal control characters.
- Added the RFC 0007 Phase 5 Tier (b) vendor-free re-execution core (`src/replay/reexecute-plan.ts`, `src/replay/reexecute-diff.ts`, `src/replay/reexecute.ts`), offline archive inspection (`browxai replay <archive.browx>`), and offline archive comparison (`browxai replay diff <baseline.browx> <candidate.browx>` with `--json` and `--fail-on-divergence`). Their text output carries no terminal control characters.
- Added capture-side `bodyAsset` storage for recorded replay response bodies (deferring asset commit until event log append succeeds and skipping body fetches past the log cap) together with replay player `bodyAsset` fallback decoding.
- Added the pure TypeScript contract and shared golden fixture for RFC 0023 Slices S13 and S14 settings export, fail-closed import, and launch-environment adoption (`src/settings/settings-portability.ts`, `test/fixtures/app-settings/settings-portability.json`; macOS Swift UI wiring remains open). Planning an import over a current file that does not validate returns that file's error, which keeps local entries such as blocked apps.

### Changed

- `macos-app` and `ios-app`: an element's `bbox` and every `coords` point are now pixels of the full-resolution `screenshot`, so on 2x and 3x screens a click at a pixel read off the image lands there. They were in points. On every desktop engine `bbox` is now relative to the window, as `coords` already were. Not verified on a live app, a simulator or a phone.
- Saving a file to a chosen path leaves the mode of an existing parent directory as it is. Directories browxai creates for it are owner-only.
- Completed RFC 0025 Slice P9 documentation for desktop app permissions: added threat-model rows `P1` to `P13` and updated operator-channel, `daemon-settings.json` HMAC `browxai-desktop-lists-seal-v4`, and `native-desktop` sections in `docs/threat-model.md`; documented `BROWX_DESKTOP_PERMABAN`, `desktop-app-prompt-busy`, `desktop-app-prompt-cooldown`, R4/R5 signer re-verification, and `desktop_app_launch`/`desktop_app_quit` permission rules in `docs/tool-reference.md`; added desktop app permissions guidance using the "Apps that open without asking" and "Blocked apps" wording in `docs/security-best-practices-for-adopters.md` and the site guides; and added the remaining RFC 0025 manual verification steps (allow-once, denial cooldown, read-only save failure, seal tampering, and login Keychain ACL probes) to `docs/ai-context/testing/macos-manual-checks.md`. No live Mac run of P2 to P8 is recorded yet.
- Completed RFC 0024 Slice S18 documentation and manual checklists for the first-run experience: added threat-model rows `SR1` to `SR4` for the shared setup record (`setup-record.json`) and `DF1` to `DF5` for `browxai doctor --fix` in `docs/threat-model.md`; added the 14 clean-account macOS first-run checks to `docs/ai-context/testing/macos-manual-checks.md` (item 31); and added the clean Linux VM first-run CLI checklist in `docs/ai-context/testing/linux-first-run-manual-checks.md`. No live clean-account macOS or clean Linux VM run of those checklists is recorded yet.
- Synced RFC 0023 Slice S15 documentation: added threat-model rows `SP1` to `SP4` (v2 settings portability, launch-environment adoption, and `daemon-effective.json` redaction) and RFC 0027 HS2/HS4 rows `WH1` to `WH2` in `docs/threat-model.md`, added unrun manual checklist item 32 in `docs/ai-context/testing/macos-manual-checks.md`, and updated RFC 0023 status. macOS Swift UI wiring for S8, S10, and S12 to S14 and live Mac/Windows host verification remain open.
- `open_session` ignores `hars` on attached sessions, with a warning. The result's `warnings` also names an ignored `storageState`, `authState` or `har`.
- `cookies_delete` with `url` deletes every cookie of that name the browser would send to the URL, including domain-wide and parent-path ones. `domain` and `path` narrow that set.
- `cookies_get`, `cookies_delete` and `cookies_clear` work on Safari sessions.
- `screenshot_on` ends its window when the session closes or the request is cancelled. Only the `network-mutation` trigger needs CDP, so the other triggers work on firefox and webkit.
- `route`, `route_queue` and `unroute` calls on the same pattern and method run one after another.
- The `bridge`, `call` and `tools` help and the Windows guide describe the current Windows state.
- The website overview, FAQ and `llms.txt` count eleven engines, and say that physical Android and real iPhone are opt-ins not yet verified on hardware.

### Fixed

- `macos-app`: after an operator Stop the desktop helper releases a mouse button it was itself holding down, so a drag cut short does not leave the button pressed. Not verified live.
- `.browx` archives are written within the limits their readers accept (128 MiB per entry, 256 MiB in all). A longer log is cut at a line, assets that do not fit are left out, and both are recorded in the manifest (`truncated`, `dropped`).
- `verify_count` with `selector` works on firefox and webkit.
- `profile_snapshot` and `profile_restore` refuse with `profile-in-use` while a starting or closing session, or a Chrome outside the server, holds the target profile.
- `click` returns `ok:false`, naming the cause, when the element is disabled, or when another element covers an element that holds still. The `force: true` retry still applies to enabled elements that never settle, where cover cannot be detected.
- `choose_option` waits for a visible `option` or `menuitem` before it falls back to matching page text, so a listbox that renders late is picked correctly.
- `wait_for({ text })` succeeds when any match is visible, and exported Playwright scripts wait the same way.
- SDK calls over the socket and stdio-child transports wait for the tool's own deadline, up to just over an hour, so `await_human` and long `wait_for` calls are not cut off after 60 seconds.
- `browxai plugin` commands that read `plugins.json` exit 1 and leave the file as it is when it cannot be read or parsed. Only a missing file counts as empty.
- `browxai chrome start` exits 1 without launching when the debugging port is already in use.
- `android-app`: `fill` replaces the field's value. It added the new text to what the field held. When no focused text field is reported, it types as before and warns that the old value may remain. Not verified on an emulator or a phone.
- `ios-app`: `fill` clears an element with an accessibility identifier before setting it. Without an identifier, or when another element answers to the same one, it types into the target, which adds to the field, and now warns when the field held text. Not verified on a simulator or a phone.
- `ios-app`: `press` refuses a key name it cannot press, such as `Escape` or `Tab`, and lists what works. It typed the name as text. Not verified on a simulator or a phone.
- `android-app`: typing text that contains `%s` now types those two characters. It typed a space. Not verified on an emulator or a phone.
- `drag`, `gesture_swipe`, `gesture_pinch` and `gesture_chain` release the mouse button or the touch points when a step fails part way through. If the release fails too, the error says input may still be held.
- A session replay records the start and end points of a `drag` between `coords` targets on native and desktop sessions.
- On desktop sessions, `fill` replaces the existing text when it has to type the value: it selects all first when focus on an editable field is confirmed, and otherwise warns that the old text may remain. An empty value fails there.
- `browxai plugin install` records the installed package name for git, tarball, URL and `npm:` alias specs, and exits 1 without writing `plugins.json` or the lock when it cannot tell which package was installed. A bare path such as `./my-plugin` installs like a `file:` spec.

### Security

- URLs that hold brackets or an IPv6 host are masked in console, log and error text like any other URL.
- On the operator channel, each native approval (`native_secret_type`, `native_device_app`, `native_desktop_app`) is its own request and counts against the confirm hook limit. Only permission and notification prompts are collapsed when identical.
- The `.browx` DOM stream masks a password field's value also after the page changes the field's type, as a show-password toggle does. A field with `autocomplete="current-password"` or `"new-password"` is masked whatever its type is.
- A `.browx` archive holds request bodies at the `reexecutable` tier only. Below that tier the player says `Not captured at this tier` for a request that had a body.
- A `.browx` archive records the URLs of `page/lifecycle`, `ws/open` and `ws/frame` events without query string, fragment or userinfo, as its network events do. The page address in the DOM stream and URLs inside console and page-error text are recorded the same way. `ws/frame` events name their connection, so the player's WebSocket panel tells two connections on one URL apart.
- Added RFC 0027 Slice HS2 Windows desktop helper Authenticode signing verification (`signer` block in `src/util/helper-pins-data.ts`, `assertValidPin` validation, and `src/engine/adapters/desktop/helper-windows-authenticode.ts` checking `Valid` embedded `Authenticode` signatures, normalized Subject DN, leaf SHA-256 thumbprint list, required RFC 3161 timestamp, and SHA-256+ signer, PE PKCS#7 `/fd` file digest, and RFC 3161 `/td` timestamp digest OIDs via UTF-8 stdin at install and spawn time). `HELPER_PINS["win32-x64"]` remains `null` pending the HS1 certificate decision and live Windows host verification.
- Added RFC 0027 Slice HS4 Windows NTFS ACL verification (`src/engine/adapters/desktop/helper-windows-acl.ts`, wired into `helper-layout.ts` and `assertSafeHelperOverride` on `win32`) rejecting symlinks, untrusted closest existing ancestor or parent directory paths, and non-owner, non-Administrator, non-SYSTEM, or non-CREATOR-OWNER write or ACL-modification rights fail-closed. Full NTFS Object Owner verification and live Windows host verification remain open.
- The repository builds with pnpm 10.34.10, up from 9.0.0. pnpm no longer adds a dependency version published less than two days ago to the lockfile (`minimumReleaseAge`). The published package and its dependencies are unchanged.

## [0.36.0] - 2026-12-25

**Upgrading from 0.35.0.** On macOS, update the app along with the package, because the desktop helper's peer check is stricter. Opening a session now has a start deadline. Idle session reaping is new and off by default.

### Added

- The replay player keeps the open tab, the playhead, the status filter and the level filter in the URL fragment, so a reload or a copied link opens the same view. Text typed into a filter survives a reload and stays out of the URL.
- The replay player works from the keyboard. On the timeline, the arrow keys, Page Up, Page Down, Home and End seek. The arrow keys also move between steps, tabs and list rows. An `Open file` button opens another artifact, and a file that does not open leaves the current replay as it was.

### Changed

- On Windows, `adb`, `emulator` and `aapt2` are found on absolute `PATH` entries and started by absolute path, like the credential CLIs and package managers. `emulator` and `aapt2` still fall back to `ANDROID_HOME`.
- The capability testbed listens on `127.0.0.1`.
- `get_totp` with the `oathtool` provider passes the seed on standard input and needs `oathtool` 2.6.5 or later. An older version gets an error that names the installed version and the minimum.
- A `choose` `await_human` with more than 32 choices returns `omittedChoices`, and the panel on the page says how many options it left out. The panel dropped them without saying so.
- With more than three choices, the `await_human` panel opens on `Choose one` and `Send answer` stays off until the person picks. It preselected the first choice.
- The replay player also keeps the speed and `Skip idle` in the URL fragment.
- Clicking a step in the replay player shows the page after that step, and clicking it again keeps it there. The step's details have buttons for the page before and after. Before, the first click showed the page before the step and a second click switched to the page after.
- The replay player marks the current step and row with a background, writes labels in sentence case, and shows a coverage badge only for an unclosed span or a failure. The header no longer repeats the duration or counts steps and DOM events. `Jump to failure` shows only when a step failed. The recorded page fits the width of its area, and a narrow screen gets one column.
- In the `await_human` panel on the page, the button that sends typed text or a list choice reads `Send answer`. It read `OK`. A status message no longer moves the buttons.
- The macOS app calls the background process "service" everywhere. The right-click menu reads `Background service: Running`, `Stop service` and `Restart service`; before, the menu and several panes said "Daemon". Menu rows and section titles are in sentence case, and a row's facts sit side by side with a gap where they were joined with `|`.
- The macOS menu has one `Start at login` row with a checkmark while it is on, in place of the `Login Item` line and its `Enable Login Item` and `Disable Login Item` rows. The permission row names what is missing, such as `Allow Accessibility`.
- In the macOS app, each pane's name shows once, in the title bar, and an orange dot marks only a row that needs attention. Permissions and MCP Clients each use one card. `Make default` for a desktop app is now in the list of apps that open without asking, and the separate desktop app editor is gone.
- The Windows app shows pane introductions and secondary explanations as tooltips. Approval risks and consent text stay on screen. The tray flyout shows a service row only when the service has a problem, Overview no longer lists pending changes, and the notes about updates are gone from General and the setup wizard.
- The Windows tray and Settings labels are in sentence case: `Start service`, `Stop service`, `Stop desktop helper`, `Open startup settings`, `Desktop apps` and `Open desktop apps`. The Windows tray, Settings and setup wizard, and the macOS setup wizard, say "service" where they said "background service", in English and Spanish.
- `extract` treats text with more than one number (`"4.5 out of 5"`, `"12,50"`) as a miss for a `number` field. Before, it joined the digits, so those gave `4.55` and `1250`. A plain space, a tab or a line break ends a number, so `"1 299"` is a miss unless the space is a no-break one. A dash with a space after it, or one that follows a letter, is no longer a minus sign: `"Items - 5"` is `5`.
- An `extract` `collection` query that is the role of a node in the scope takes the nodes with that role only, and never the scope itself. Before, `row` also returned `rowgroup` and `rowheader` nodes and any node with "row" in its name.
- `BROWX_SESSION_IDLE_REAP_MS` turns on idle session reaping under `browxai serve --socket`. It is off by default (`0`); a positive value closes sessions idle that long, skipping any with a tool call in flight.
- A tool call against a session whose browser died returns `session-dead` with a hint to close and reopen it, and `open_session` on that name replaces it. A crashed tab no longer marks the session dead.
- Opening a session has a start deadline: 45 seconds for a browser, 150 for the iOS Simulator, 330 for an Android emulator, and 135 for a desktop app, which covers its 90-second operator prompt. A start that ends later is torn down.
- A tool call that creates a session by naming one that does not exist adds a warning saying it was created fresh. Error results carry a `failure` with its source and a hint.
- In an attached session, the dialog policy handles dialogs only on the session's tab and the popups it opens.
- `browxai bridge` waits a randomized 75 to 125 percent of its backoff between reconnects, and a lost-connection error says the sessions of a restarted daemon are gone.
- `browxai chrome start`, `chrome login` and `doctor` honor `BROWX_CHROME_PATH`, and on Windows fall back to Microsoft Edge when Chrome is not installed.
- On Windows, `browxai runtime install` and `update` refuse and point to the npm install, and profile and session names that Windows reserves (`CON`, `NUL`, a trailing dot) are refused.
- Coverage results keep a hashed bundle filename such as `chunk-a1b2c3.js` readable. Earlier path segments, queries and fragments are still redacted.
- `seed_random` with the seed already in use restarts the stream, and the seed carries to a new document through an init script instead of a reload hook.

### Fixed

- In the macOS app, the desktop app search fields keep what you type, with the caret and the focus, and filter as you type. The window redrew every three seconds and cleared them. An unchanged window, panel or menu is no longer redrawn, so an open pop-up menu or a press in progress survives a refresh.
- The macOS app says what is running until it ends: the result line names a save, a restart, an authentication or a reload, and the service and `Start at login` switches stay where you put them, disabled. A setting's switch or an MCP client's button is enabled again only after the app has read the saved state back. Progress such as `Connecting...` shows only on the client and button you pressed.
- A second click on `Add` in the desktop app lists, or on the setup wizard's command line install, no longer starts it twice. `Quit Browxai` during a service restart or a save waits for it to finish, so the service is not left stopped.
- The macOS app reports failures it used to hide: a helper or permission request that fails in the setup wizard, setup progress that could not be saved, a copy that failed, and a settings page or link macOS could not open. An invalid website, scheme, plugin name or number of days comes back in its field with the reason, and Return submits the value.
- When an agent asks you to pick from more than three options, the macOS alert starts on `Pick an option`, and `Choose` stays disabled until you pick one. It started on the first option, so one click sent an answer nobody had chosen.
- Results in the macOS app no longer outlive what they describe. A refusal stays in the pane it happened in, a wizard step does not show the previous step's result, and `Service stopped` goes away when the service starts again.
- A third-party replay player panel could read the player's file path and URL fragment through `document.baseURI`. The player now sets its base URL to `about:blank`, which the panel frame inherits.
- In the `await_human` panel, Enter or Escape that ends an input method composition no longer sends or cancels. A countdown no longer writes over a status message, and Not yet hands keyboard focus to Done.
- Reloading the replay player with a time in its URL no longer leaves the tab loading forever, and seeking past a recorded focus no longer takes the keyboard from the timeline.
- In the replay player, the artifact picked last is the one that opens. Play starts over after playback finished. A panel manifest dropped before an artifact says it was taken. Dragged text no longer shows the drop area.
- When an agent asks you to pick from more than three options, the Windows prompt starts with nothing picked, and `Choose` stays disabled until you pick one. It started on the first option.
- The Windows tray's service and `Start at login` switches show the position you asked for while the change runs, and come back when it fails. A failure that used to leave the tray disabled now says so, and so does a Windows Settings page that did not open.
- In Windows Settings, `Apply` and `Discard` are enabled while you type in a text setting. A switch the settings refuse goes back. Health `Refresh` no longer stays on `Loading`. Import and Adopt show their values in every pane, and a command line or MCP client change survives a reload of the panes. The apply and TPM reset dialogs can't be closed while they write. The setup wizard's controls are enabled again after a step that ran while they were drawn, and a second click on a running action does nothing.
- The Windows app's Health pane shows a blocking finding's severity in the red status colour, and MCP Clients shows its error text in a defined colour. Both asked for a colour the app did not define. Rows inside a settings card no longer draw a second border.
- Opening a second artifact in the replay player removes the first one's stage and listeners. A click on a network or console row during playback now lands, because a panel redraws only when its rows change.
- `extract` reads a number next to a word that contains an "e" (`"Price: 5"`, `"3 items"`). Before, it was a miss. A `boolean` field reads `"No"` and `"False"` as false.
- `extract` returns the text of each item for a query-matched `collection` with `items: {type:"string"}`. Before, every item was a miss.
- `perf_audit` gives each response the size its own request finished with. Before, the size went to the newest response without one, so the oversize-image check could miss an image or name the wrong URL.
- Opening a session, attaching to a browser and sign-in detection wait at most 10 seconds for each debugging session the browser opens or target it looks up. Before, a browser that stopped answering held them with no limit. An attach whose browser does not say in time whether it is an Electron app fails.
- `coverage_start`, `coverage_stop` and `perf_audit` wait at most 10 seconds for each coverage answer. The coverage tools then fail, and `perf_audit` reports without coverage and adds a warning. Before, a page stuck in a loop held them with no limit.
- `screenshot_on` with the `network-mutation` trigger no longer remembers reads and failed requests while it waits, and coverage releases its stylesheet list when a run ends.
- Quitting the macOS app while the setup wizard saves the desktop apps choice no longer keeps the setting and loses the setup record. `Quit Browxai` waits for both. A Quit asked for while the wizard reads the current settings no longer opens a confirmation first.
- Closing or reloading Windows Settings with text typed in a field that still has the focus asks before it discards the text. The language can't be switched while the TPM reset dialog is open.
- In the replay player, a recorded dialog no longer takes the keyboard from the player when it opens.
- In the `await_human` panel, a click refused while a sign-in countdown was waiting keeps its message next to the countdown.
- `navigate` waits for a navigation it sent again in two cases where it could return on the earlier document: a history change in that document, and both navigations reported as interrupted.
- `perf_audit` no longer warns about missing coverage when `unused-code` was not asked for.
- Setting up the human channel on a page whose debugging session does not detach waits at most 1 second for the detach.
- `close_sessions` refuses an empty `prefix`. Pass `all: true` to close every session.
- Reopening a session name after its start timed out waits for the abandoned start to finish, so the profile is not claimed twice.
- The WebSocket wrapper behind `ws_send` constructs like the native `WebSocket`: a subclass keeps its prototype, and a call without `new` throws.
- A browser that `extensions_install`, `extensions_uninstall` or `extensions_reload` relaunches keeps download capture and every listener the session had.

### Security

- The bundled Node in the macOS app, the Windows app and the Linux archive is 26.15.1, which carries the Node 26.15.0 security release.
- `page_archive` and `element_export` fetch at most 10,000 linked resources, and `perf_audit` keeps at most 5,000 responses and 16 MiB of URL text. The rest is counted in a warning. Before, the page decided how many.
- `caches_get` without `network-body` leaves the body in the page. Before, the server read the whole body and then dropped it. For a text entry, `byteLength` is then the stored size.
- `perf_audit` and `layout_thrash_trace` stop holding trace events past the `perf_start` limits (256 MiB, `BROWX_PERF_TRACE_MAX_MB`, and 1 GiB across the server). The call then fails and writes nothing. Before, they kept every event the page emitted.
- `browxai at-rest seal` reports an `auth_save` slot or a profile snapshot that is a symbolic link as a failure and leaves it alone. Before, it replaced a slot's link, counted the slot as sealed and left the file behind it in plaintext, and it skipped a linked snapshot without a word.
- Raised `hono` to 4.13.27 for a published advisory in its AWS Lambda adapters, which browxai does not use.
- On an X11 display that cannot report idle time, the Linux desktop helper refuses input with `linux-app-x11-idle-unavailable`. It treated the person as away and typed over them. `BROWX_DESKTOP_HUMAN_IDLE_MS=0` turns the pause off, on Wayland too.
- A macOS desktop screenshot of a window that is gone returns `desktop-window-not-found`. It could return another window of the same app.
- A release tag that is not on `main`, or that differs from the package version, fails before anything is built. `scripts/release.sh` pushes only the tag it made.
- The release documentation no longer says that a person approves each release. The `release` environment has no required reviewer.
- The macOS desktop helper's peer check is stricter. Update the app.
- The macOS app build checks the bundled Node against the SHA-256 committed in `packaging/node-pins.json`. It compared the download with a checksum file from the same server.
- The release workflow no longer installs the newest npm CLI in the jobs that hold the OIDC token. They use the npm of an exactly pinned Node release.
- Every release job that ships `dist` checks it against the digest the reproducibility job recorded, and an unexpected file in the artifact fails the release. The SBOM job runs with read access, and a separate job creates the GitHub Release after the reproducibility check.
- `browxai runtime update` gives up on a provenance document over 1 MiB.
- `eval_js` refuses a result over 4 MiB, `dom_export` an output over 16 MiB, and `pdf_save` a PDF over 64 MiB. `pdf_save` writes through a temporary file.
- Each browser context takes at most 16 bindings and 32 init scripts.
- The egress guard bounds how many targets it arms at once, the commands each arm sends and how long each takes. A target it cannot arm is closed, and one it cannot close stays held. The continue or fail of a paused request is never refused by the in-flight limit.
- Coverage URLs and `perf_audit` header values are masked with the session's registered values.
- The session replay writer masks the event log one line at a time and writes it asynchronously. A heap snapshot holds twice its size against the 1 GiB capture budget until it is written.
- Workspace and profile directory settings accept Windows drive paths on Windows and refuse `AppData\Local\browxai` and `AppData\Roaming\browxai`. A directory browxai creates outside the user profile is restricted to the current user.
- `browxai at-rest seal` reports a slot or snapshot whose name Windows reserves as a failure.
- browxai.com serves a Content-Security-Policy and Strict-Transport-Security.

## [0.35.0] - 2026-12-23

**Upgrading from 0.34.0.** With `BROWX_AT_REST_KEY_FILE` set, `auth_load`, `inject_storage_state`, `open_session` and `profile_restore` refuse plaintext saved logins and snapshots, so run `browxai at-rest seal` once after setting the key. With no key file set, saved logins and snapshots work as before. `stop_har` writes and scrubs the HAR at once, so read the file after `stop_har` (`finalizesOn` is `"stop_har"`). Heap snapshots over 480 MiB, traces over 256 MiB, downloads over 1 GiB and HAR recordings over 256 MiB now fail, are refused, or stop. Raise the last three with `BROWX_PERF_TRACE_MAX_MB`, `BROWX_DOWNLOAD_MAX_MB` and `BROWX_HAR_RECORD_MAX_MB` in the server's environment. A permission, notification or fs-picker call refused for its payload is recorded with `handledAs: "refused"`, and under a `raise` policy the action fails. A plugin whose files no longer match `plugins-lock.json` is not loaded (a `file:` install loads with a warning): check the change, then run `browxai plugin sync --accept-changed`. `browxai serve` can take 35 seconds to stop, so give a job manager or `docker stop` 40 seconds, and `serve --socket` exits 2 when another daemon already listens on the path. `extract` reports text with no readable number as a miss for a `number` field, where `"N/A"` used to give `0`. A stdio server now stops when its MCP client closes the pipes, so keep standard input open for as long as you need the server. A plugin whose installed package name differs from the name it declares, such as an npm alias, no longer loads.

### Security

- Saved logins and profile snapshots can be encrypted at rest. Name an owner-only key file in `BROWX_AT_REST_KEY_FILE` (`openssl rand -base64 32 > keyfile && chmod 600 keyfile`) and `auth_save`, `dump_storage_state({ path })` and `profile_snapshot` write AES-256-GCM envelopes with an authenticated header (format version, key id, nonce). An `auth_save` slot is bound to its name. With a key set, `auth_load`, `inject_storage_state`, `open_session` and `profile_restore` refuse plaintext files and plaintext (version 1) snapshots, because anyone who can write the workspace could plant one; `browxai at-rest seal` encrypts the existing ones once, including those whose names are as long as the filesystem allows. After an interrupted run it removes the leftover plaintext copy of a snapshot only when a configured key opens the sealed one, and otherwise keeps the copy and reports a failure. A leftover older than 24 hours or than the last boot is cleared even when its process id is in use again. A wrong key, a changed or truncated file, or a key file that is not a regular owner-only file in a directory others cannot write fails closed, and errors name the file and key id only. `BROWX_AT_REST_OLD_KEY_FILES` keeps earlier keys for reading after a rotation. An encrypted snapshot's manifest is version 2, and its HMAC also covers the algorithm and key id. The key files and the default profile's restore staging directories are protected paths, and a restore removes staging copies a crashed one left. Results report `encrypted: true`, and `auth_list` reports `encrypted` per slot. With no key file set, nothing changes.
- A page binding call (permission, notification, fs-picker, device, replay) is refused before it is parsed when its payload is not a string or is over its class's size: 64 KiB for a decision, 4 KiB for a notice, 8 MiB for a replay event. A refused decision answers deny, so a notification whose details exceed 64 KiB is denied. A refused permission, notification or fs-picker call is recorded with `handledAs: "refused"` and a `refusal` reason, and as `"raised"` under a `raise` policy, so the action fails. Before, a page could send hundreds of MB per call, and a refused call left no record.
- Dialog, permission, notification and fs-picker records keep at most 8 KiB of each page-supplied string, masked before the cut, and drop a value that is not text. Before, each of the 200 records per policy kept every field whole.
- A browser context remembers at most 1,024 fs-picker handles; closed and read-only handles go first. Before, every picker call added one for the life of the context.
- `ws_read` forgets a WebSocket or event-stream URL when the connection ends, remembers at most 256 open ones, and keeps 8 KiB of each URL. Before, every URL was kept for the life of the session.
- `network_read` holds at most 2,048 requests waiting for a response, and its ring keeps at most 8 KiB of each request URL, masked before the cut and marked with a hash of the masked URL and the whole URL's length (`urlChars`). `asset_export` exports such an entry from the browser's copy of the body and drops it when that copy is gone. Before, a request that never answered was kept for the life of the session, and 500 entries could hold `data:` URLs of 2 MB each.
- `page_archive` and `element_export` measure each fetched resource themselves for `maxSizeMb` and the per-resource cap. A single-file export counts each inlined `data:` URL at every place the page references it, keeps a resource that would pass `maxSizeMb` as a remote reference, cuts the page-reported content type to a plain MIME token, and drops a resource whose base64 is not base64 text. Before, they used the byte count the page reported, so a page could write past both limits or write markup into the HTML through the base64 field.
- The DOM walk behind `snapshot` keeps a role, tag, input type or test-id attribute only as a plain token (the first token of a `role` list), and checks the type of every field and the entry count. Before, a page could write a `role` that forged extra snapshot rows and refs. A multi-token `role` now shows its first token.
- `workers_list`, `worker_messages_read` and `worker_message_send` check what the page-side worker wrapper returns: at most 500 entries, `ww-<n>` ids, string data cut as before, and only `ok` and a short `error` from a send.
- While `network_emulate`, `cpu_emulate` or `clock` holds an override, a page keeps one re-apply CDP session, reused on every navigation, replaced once when a send on it fails, retried when it fails to open, and detached when the page closes. It reads the overrides after it opens and receives each new or reset override, so a page set offline no longer comes back online and a released clock no longer comes back on the next navigation. After every override is reset, a navigation opens no CDP session. Before, each main-frame navigation, `pushState` included, opened a session that stayed attached.
- `heap_snapshot` counts the snapshot as it streams in and discards it past 480 MiB (env-only `BROWX_HEAP_SNAPSHOT_MAX_MB`, at most 480); the call fails and writes nothing. `heap_retainers` and `memory_diff` refuse a file over the same limit. `perf_start` measures trace events as they arrive and, past 256 MiB of JSON (env-only `BROWX_PERF_TRACE_MAX_MB`, at most 384), frees them and ends the trace; `perf_stop` then fails with the reason, also when the limit is passed by the events Chromium sends after the stop, and `perf_insights` refuses a file over the limit. Heap snapshots and traces of every session share a 1 GiB daemon-wide budget. Before, the daemon held every chunk of a heap the page sized, and a trace buffered events without a cap.
- A captured download over 1 GiB (env-only `BROWX_DOWNLOAD_MAX_MB`) is measured on the browser's temporary file, never copied to the workspace, and listed on `ActionResult.downloads[]` with an empty `path` and a `refused` reason. At most 8 downloads are saved at once and one past that is cancelled and listed with a `refused` reason, a download that stalls for 30 minutes or outlives its session gives its slot back, and Playwright's temporary copy of each is deleted once it is saved or refused. A session keeps its newest 100 saved files and, counted separately, its newest 100 refusals, so a refused download never evicts a file. Before, there was no size limit and Playwright's copy stayed until the session closed.
- A HAR recording stops itself after 50,000 requests, one response body over 64 MiB decoded, or about 256 MiB of decoded bodies (env-only `BROWX_HAR_RECORD_MAX_MB`, at most 384), with a warning on the next action and on the `stop_har` or `close_session` result. WebSocket frames are no longer recorded. Before, Playwright held every entry in daemon memory until the session closed.
- A HAR that cannot be scrubbed (too large to parse, cut short, or impossible to write back) is deleted with the sidecar files no other HAR in its directory names (all of them are masked and kept when another HAR there is unreadable or cut short, or another recording is running there), and the `stop_har`, `close_session` or `close_sessions` result carries a warning with its path, size and reason. `close_session`, an extension change that relaunches the browser, and an `open_session({ har })` that fails partway all stop a running recording and scrub its file before the browser context closes, and the scrub also masks page titles and WebSocket message data. Before, an unscrubbable HAR stayed on disk with its `Cookie`, `Set-Cookie` and `Authorization` values, and Playwright could write the raw file after the scrub had run.
- The HAR file is created `0600` before Playwright writes into it, the scrub makes every sidecar `0600`, and opening a session makes the files left in `<workspace>/har/` `0600`. A sidecar that cannot be deleted or masked no longer stops the rest, and is named in the warning. One whose masked text cannot be written back is deleted, unless another HAR in its directory names it or may, or another recording is running there: then it stays, and the warning says it may hold secrets in clear. A HAR or sidecar whose mode cannot be changed is named in the `stop_har` or `close_session` warnings, and one left in `<workspace>/har/` on the next action of a session that opens. Before, only the server log named it, once.
- A page that does not respond can no longer hold `stop_har`, `close_session`, an extension relaunch or a server shutdown through a running HAR recording. `stop_har` returns `pending: true` at the action timeout, with a warning and no file contents, and `start_har` refuses until that stop ends. Teardown waits 5 seconds, closes the browser, waits up to 10 seconds for Playwright to write the file and scrubs it. A file still not written is named in a warning and scrubbed if it is written later while the server runs.
- Closing a session waits at most 1 second for each clean-up call that needs an answer from the page: removing the human-channel binding, detaching a debugging session, stopping a trace, coverage, a live view or a replay DOM stream, and removing the egress guard's page scripts. Before, a page stuck in a loop could hold these too.
- The HAR scrub goes line by line through a body file that is not valid UTF-8 only when a registered secret holds non-ASCII characters, and through at most 50,000 lines. A longer one is deleted with a warning, or kept with one when another recording may need it.
- With `content: "attach"`, the HAR scrub masks registered secrets in request body files (`request.postData._file`) and makes them `0600`, as it does for response files. A multipart form is masked around its uploaded files, whose other bytes are kept, and a file kept because another recording uses it is masked the same way. Before, a form post's password or token stayed in clear in a file other local users could read.
- The permission and fs-picker ask-human log lines quote the page's origin and suggested name, so a newline in either cannot forge a log line.
- Stopping `browxai serve` no longer waits for a client that has stopped reading or never hangs up. The daemon stops accepting, gives all clients 1 second together to take their queued output, cuts them off, and then tears the sessions down. Before, one suspended client held the stop until its limit, then 10 seconds, and the daemon exited without closing its sessions, so a HAR being recorded could stay on disk unscrubbed. A connection reset while the daemon closes it no longer ends the process early.
- Stopping `browxai serve` tears its sessions down at the same time, waits for a `close_session` already running, and exits 0 within 35 seconds, up from 10. Before, sessions closed one after another inside 10 seconds, less than one session with a stuck page and a HAR recording can take, so its HAR or the next session's could stay on disk unscrubbed. A HAR that is not scrubbed when the daemon exits is now named in a warning. The macOS app's login agent sets `ExitTimeOut` to 40 seconds, and Stop and Restart in the menu wait as long. If your own job manager kills the daemon sooner than 35 seconds after `SIGTERM`, raise its limit.
- `browxai serve --socket` refuses to start, with exit code 2, when another process is already listening on the path. Before, the second daemon took the path from the first, which kept running with its sessions and its connected clients, and stopping the first then removed the socket of the second. A socket left by a crashed daemon is still removed. On macOS, where a suspended daemon with a full connection backlog refuses connections too, the start also checks with `lsof` that no process holds the socket. A stopping daemon removes whatever socket is at its path, so do not delete a running daemon's socket by hand and start another there: stopping the first would remove the second's socket.
- The server compares each plugin with its `contentSha256` in `plugins-lock.json` before loading it. A plugin whose files changed is not loaded: `plugins_list` shows `load-error` with both hashes. A `file:` install loads with a warning, and a plugin with no lock entry loads unchecked, with a warning. When `plugins-lock.json` is cut short, malformed or of an unknown version, no plugin loads, and `browxai plugin` leaves the file alone unless you run `sync --accept-changed`. `browxai plugin sync`, `install` and `upgrade` print the old and the new hash, and keep the old pin and exit 1 when the version did not change, unless you pass `--accept-changed`. Before, only `browxai doctor` showed the mismatch, and `sync` pinned the changed files without a word.
- `"enabled": false` in `plugins.json` keeps a plugin off when `BROWX_PLUGINS` or `set_config({plugins})` names it too. Before, the second mention loaded it.
- A plugin whose `register()` throws leaves no tools behind. Its tools are registered together once `register()` resolves, and a later `registerTool` call is ignored and logged. The startup warning about third-party code names a plugin that failed to load, because its code may have run. Before, tools registered ahead of the error stayed callable while `plugins_list` said `load-error`, and the warning left the plugin out.
- A plugin no longer picks its own trust tier or displayed name. The tier comes from the install that `plugins-lock.json` records, or from the operator's override in `plugins.json`, and `trust` in the plugin's manifest is ignored. A plugin whose installed `package.json` name differs from its declared name is not loaded, which includes one installed under an npm alias. Before, a registry package could show as `local`, or under the name of an `@browxai/*` plugin.
- An action returns when the page stops answering around it. The accessibility-tree reads before and after the action, the network capture and each new tab's title have limits, and the whole call ends within its `timeoutMs` plus about 40 seconds at the default timeout. Each tree read gets 15 seconds, or as long as a higher `timeoutMs`, up to 30. The result keeps the action's own outcome, with a `post-state unavailable` warning, or one naming the read that got no answer, and an empty `structure`. Before, a page that started a busy loop after a click, or a popup that did, held the tool call open for ever.
- One action keeps at most 500 requests, 8 KiB of each URL and 20 `network.mutations` entries. Requests past the 500 still count in `network.summary`, and a warning says how many are not listed. A response body is read for `responseShape` only once it is complete and at most 256,000 bytes, and one still arriving when the action ends is reported without `responseShape`. Cut URLs, frames and console messages no longer keep the whole original in memory. Before, a click that started a loop of requests could fill the server's memory, and off Chromium a response that never ended held the action open.
- The page text on an `ActionResult` is cut: 20 regions each in `structure.appeared` and `structure.removed`, 10 `structure.newTabs`, 200 characters of each region name and tab title, 1,024 of each URL in `newTabs` and `network`, 64 of each `responseShape` key, 8 KiB of `navigation.from` and `navigation.to`, and 20 `pageErrors` of 2,000 characters each and 12,000 together, with their line breaks. Region names and titles lose control characters and `[ref=` the way snapshot rows do. A cut string ends in `…` or a `[url cut, …]` mark, and a cut list adds a warning. Before, one click could return megabytes of page text.
- `ws_read` and `network.wsFrames` keep at most 256 characters of a server-sent event's name and, on Firefox and WebKit too, 8 KiB of a WebSocket URL. Before, 500 frames could each hold a name or a URL of any length.
- A session forgets old refs once it holds more than 20,000: the ones seen longest ago go first, never one from the last 8 page reads and never a named one. A forgotten ref is refused as unknown, and `snapshot` or `find` gives a new one. A ref keeps 512 characters of an element's name, and no test id over 1,024 or CSS path over 8,192. When one of those was cut and what is left fits more than one element, the call is refused. Before, a page that renamed its elements on a timer added refs for the life of the session.
- A snapshot row shows at most 80 characters of a test id, like the element's name, ending in `…` when cut. Before, the attribute was printed whole.
- `ws_send` checks what the page-side WebSocket wrapper returns: only `ok`, a `url` of at most 8 KiB, a numeric `bytes` and an `error` of at most 500 characters reach the result. Before, a page that replaced the wrapper could add any field of any size.
- A `reexecutable` session replay reads 6 response bodies at a time with up to 100 waiting, and gives each 5 seconds. A response past that, or still waiting at `end_recording`, is recorded without its body, and `end_recording` returns their number as `replay.omittedBodies`. The replay keeps 8 KiB of a WebSocket or event-stream URL and 256 characters of an event name, and forgets the URL when the connection ends. Before, every response started a read at once.
- The descriptions of `console_read`, `network_read`, `network_body`, `ws_read`, `text_search`, `extract`, `frames_list`, `watch` and every tool that returns an `ActionResult` now say that page text in the result is untrusted and must not be followed. Before, `snapshot`, `find` and a few others said it.
- `snapshot` and `find` read each row, list item or card once, however many elements it holds, and every element in it shares one copy of the row's text. Before, a page with thousands of elements inside one list item cost a walk of the whole item and a full copy of its text per element, so it could stall every session or run the daemon out of memory.
- Opening a session replay no longer contacts any host the recorded page named. The player's Content-Security-Policy allows inline script and style and `data:` or `blob:` media only, and the player drops `preconnect` and `dns-prefetch` links from the recording. Before, the remote images, fonts, media and stylesheets of a recorded page loaded when a reviewer opened the file, which told the page's owner who opened it and when, and could send requests into the reviewer's network. Assets the recording does not hold inline are now missing from the replay. A player file built earlier keeps the old policy, so rebuild it.

### Changed

- `text_search` checks the visibility of its matches in parallel, `find` tokenises the query once per call, and the DOM walk behind `snapshot` no longer rewrites the full text of a large container to name it. Results are unchanged.
- `start_har`, `stop_har` and `open_session({ har })` record through Playwright's `tracing.startHar`. `stop_har` now writes and scrubs the file at once and frees the recorder, for an `open_session({ har })` recording too, and `finalizesOn` is `"stop_har"`. Before, the file was written only at `close_session`, and `stop_har` removed every route of the context, including ones set with `route`.
- A permission, notification or fs-picker call refused for its payload is recorded with `handledAs: "refused"`, and under a `raise` policy the action fails. Before, it left no record and the action reported success.
- Heap snapshots, traces, downloads and HAR recordings have byte limits, set with `BROWX_HEAP_SNAPSHOT_MAX_MB` (default and maximum 480), `BROWX_PERF_TRACE_MAX_MB` (default 256, maximum 384), `BROWX_DOWNLOAD_MAX_MB` (default 1024, maximum 65536) and `BROWX_HAR_RECORD_MAX_MB` (default 256, maximum 384). They are read from the server's environment, and `set_config` cannot change them.
- `BROWX_AT_REST_KEY_FILE` turns on encryption at rest for `auth_save`, `dump_storage_state({ path })` and `profile_snapshot`, and `browxai at-rest seal` encrypts existing saved logins and snapshots.
- With an at-rest key set, plaintext saved logins, storage-state files and version 1 snapshots are refused on load and restore.
- `profile_restore` restores an encrypted snapshot holding a file whose name is near the filesystem's length limit. Before, the temporary name it decrypted into was too long and the restore failed.
- `profile_snapshot` replaces an existing snapshot only once the new copy is complete and signed, so a copy that fails leaves the old one in place. It needs disk space for both while it runs. `profile_snapshot` and `profile_restore` first put back a snapshot that an interrupted run had moved aside. Before, the old snapshot was deleted before the copy started.
- **rrweb updated to 2.4.0.**

### Fixed

- A page that stops answering no longer holds a session open or an `await_human`
  result while a CDP session detaches.
- A Safari session no longer runs the browser profile checks. It opens no profile, so it is not refused with `profile-in-use`, and a browser session on the workspace default profile opens alongside it.
- The `rowKey` of `find` and `text_search` results shows whitespace collapsed, as `rowText` does, and a registered secret in it is masked first.
- A session on a browser browxai launched keeps its egress guard until that browser has closed when the open fails partway.
- A registered secret of 6 characters or more that holds line breaks or repeated spaces is also masked with each run of whitespace written as one space, in every tool result. Before, a result that shows element text on one line showed such a value.
- A registered secret that holds a newline or several spaces is masked in the `rowText` of `find` and `text_search` results. Before, the row text collapsed the whitespace first, so the value no longer matched the mask.
- `ws_send`, `ws_intercept` and `ws_unintercept` add their page script to a browser context once. Before, each call added another copy, and every new page ran them all.
- A `matches` predicate, an `asset_export` `urlPattern` and a `sw_intercept_fetch` pattern are stopped after 250 ms on one text. The predicate or export then fails and says so, and the service worker interceptor is removed with a warning in the server log, while the request goes to the network. Before, a pattern with nested repetition on the wrong page text stopped every session.
- `browxai serve` logs a connection the system could not accept, for example with no file descriptor left, and goes on. Before, the second such failure ended the daemon.
- The stdio server stops, closing its sessions and browser, when its MCP client goes away: at once when standard output closes, and when standard input closes, after it has written the answers it still owes, for at most 30 seconds. Before, a client that was killed left the server and its browser running, and writing to the closed pipe ended the server without closing its sessions.
- An error nothing caught no longer ends the server on the spot. A failed operation nobody waits for is logged and the server goes on. After an uncaught exception the server closes its sessions, which scrubs a HAR being recorded, and exits 1 within 35 seconds. The stdio server also gets the 35-second limit on a stop by signal, and exits at once on a second signal. Before, one stray failure ended every session, and a stuck page could hold a stdio server's stop for ever.
- Closing an attached session removes its dialog, download, console and new-page listeners from your Chrome, and an attached session that fails to open removes them too. Before, while another attached session kept the connection open, the closed one went on answering dialogs with its own policy and cancelling downloads.
- The egress guard forgets a page or worker once it closes. Before, a long session kept an entry for each one it had ever opened.
- A `perf_start` or `coverage_start` the browser refuses removes the event listeners it added and stops the coverage it began, and `perf_stop`, `layout_thrash_trace` and `perf_audit` clear their 30-second timer.
- Closing a session with `recordVideo` removes Playwright's own copy of the video from `<workspace>/videos/.staging/` once yours is written. Before, every recording stayed on disk twice.
- `extensions_install`, `extensions_reload` and `extensions_uninstall` close the restarted browser when a later step fails or the session was closed meanwhile, and two of them on one session run one after the other. Before, that browser kept running with the profile locked until the server stopped.
- An attached session that fails to open closes the tab it opened in your Chrome and gives its lease back, and one that lost its lease to the idle limit still closes its tab when it ends. Before, those tabs stayed open, and a failed attach held a pool slot for up to 5 minutes.
- An `open_session` that fails after its browser launched, for example on a malformed `storageState`, closes that browser. Before, each failed open left one running with its profile locked until the server stopped.
- A browser profile counts as in use from before its browser launches until it has closed. Before, two `open_session` calls at the same time could both launch on one profile, and a profile whose session was still closing was reported as held by a Chrome outside the server.
- Reopening a session id while its last session is still closing waits for that close. Before, the old session's clean-up could delete the new session's artifacts and drop its approvals and live view. A tool call that is still running when the server stops no longer opens a browser.
- A `route`, `route_queue` or `open_session({ hars })` interception that the browser refuses (a `status` it does not accept, a content type with a line break) aborts that request and logs why. Before, the refusal was an unhandled rejection and ended the server with every session in it.
- A clipboard tool, password manager CLI or Windows pipe helper that quits before it reads its input no longer ends the server. The call reports the exit code.
- A bounding-box probe (`snapshot`, `find`, `inspect`, screenshots) releases the page object it resolved. Before, each probe left one behind that kept its element in the page's memory until the next navigation.
- `page_archive` and `element_export` in single-file mode count in `resourceCount` only the resources they inlined. Before, a reference left out by a rewrite cap or not found in the HTML counted as inlined; it now counts in `droppedCount`, with a warning. When the HTML alone is over `maxSizeMb`, a resource the HTML does not reference is no longer reported as left out for size.
- `get_config` sets `pluginsPendingRestart` only when the declared plugins changed since the server started. Before, it stayed set through every restart for a plugin that failed to load, that only `plugins.json` names, or that `plugins.json` disables and `BROWX_PLUGINS` names. Its `persisted` list now holds what a restart would try to load.
- `page_archive` and `element_export` rewrite asset references in one pass over the HTML, so a page with many resources no longer stalls the daemon. A reference that also occurs inside an inlined `data:` URI or a written asset path no longer corrupts it. The rewrite is capped: a reference over 8,192 characters, references past 524,288 characters in total, and any HTML after 2,000,000 matches keep their original URLs, and the result carries a warning. Before, there was no cap.
- An HTML export taken around an `await_human` prompt no longer stalls the daemon on unusual page markup.
- `navigate` no longer returns while a resent navigation is still loading. When the first navigation committed after the resend had left, the call returned on it and the resend could replace the document under the next tool call. It now waits for the resent navigation to fail or parse, for at most another 1500 ms.
- `extract` reads a property with no `selector` from its own item when `collection` is a CSS selector. Before, it searched the whole page, so every row came back with the same first match and `ok: true`. A name with no match in the item is now a partial miss, and `{attr: "href"}` with no `selector` works there.
- `extract` with `scope` reads a property with no `selector` from inside that element. Before, it searched the whole page and could return a value from outside the scope. A name found only outside it is now a partial miss.
- `extract` treats text with no readable number as a miss for a `number` field, so `required` and `default` apply. Before, `"N/A"` and `"Sold out"` came back as `0`, and text such as `"Free"` as `null`, with no miss reported.
- `frames_list` no longer gives two attached iframes the same id. When an iframe was inserted before another with the same name and origin, both reported one id, and `snapshot`, `find` and actions on it reached the new one.
- A live view no longer stops with `stalled` on the first frame after a page has been idle for 30 seconds. The limit now counts from the first frame the daemon has not acked.
- `extract` resolves a `selector` inside its own item when `collection` matched by query. Before, it searched the whole page, so every item came back with the page's first match. An item whose element cannot be told apart from others is now a partial miss that says to use a CSS `collection`.
- `extract` with `ref` resolves a `selector` or CSS `collection` only in that ref's own element. Before, a ref to one of several alike elements, such as a list item with no name, read from the first of them on the page. When the element cannot be told apart, the field is now a partial miss that says to use `scope`.

## [0.34.0] - 2026-12-20

**Upgrading.** This release hardens the workspace, the browser's network reach and the Chromium sandbox report. What changes for you:

- `.auth-states/` and `.artifacts/` are protected paths. `upload_file`, `drop_files`, `inject_storage_state` and `open_session` from a path, a `file:` URL and the path-taking writers refuse them. To use a saved artifact, read it with `artifact_get`. To use a saved login, call `auth_load` or `open_session({ authState })`.
- On POSIX, saved logins, storage-state dumps, artifacts, the scrubbed HAR and the `.browx` archive are written `0600` in `0700` directories, and an existing looser file or directory is tightened. A process running as another user can no longer read them.
- Every browser session refuses cloud-metadata and link-local addresses (`169.254.169.254` and the rest of `169.254.0.0/16`, `100.100.100.200`, `168.63.129.16`, `fd00:ec2::254`, `fe80::/10`, `metadata.google.internal`). The reference image and `deploy/compose.yaml` set `BROWX_DENY_PRIVATE_NETWORK=1`, so a container built from them also refuses loopback and private-network addresses. List a host a job needs in `BROWX_EGRESS_ALLOW_HOSTS`. Outside a deployment that sets it, `localhost` and the LAN stay reachable.
- A page that starts a shared worker from a `blob:` or `data:` URL gets a `SecurityError`. A shared worker from an `http(s)` URL and dedicated workers from a `blob:` URL still start.
- A request whose name the egress guard cannot look up is refused with an `egress-guard:` line. That covers a lookup that times out, and one where both DNS (c-ares) and the system resolver return an error. A name that does not exist fails in the browser as before, and is refused by the guard under `BROWX_DENY_PRIVATE_NETWORK=1`. A host in `BROWX_EGRESS_ALLOW_HOSTS` is not looked up.
- A Chromium launch without the OS sandbox is reported: a startup warning, the `chromium-sandbox` row of `browxai doctor`, and a `chromiumSandbox` field on `open_session` and `list_sessions`.
- A `serve --socket` daemon no longer remembers a sandbox failure. Each launch tries the sandbox again and warns on its own downgrade.

### Security

- A very long accessible name no longer stalls the daemon while `find` scores it.
- A very long asset or download filename no longer stalls the daemon while it is
  sanitised.
- A hostname with a very long run of dots no longer stalls the daemon while it
  is checked against the origin and egress rules.
- A built-in egress guard against server-side request forgery through the browser. Cloud-metadata and link-local addresses are refused in every deployment. `BROWX_DENY_PRIVATE_NETWORK=1` also refuses loopback, RFC 1918, CGNAT (`100.64.0.0/10`, Tailscale) and unique-local addresses. An IPv6 address carrying an IPv4 one (IPv4-mapped, NAT64, 6to4, Teredo) is judged by the IPv4 address, and decimal, octal, hex, IDN, trailing-dot and userinfo spellings reach the class of the real host. `navigate` checks the requested URL and what its name resolves to before the browser is asked, and `go_back` and `go_forward` check where they land. On Chromium-based engines the guard holds its own CDP sessions on each page, out-of-process iframe and dedicated, shared and service worker of the session (frames and workers held until it is in place), pauses every request and redirect hop, checks it, and fails a refused one with `BlockedByClient`, with `route` and the HTTP cache unaffected. A session whose first page cannot be guarded does not open. Names resolve through c-ares, then through getaddrinfo for a name c-ares has no record for (search domains, mDNS) or returns an error for, with caps and bounded queues; a lookup that times out, or that fails in getaddrinfo too, refuses the request, and under deny-private so does a name the guard cannot resolve. A shared worker's script waits until the guard holds the worker, a shared worker from a `blob:` or `data:` URL is refused, and under deny-private service worker registration is refused. On every Playwright engine the address each response came from is checked, which catches DNS rebinding: the page resets to `about:blank`, a service worker is unregistered, another worker is stopped, and the host is refused for the rest of the session. A WebSocket to a refused host resets its page. The guard is installed again after an extensions rebuild relaunches the browser. The agent gets one `egress-guard:` line as the error or in `warnings`, naming the host and the class and never a resolved address. `BROWX_EGRESS_ALLOW_HOSTS` (hostnames, addresses, `*.suffix`) lets hosts through. Both settings are read from the server's environment at start and `set_config` cannot change them. An attached session's guard is removed when the session closes. Against a page that controls its own DNS the guard is not a boundary for metadata: run untrusted pages behind network egress rules. Threat model: [Egress guard](docs/threat-model.md#egress-guard), which lists what still gets through.
- When the origin rules deny the page `navigate`, `go_back` or `go_forward` landed on, a browser session is reset to `about:blank`, as a refused scheme already was. Before, the page stayed on the refused URL.
- `.auth-states/` and `.artifacts/` are write-protected and read-protected for every tool that takes a workspace path (`upload_file`, `drop_files`, `inject_storage_state` and `open_session` from a path, a `file:` URL, and the path-taking writers), through `..` and symlinks too. `auth_save`, `auth_load`, `artifact_save` and `artifact_get` work as before. Before, those tools could read a saved login's cookies, or overwrite a slot or an artifact.
- On POSIX, `auth_save`, `dump_storage_state({ path })` and `artifact_save` write their files `0600` and their directories `0700`, and tighten an existing file or directory that is looser. The HAR scrubbed at session close, the `.browx` replay archive and its event log are written `0600`, and a `profile_snapshot` directory is `0700`. A file or directory whose mode cannot be changed, because another user owns it, is still written, with one warning. A HAR that cannot be rewritten scrubbed is deleted. Before, they took the default umask, usually `0644`.
- A save-picker file written through `createWritable()` is capped at 50 MiB. `truncate(size)` takes a whole number of bytes from 0 to the cap and sets the length with `ftruncate`; a negative, fractional, `NaN`, `Infinity` or larger size rejects the page's promise and writes nothing. Before, a page could pass any size and the daemon allocated a zero-filled buffer of it. A `write()` that would take the file or the handle's total bytes past the cap rejects too, and truncating does not reset that total.
- `open_session` and `list_sessions` report `chromiumSandbox: { on, mode, reason }` for each Chromium browser browxai launched, so a session running with `--no-sandbox` says so and why. Attached sessions and other engines have no such field.
- The server prints one warning at start when `BROWX_CHROMIUM_SANDBOX=auto` will launch without Chromium's OS sandbox on this host (root, a container, or a kernel without unprivileged user namespaces for the bundled build), and a `serve --socket` daemon prints one with `off` too. In a daemon the line names the socket, because a renderer exploit runs as the daemon's user and can connect to it. The `chromium-sandbox` row of `browxai doctor` says the same, and with `on` in a container it points at the `deploy/compose.sandbox.yaml` override. `auto` still falls back in a daemon: the reference container, root CI runners and Linux desktops with an AppArmor policy on user namespaces have no sandbox to start, and `on` is the setting that refuses. The start-time line is skipped on a server whose default sessions are attached or on another engine.
- A daemon no longer remembers a sandbox failure for the rest of the process: each launch tries the sandbox again and each downgrade prints its own warning, so one failure (a pids limit hit by many sessions, say) no longer downgrades every later session for every client. A stdio server keeps the memory.
- `deploy/compose.sandbox.yaml` and `deploy/seccomp-chromium.json`: an override for the reference container that sets `BROWX_CHROMIUM_SANDBOX=on` with Docker's default seccomp profile plus `clone`, `unshare` and `chroot`, which Chromium's namespace sandbox needs. Untested: no container run yet. It is a trade-off: code in the container can then create user and network namespaces and reach nf_tables with namespaced `CAP_NET_ADMIN` (the CVE-2024-1086 class); the guide and the threat model say so.
- `deploy/compose.egress.yaml`: an override that puts the reference container on a named bridge, with documented `iptables` and `nftables` rules that block private (RFC 1918), loopback, link-local and metadata, CGNAT, `192.0.0.0/24`, `198.18.0.0/15`, multicast and `240.0.0.0/4` addresses and all IPv6 from the bridge, and stop before adding anything when Docker manages no `DOCKER-USER` chain. Untested: no container run yet. The containers guide covers both overrides and a lockfile recipe for the image.
- Every registry image in `.woodpecker/*.yml` is pinned by tag and index digest (`node:22-bookworm`, `node:26-bookworm`, `rust:1.100.0-bookworm`, `eclipse-temurin:21-jdk-jammy`), and `test/scripts/woodpecker-image-pins.test.ts` fails on a tag without one. The locally built keystone image `browxai-ci` stays on its tag.

## [0.33.1] - 2026-12-14

**Upgrading from 0.32.1.** Same as 0.33.0, which was tagged but never published: its release run stopped on a keystone time budget before any publish step, so no 0.33.0 package or release exists. 0.33.1 is the same code with the release workflow fixed.

### Fixed

- The release workflow runs every keystone file in one run, and the new `await_human` keystones pushed that run past the 600 s per-shard time ceiling (622 s) with every test passing. The release workflow now sets the per-shard budget to four times the gate's, the factor of its four shards.

## [0.33.0] - 2026-12-14

**Upgrading from 0.32.1.** Two behaviors change. While `await_human` waits on a session, that session's action, navigation, script and similar input tools refuse with `human-prompt-pending`, and a new `await_human` waits up to 2 s for running calls to finish or returns `session-busy`. An `await_human` with `kind: "acknowledge"` now ends on its own when sign-in finishes (`until: "auto"` by default), with a Not yet button during a 3 s countdown. Pass `until: "none"` when a person must decide. Everything else is unchanged.

### Added

- `await_human` shows a clickable panel in the page while it waits, on chromium, an attached Chrome, Chrome on Android and Electron, with the operator channel off. A person answers with Done, Yes or No, a choice, a typed answer, or Cancel, with no DevTools call. The panel lives in a closed shadow root that browxai builds from the session's isolated world, in the top layer, and only while the prompt is pending. A click counts only when it is a real user event on the button the pointer rested on for 600 ms, 600 ms after the panel was last shown or moved and after the window last changed focus, and while Chromium reports it unobscured; page CSS cannot restyle it. So page scripts cannot press it or trick a person into pressing it. It shows a per-session check phrase that stderr also prints. Its text is drawn through CSS generated content, so the page's `window.find()` cannot test guesses of the phrase or the prompt, and a registered secret in the prompt or a choice shows as its alias. A plain `input` shows a field with a notice that the page can see what is typed; a secret `input` shows no field. `snapshot`, `find`, `text_search`, `dom_export`, `element_export`, `page_archive` and `.browx` recordings leave it out, and screenshots, `point_probe` crops and `pdf_save` hide it. With the operator channel on, nothing is drawn and `Browxai.app` stays the only answer path. RFC 0029, `docs/rfcs/0029-await-human-control-and-auth-detection.md`.
- `await_human` with `kind: "acknowledge"` ends on its own when sign-in finishes, so the person does not have to come back and press Done. The new `until` input defaults to `"auto"`: it arms only when a session page shows a visible password field, a one-time-code field, a sign-in identifier field or an anti-bot challenge at ask time, and completes once no page shows one, the current origin and path never did, the current site is the starting site or one that never showed one, and 2 s passed with no navigation and no document request in flight. Redirect chains complete once, on the last page; MFA steps and two-step logins stay pending. `until` also takes `"none"` or conditions that must all hold: `urlMatches` (a glob on origin plus path), `urlLeft`, `cookie` (by name, with an optional domain), `selectorVisible`, `selectorGone`, and `settleMs` (500 to 30000, default 2000). The result then carries `completedBy: "detected"` and `detected: { rule, url }`, with `url` as origin plus path and token-shaped path segments as `:id`. The probe runs in a CDP isolated world of its own and returns counts only, never a field value. `urlMatches` runs without backtracking and never matches an origin plus path over 8 KB. `cookie` considers only cookies a request to the current page would carry, refuses a `domain` outside the asking page's site, and is refused on attached sessions. Payment card fields do not arm `"auto"`, and a page too large to walk, or one whose probes keep failing, never completes a wait. `until` on `confirm`, `choose` or `input` is refused before anyone is asked.
- While the in-page panel is up, a detection first shows "Sign-in detected, continuing in 3 s" with a Not yet button. Done still answers at once. Not yet, a real click under the panel's usual rules, keeps the wait open and turns detection off for the rest of it. A redirect or a popup during the countdown shows the rest of it, and when it runs out the wait ends only if the page still looks done, so a login that moved on to an MFA step keeps waiting. On the operator channel a detected completion withdraws the request with a new `resolved` outcome, `detected`, and `Browxai.app` takes the alert down and says "Sign-in was detected, so the agent's question closed." (Spanish too). A `detected` outcome on any other kind reads as a cancel in the app. The wire doc (`docs/integrations/remotxai.md`) lists the outcome, and `test/fixtures/operator-channel/resolved.json` pins each outcome's dismissal and notice for the Swift self-check and the TypeScript drift test.
- `await_human` results carry `completedBy` (`"person"` or `"detected"`) and, for a person's answer, `via`: `"devtools"`, `"control"` (the in-page panel) or `"operator"`. browxai sets `"control"` only when the answer carries the random token it minted for that prompt's panel, which page scripts cannot read. An aborted or cancelled result carries `aborted: true` beside its `error`, so a caller that checks only `timedOut` cannot read it as a completed acknowledge. Existing fields are unchanged.
- While `await_human` waits on a session, that session's action, navigation, script, file, clipboard, canvas, extension, device-emulation and native tools refuse with `human-prompt-pending` and the prompt's `humanKind`, so the agent cannot press anything meant for the person. `native-desktop` input tools refuse while a prompt is pending on any session of the server, since OS input can reach the managed browser's window. Read tools still run, other sessions are not affected, and the hold ends with the wait. It covers `batch` and composing tools' inner calls, plugin tools and SDK calls. A new registration field, `humanHold`, overrides the classification, and `test/architecture/human-hold-completeness.test.ts` pins every override.
- `await_human` does not start while a held call on its session is still running (a `click` waiting for its element, say). It waits up to 2 seconds for such calls, then refuses with `session-busy` and asks nobody, so a call that passed the hold before the prompt began cannot press the page while the person signs in. A cancel during that wait ends the call at once, and detection starts only after the prompt began.

### Fixed

- `__browx.abort("reason", ticket)` from the DevTools isolated world, and Cancel in the in-page panel, now end the matching `await_human` wait, with an `error` starting `human-aborted`. The signal was dropped before, so a person on the DevTools path could only answer or wait out the timeout. The stderr prompt names the call. Confirm hooks and `ask-human` policies ignore it, as before.
- Cancelling an `await_human` call (pressing Escape in Claude Code, or any MCP `notifications/cancelled`) now ends the wait at once. Before, the waiter stayed until its timeout, up to an hour, and on the operator channel the `Browxai.app` alert stayed up with it. browxai now sends the daemon `resolved` with outcome `aborted`. `browxai serve --socket` passes the cancel through too, so a `browxai bridge` client gets the same behavior.

## [0.32.1] - 2026-12-14

**Upgrading from 0.32.0.** Default tool behavior is unchanged. In `Browxai.app` on macOS the menu bar panel no longer cuts off its top rows.

### Fixed

- The Browxai.app menu bar panel no longer cuts off its top. The title, the Background service row and part of the Desktop helper row were hidden above the panel's top edge, because the panel kept the height it had before the status rows loaded. It now grows and shrinks with its rows.
- Resolved the development tools' `css-what` to `>= 8.1.0`, `glob` to `>= 14.0.6` and `minimatch` to `>= 11.0.10` via `pnpm.overrides`. The published package's dependencies are unchanged.
- Resolved `@hono/node-server`, which `@modelcontextprotocol/sdk` depends on, to `>= 2.1.3` via `pnpm.overrides`, past a moderate `serveStatic` advisory (GHSA-rmxm-3fg6-px4f). browxai never loads `@hono/node-server`: it uses the SDK's stdio and in-memory transports, and only the SDK's streamable HTTP server imports it, for `getRequestListener`. The SDK accepts `^2.0.5`.

## [0.32.0] - 2026-12-12

**Upgrading from 0.31.0.** Default tool behavior is unchanged. The changes are for Windows: `browxai init`, `browxai doctor`, `browxai chrome stop` and the workspace folder permissions behave differently there, and `browxai serve` is still refused on Windows until a signed helper is pinned.

### Added

- A Windows compatibility audit note, `docs/ai-context/investigations/2026-12-07-windows-compat-audit.md`. It lists 46 POSIX-assumption and NTFS findings (14 P0, 23 P1, 9 P2), the test files Windows skips, and an ordered fix plan. Its named-pipe findings are superseded by RFC 0028.
- `scripts/windows/build-helper.ps1`, which builds `browxai-desktop-helper.exe` for local development with the pinned Rust toolchain, prints its SHA-256 and byte length, and prints the `BROWX_DESKTOP_HELPER_PATH` commands. A Windows interactive QA checklist, `docs/ai-context/testing/windows-desktop-interactive-checklist.md`, covers the doctor rows, the allowlist, snapshot, click and fill, and password field refusal. Neither is verified on Windows hardware.
- RFC 0027, `docs/rfcs/0027-windows-ci-and-signed-helper.md`: Windows CI and the signed `win32-x64` desktop helper. It records the unsigned build and Windows test lane that run on GitHub-hosted `windows-latest`, lists what is not built (signing script, pin `signer` block and Authenticode checks, first `helpers-v*` run, first pin), and names the signing certificate as an open owner decision. `docs/rfcs/README.md` lists it, and RFC 0028 now links to it.
- On Windows, `browxai doctor` checks the host and can raise six new findings, all `attention`: `windows.long-paths-disabled` (a long workspace or profile path with `LongPathsEnabled` off), `windows.powershell-policy` (a `Restricted` or `AllSigned` execution policy blocks `browxai.ps1`), `windows.path-shim-missing` (no `PATH` entry holds `browxai.cmd`), `windows.not-interactive-session` (desktop apps on, and the process runs over SSH or in session 0), `windows.onedrive-workspace` and `windows.defender-quarantine-hint` (the desktop helper is missing, blocked or an unsigned override). They live in `src/doctor/findings.json` with English and Spanish text, so the generated Swift and C# tables, the app string catalogs and the shared fact goldens carry them too. They show in the CLI only. `reg.exe` and PowerShell run by absolute System32 path. macOS and Linux probe nothing new.
- `scripts/windows/qa-smoke.ps1`, a Windows QA smoke runner for PowerShell 5.1 and 7+, with a runbook at `docs/ai-context/testing/windows-qa-smoke.md` and a link from `docs/ai-context/testing/windows-manual-checks.md`. It checks the CLI version and `browxai doctor --json`, asserts that `browxai serve --socket \\.\pipe\...` exits 2 with the hardened-listener refusal (Windows serve stays unavailable until a signed helper pin exists), and runs a managed-browser session over `browxai --stdio`. Optional switches test `clip.exe` and an isolated `browxai init` in a path with spaces. It needs no administrator rights, writes no registry keys, and redacts user paths and secrets from its reports. It is not verified on Windows hardware.
- A Windows guide on the site, `guides/windows` (`website/src/content/docs/guides/windows.md`), linked from the Guides sidebar. It says what works on Windows today (the stdio server, `init`, `doctor`, `browxai chrome`, the clipboard), what is refused and why (`serve` and the pipe clients, `windows-app` sessions and `desktop helper install`, until a signed helper pin exists), what the Windows app and the Microsoft Store route are and that no installable app exists, the known limits, and where the QA smoke runner and the manual checks are. Docs only. Nothing on it is verified on Windows hardware.
### Fixed
- Docs and help text now say that `browxai serve` is refused on Windows, and that the pipe clients (`bridge`, `call`, `tools`, the SDK's `pipe://`) refuse a named pipe, until a signed helper pin exists. The `browxai serve` usage text no longer shows a Windows pipe example that always exited 2, and `browxai --help`, the tool reference, the bridge and shell route guides and the threat model say the same. The threat model and tool reference also say that `BROWX_DESKTOP_HELPER_PATH` and `BROWX_DESKTOP_HELPER_PIPE` do not unlock a `windows-app` session: the connector ignores the first, and the second needs the pinned helper too.
- On Windows, a `BROWX_WORKSPACE` or `BROWX_DEFAULT_PROFILE` directory that browxai creates outside `%USERPROFILE%` and `%LOCALAPPDATA%` now gets an ACL for the current user only, set with System32 `icacls.exe` for the user's SID as System32 `whoami.exe` reports it. When the SID cannot be read, `icacls` does not run. When that or `icacls` fails, the start logs the `icacls` command to run by hand and goes on. An existing workspace or profile directory outside those folders keeps its ACL, and the start warns about it. Creating a default profile directory no longer fails on NTFS, and existing directories there no longer get a warning about POSIX mode bits.
- On Windows, a stale Chromium `lockfile` left by a crash no longer blocks a persistent session. browxai now treats the profile as in use only while another process holds the file open. Renames of `config.json`, the setup record and profile snapshots retry a few times when antivirus or an indexer holds the file for a moment.
- On Windows, credential CLIs installed as npm `.cmd` shims (such as `bw.cmd`) now run. browxai runs the shim's script with `node.exe`, and runs any other `.cmd` or `.bat` shim through System32 `cmd.exe` only when no argument holds a cmd metacharacter. `browxai plugin` finds `pnpm` and `npm` the same way. A credential CLI is always started by absolute path: a bare name is looked up on absolute `PATH` entries only, and with no match the call fails as not installed. Windows never gets the chance to search the current directory.
- On Windows, `browxai chrome stop` reads Chrome's full command line in UTF-8, so a profile path with non-ASCII characters still matches. It asks Chrome to close so it saves cookies and releases its profile, and forces the process tree closed only when that command line still names this workspace's profile. When only the bare `chrome.exe` image name can be read, it refuses to stop the process at all.
- On Windows, the `browxai doctor` desktop rows run PowerShell and `whoami.exe` by absolute System32 path, where they ran bare `powershell.exe` and `whoami`. Their probes no longer flash a console window, and PowerShell gets 10 seconds to start. The session row warns over SSH even when `SESSIONNAME` is set, and no longer warns in Windows Terminal or the VS Code terminal, which leave `SESSIONNAME` unset.
- On Windows, the `clipboard` copy and cut chords run `clip.exe` from System32 and send it UTF-16LE, so accented and non-Latin text arrives intact.
- On Windows, stopping a native Android recording signals that recording's on-device `screenrecord` process, so the MP4 is finished and other recordings keep going.
- On Windows, `browxai serve`, the stdio server and `browxai bridge` also stop cleanly on Ctrl+Break. The bridge names ignored `BROWX_*` settings whatever their letter case.
- On Windows, `powershell.exe`, `taskkill.exe`, `tasklist.exe`, `icacls.exe`, `whoami.exe`, `cmd.exe` and `clip.exe` resolve through one checked `SystemRoot` path, which the `browxai doctor` windows-app row already used for PowerShell. They are not looked up on `PATH` or in the current directory.
- On Windows, `browxai init` writes MCP entries that run `node.exe` and `dist\cli.js` by absolute path. MCP clients start their server without a shell, and Node 22 and later refuse to start npm's `browxai.cmd` that way (`EINVAL`). From the npx cache the user-level entries run `node.exe` with npm's `npx-cli.js`, or the `npx.cmd` beside node through `<SystemRoot>\System32\cmd.exe /d /c`. With neither, init writes no user-level entry and prints how to add one by hand. A runtime launcher that is a `.cmd` or `.bat` is wrapped the same way, only when its path has no space and no `cmd.exe` metacharacter, and init refuses it otherwise. No entry or printed hint names a bare `cmd` or `npx`, which Windows searches for in the working directory first.
- On Windows, `browxai init` resolves relative, drive-relative (`C:proj`) and UNC workspaces to absolute Windows paths, reads `PATH`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA` and `CODEX_HOME` case-insensitively, splits `PATH` on `;` and skips relative entries, and finds Cursor under `%LOCALAPPDATA%\Programs\cursor`. It prints the Claude Code and Codex lines for PowerShell, and each `BROWX_WORKSPACE` command for PowerShell and for `cmd.exe`. When the path holds a `%`, the `cmd.exe` lines are left out and a warning says why. A user-level config rename that hits a transient `EPERM`, `EBUSY` or `EACCES` is retried up to 4 times. The smoke check passes `ProgramFiles(x86)`, `WINDIR`, `COMSPEC`, `TMP` and `PATHEXT` to its server, and Ctrl+Break stops it. macOS and Linux are unchanged.
- Run from the packaged Windows app, `browxai init` writes the user-level entries the app's MCP Clients pane writes: the app's `Resources\bin\browxai.exe` with `bridge`. The pane then shows those clients as connected.

## [0.31.0] - 2026-12-12

**Upgrading from 0.30.0.** Default tool behavior is unchanged: the default tool profile is still `full`. `core` and `agy-compact` gain `tool_catalog` `load`, which adds omitted tools to the listing while the server runs. A plugin tool that declares more than one capability is now left out of `tools/list` under `toolList: "enabled"` when any of them is off.

### Added

- A reference compose file, `deploy/compose.yaml`. It builds the reference image at a browxai version you name (`BROWXAI_VERSION` has no default) and runs one `browxai serve --socket` daemon from it. The container runs as the image's non-root user with a read-only root filesystem, every capability dropped, `no-new-privileges`, a 512 MB `noexec,nosuid,nodev` tmpfs for `/tmp`, a named volume for the workspace, and limits of 512 processes, 2 GB of memory, 1 GB of shared memory and a 10 MB log cap. It publishes no port, holds no secret, and sets the default capability set (`read,navigation,action,human`) and `BROWX_CHROMIUM_SANDBOX=off` on purpose. An MCP client starts the stdio bridge inside it with `docker exec -i browxai-reference browxai bridge`. The containers guide has a new section for it, and says plainly that with Chromium's sandbox off a renderer exploit runs as the daemon's user and can reach the socket, the workspace and any network the container can, so the container should have no route to internal services. No tool, capability or default changed.
- A release smoke test for that image, `test/scripts/reference-deployment-smoke.sh --version X.Y.Z`, and a `reference-deployment-smoke` workflow that runs it from the Actions tab. It builds the image from the published package, runs one named container with the compose file's settings and no network, and checks `browxai --version`, `browxai doctor --json` (the `runtime` and `node` rows must be ok, every other row is printed only) and an `open_session`, `navigate` and `snapshot` on a page the container serves to itself. It stops with one plain line when the registry does not serve the version yet or when the version needs a different Playwright than `deploy/Dockerfile`. The workflow runs by hand only, never on a push, pull request or tag, uses no secret and creates no tag or Release. The workflow ran once by hand against the published 0.30.0 and passed (GitHub Actions run 48917091032): `browxai --version` reported 0.30.0, and a headless `open_session`, `navigate` and `snapshot` worked.
- A "Watch a session and answer its prompts" section in the containers guide. It says that the reference container has no way for a person to answer `await_human` or a confirmation hook, how to turn on `operator-channel` and `live-view` for it (a compose override, a socket directory in the workspace volume, a token), and that browxai ships no listener program for Linux or containers and no way to send a person's clicks or keystrokes into the page. It has not been run inside the container. No tool, capability or default changed.
- Lazy tool loading under the `core` and `agy-compact` profiles. `tool_catalog` takes a new optional `load` argument, a list of tool names, and adds them to `tools/list` while the server runs, with no restart. The server then sends `notifications/tools/list_changed`, so a client that honours the notice lists them on its next `tools/list`. The reply names the tools it added (`loaded`) and the ones already listed (`alreadyListed`). Only a tool whose capability is on can be loaded: a load that names one whose capability is off, or a name that is no tool, is refused whole and loads nothing, in either `toolList` mode. A plugin tool needs every capability its plugin declared, and one call takes at most 200 names. A loaded tool runs through the same capability gate as before and stays listed until the server stops. In a `browxai serve` daemon a load shows in every connected client's listing and each client gets the notice. The daemon marks loaded tools with `_meta["browxai/loaded"]: true`, so a `browxai bridge --tool-profile core` or `agy-compact` projection keeps them. The `full` profile, the default, is unchanged.

### Changed

- `deploy/Dockerfile` pins its Playwright base image by digest as well as by tag, requires the browxai version as the build argument `BROWXAI_VERSION` (a build with none stops with a message, and the old default of `latest` is gone) and puts the installed `browxai` command on `PATH`. The entrypoint is unchanged.

### Fixed

- With `toolList: "enabled"`, a plugin tool that declares more than one capability is left out of `tools/list` when any of them is off. Before, only the first declared capability was checked for the listing, while the call-time gate checked them all.

## [0.30.0] - 2026-12-11

**Upgrading from 0.29.1.** Default tool behavior is unchanged. In `Browxai.app`, the Desktop Apps list is now called "Apps that open without asking". Every other app is still allowed and asks you first, blocked apps stay blocked, and you can now put a high-reach app such as a browser on the list from Settings, behind one authentication for that change. The Updates section draws the release notes as formatted text and says plainly why a check found nothing. The offline replay player can run panels, and a panel that is not part of browxai asks you before it runs. `browxai plugin init <name>` creates a plugin package. The Linux installer now checks that the bundled Node starts and names a missing system library. The Windows app is not released as an installable app yet: this release carries its foundations, settings window, first-run wizard and unsigned packaging templates.

### Added

- On macOS, a signed high-reach app such as Arc (a browser), a terminal or a password manager can be added to the list of apps that open without asking from Settings > Desktop Apps, through the picker. The sheet says in plain words that agents can control the app and read what is on its screen, and one Touch ID or login password check, bound to that exact change and usable once, signs it. The entry is saved as added from Settings. From then on the app opens with no prompt, and each open writes an audit line and shows a passive notice. A block list entry still wins, and with no human channel the app still refuses with `desktop-app-needs-person`.
- Settings > Desktop Apps rows show "Broad access" for a high-reach app and "Still asks each time" for a high-reach app listed only through `BROWX_DESKTOP_APPS`. A change Settings refuses (unsigned app, developer tool, duplicate, full list, unusable file) now says why.
- `browxai plugin init <name>` writes a new plugin package: a manifest in `package.json`, a typed schema file, `register(api)` with one tool, a unit test, a README, a changelog and a `tsconfig.json`. It checks the name with the same npm package-name rules the plugin loader uses, takes the tool namespace from the name (or `--namespace`), refuses the `@browxai/` scope, and writes into a new or empty directory only. It refuses a non-empty directory, a symlink as the target or on the way to it, a `..` in `--dir`, a Windows device name (`con`, `nul`, `com1`) or a drive-relative path such as `C:foo` as the directory, and the package name `~`. It checks the target again right before the first write, and a failed write removes only the files it created. The printed commands are shell-quoted. It opens no connection and installs nothing, so you run `pnpm install` and `pnpm build` yourself. The "Your first plugin in ten minutes" guide now starts from it.
- A community plugins page (`docs/plugins-community.md`, published at `/plugins/community/`) with the entry format for listing a plugin, what a listed plugin has to disclose (capabilities, network access, install scripts, dependencies), and how to submit one by pull request. It lists the four plugins in this repository and no third-party plugin.
- Windows x64 helper release pipeline prep (RFC 0027): added a gating `check-workflow` job and an unsigned single-runner deterministic `build-windows-x64` job (`windows-latest`, `--locked`, MSVC `/BREPRO` double-build, workflow-artifact-only 14-day retention with SLSA provenance on the unsigned bytes, zero CI signing secrets, unsigned Windows files excluded from public GitHub Releases) to `.github/workflows/helpers.yml`, extracted deterministic `HELPER_PINS` snippet generation into `scripts/render-helper-pins-snippet.mjs` targeting `src/util/helper-pins-data.ts` (strict GitHub release URL pinning, PE32+ Authenticode certificate-table verification, unsigned-digest refusal, keeping `"win32-x64": null` until off-CI signing and hardware TPM verification complete), hardened `scripts/check-helpers-workflow.mjs` with a real YAML 1.2 parser, and updated `docs/ai-context/release-process/helpers-release.md`.
- Replay player panels. The offline replay player now runs panels written as a JSON manifest with the script and style embedded. A panel that is not part of browxai asks you first: the player shows its title, author, event types and tier, and runs nothing and sends it nothing until you choose Run. Each panel runs in a sandboxed frame with no network access and no `eval`, reads only the event types its manifest declares, and a malformed or oversized manifest is refused with the reason while the replay keeps playing. The sandbox cannot stop every way a page can send data out: a WebRTC probe, a connection hint or a refused frame navigation can still reach a host name, so a panel can leak a few bytes through the name. Open panels only from sources you trust. Drop a panel's `.json` file onto the player to add a tab, or build it into the file. Every player gets a new Elements tab that lists the page elements the agent acted on, and `pnpm build:player` also writes a response-times example panel to `dist/player/panels/`. No tool or capability changed. The player file grows from about 330 KB to about 800 KB (805 KB in this build), because it now carries the manifest checker. The manifest format and how to write a panel are in the plugin authoring guide.
- Linux tarball installs are recognised. `browxai doctor` shows a `runtime` row that reads "Linux release tarball (<version>). Upgrade by re-running install.sh." and no longer suggests `browxai runtime install`, which cannot work on the bundled Node because it ships no npm. Every `browxai runtime` command run from such an install exits 2 and says to re-run `install.sh`, unless `BROWX_RUNTIME_NODE` is set. `browxai setup` and `doctor --fix` now treat the `browxai` link that `install.sh` makes (`bin`, `current/bin` and `versions/<v>/bin` under `$XDG_DATA_HOME/browxai`, default `~/.local/share/browxai`) as browxai's own, so switching between that install and an npm runtime replaces the link instead of reporting it shadowed. A test keeps this list in step with `install.sh`.
- A `linux-artifact-dry-run` workflow (RFC 0026). It builds the Linux x64 tarball and installs it with the unmodified `scripts/install.sh` in a throwaway Debian container that has no Node, no npm and no sudo, over loopback HTTPS with a test CA and a stub `gh`. It runs on push to `main` for the Linux artifact files and by hand, never on a pull request or a tag, and uses no secret. It also checks the `--signer-workflow` value in `scripts/install.sh` against `gh attestation verify --help`. The value already had the form `gh` documents, so the installer did not change.
- Windows native app foundations: hardened named pipe, sealed key store, tray host, and prompts added as shared libraries and an app project (not yet released as an installable app).
- Windows companion settings window with all 16 panes (Overview, Health, Capabilities, Desktop Apps, Approvals, Sites, Browser, Attach, Phones, Credentials, Storage, Diagnostics, Tools, MCP Clients, Advanced, General), sealed v2 settings writer, delete-both TPM key-family reset flow, direct MCP client configuration with owner-only backups, surgical `config.json` capability repair, containment-verified log reveal, and read-only installed-apps picker (foundation code, not yet released as an installable app).
- Windows First-Run Experience Wizard (RFC 0028 Slice W4, RFC 0024 S11 to S13 parity): shared `SetupRecordModel` and `CommandLinkModel` verified against all shared golden fixtures, 6-step Windows `WizardStateModel` omitting the macOS-only desktop permissions step cleanly, owner-only `D:P` NTFS `SetupRecordFileAdapter` and Win32 Known Folder `WindowsCommandLinkAdapter`, flat solid-surface WinUI 3 `WizardWindow` with isolated `WizardExamplePromptDialog`, owner-proof + compare-before-write consent gate for enabling `native-desktop`, default-on first-run auto-open, tray and General settings reopen entry points, and localized English and Spanish (`tú`) catalogs.
- Windows unsigned MSIX packaging, Store templates, and `browxai doctor` `windows-app` check (RFC 0028 Slice W5): added placeholder `packaging/windows/Package.appxmanifest.template` (`rescap:runFullTrust` only, `StartupTask`, `AppExecutionAlias`, zero WebView2, package-private `LocalCache` virtualization), brand MSIX PNG assets, verified `win-x64` Node 26.13.1 SHA-256 entry in `packaging/node-pins.json`, thin Rust `browxai-cli-shim` launcher stripping `NODE_*` injection environment variables (matched in `DaemonSupervisor`), unsigned MSIX packager `scripts/windows/build-msix-unsigned.ps1` (SDK-pinned `MakeAppx.exe`, `-PackFromStaged`, `-ReleaseMode`), strict XML payload auditor `scripts/windows/verify-msix-payload.mjs`, optional placeholder winget manifest templates, informational/warn-only `windows-app` row in `browxai doctor`, Microsoft Store submission runbook (`docs/windows-store-submission.md`, zero CI signing secrets), threat-model rows `W-T1` through `W-T9`, and manual Windows 11 QA checklist (`docs/ai-context/testing/windows-manual-checks.md`).
- `Browxai.app` Diagnostics and Tools settings panes (RFC 0023 Slices S9 Tools and S11 Diagnostics):
  - **Diagnostics pane:** manage session diagnostic log retention (`BROWX_DIAGNOSTICS_RETENTION_DAYS`, in days, with `0` keeping all diagnostic folders) and view the read-only daemon log file path with symlink-safe Reveal in Finder and Copy path buttons.
  - **Tools pane:** choose the MCP tool listing profile (`full`, `core`, or `agy-compact`), tool list mode (`enabled` or `all`), strict `extract` source hint key validation (`BROWX_EXTRACT_STRICT`), and enabled plugin npm package names (`BROWX_PLUGINS`) with workspace `plugins.json` visibility, inherited launch-environment attribution in confirmation sheets, and owner authentication (`OwnerAuthProof`) for adding plugins.
  - Both panes use the existing v2 HMAC-sealed `daemon-settings.json` writer, fresh PID-matched `daemon-effective.json` launch-environment resolution, `BROWX_CONFIG_READONLY` fail-closed guards, and localized English and Spanish (`tú`) catalogs.

### Changed

- On macOS the Desktop Apps list is now called "Apps that open without asking" (Spanish: "Apps que se abren sin preguntar") everywhere it shows: Settings, the picker, the prompt checkbox ("Don't ask again for <app>"), notices, the approvals text and the settings search. The pane says that every other app is still allowed but asks you first, and that blocked apps stay blocked. The rules did not change. Windows copy that shares these catalog keys picks up the same words.
- The Updates section in `Browxai.app` Settings draws the release notes instead of showing raw Markdown. Headings, bullet and numbered lists, bold, italic and code spans look as they should and no `**`, `###` or backticks are left. A link shows its text and its address as plain text and opens nothing, an HTML tag stays as typed, and long notes are cut at 8,000 characters with a line that says so. The button that opens the release page now reads "Open release page".
- The Updates section says where an update stands in plain words, in English and Spanish. An available update shows its version, its release date and what to do: this version of the app cannot install updates yet, so download it from the release page and replace Browxai in Applications. A check that could not finish says what happened and what to do, with no status numbers or error names, and offers the release page.
- The macOS setup wizard, command-line tool step, first-run state, and Health view now follow the app language in English and Spanish (169 localized strings in `wizard.*`, `first-run.*`, and `health.*`).

### Fixed

- Check for Updates in `Browxai.app` no longer says "up to date" when it could not tell. A release that is newer but has no download this copy accepts (a copy built as a universal app finds only the Apple silicon and Intel zips), an answer that cannot be read, and a newer version that already ran on this Mac now each say so and offer the release page.
- After you install a newer version by hand, the Updates section no longer keeps saying that the last check "found a newer version". It says the check is from before this start, and the app checks again 10 minutes after launch.
- The pane title in the macOS Settings window was partly hidden under the toolbar. The content now starts below it.
- The Linux installer checks that the bundled Node starts before it switches to the new version. On a minimal image without `libatomic` (a fresh `debian:bookworm-slim`, for instance) the installer used to report success for a Node that could not run. It now stops, names the missing system library and the package to install (`libatomic1` on Debian and Ubuntu, `libatomic` on Fedora and RHEL), exits 1, and removes what it staged. An earlier install stays as it was. Any other failure to start prints Node's own message. The getting-started pages list the system libraries the bundled Node needs, and the container test now installs without `libatomic` first, then with it.
- On macOS, when `daemon-settings.json` fails closed (unreadable or invalid), the launcher now preserves an inherited `BROWX_CAPABILITIES` value that is equal to or stricter than the default capability set (`read,navigation,action,human`), instead of resetting it to the full default set. Absent, wider, retired, or invalid inherited `BROWX_CAPABILITIES` values still reset to defaults.
- Enforced strict lowercase npm package-name validation (`npm-package-name-list`) for `tools.plugins`, `BROWX_PLUGINS`, and `<workspace>/plugins.json` across both `Browxai.app` and the daemon plugin loader (`src/plugin/resolver.ts` and `src/plugin/validate.ts`), rejecting path traversal (`..`), absolute paths, backslashes, and non-package specifiers (`file:`, `git+`, `https:`) fail-closed.

### Security

- Windows `browxai serve` refuses an unhardened pipe and stays unavailable until a helper pin exists; Windows approval prompts follow the same person-on-every-open rule with Deny as the default action.
- Windows Always Allow (P8) persistence gated dynamically by live seal store health, Settings UI availability, and read-only lock, backed by single-use digest-bound owner authentication proofs and single-entry persist grants; third-party MCP client config DACLs preserved while backups enforce owner-only NTFS ACLs and hardlink/reparse refusal.
- Aligned Windows `aumid:` identity parsing and comparison across the daemon (`desktop-identity.ts`) and `Browxai.Core`: tightened both parsers to the ASCII MSIX/AppxManifest grammar (`<PackageName>_<13-char PublisherId>!<ApplicationId>`), unified ASCII-only case folding for allowlist, permaban, settings deduplication, and prompt-cooldown matching while preserving original spelling, and pinned cross-runtime parity with a shared golden fixture (`test/fixtures/desktop-identity/cases.json`).

## [0.29.1] - 2026-12-10

**Upgrading from 0.29.0.** Default behavior is unchanged. `Browxai.app` gains Approvals and Sites panes in its window, and the status panel footer (version, Open Browxai, Quit) follows the app language, English or Spanish. `https://browxai.com/install.sh` now redirects to the Linux and server installer of the latest release, and the getting-started pages show it as download, check, then run. The Windows app design (RFC 0028) now targets Microsoft Store MSIX. It is a design draft only, and nothing for Windows ships in this release.

### Added

- `Browxai.app` Approvals and Sites panes (RFC 0023 Slice S7): manage confirm hooks (`confirmHooks`) in the Approvals pane and allowed origins (`allowedOrigins`), blocked origins (`blockedOrigins`), and extra navigation schemes (`navigateExtraSchemes`) in the Sites pane with plain English and Spanish labels, read-only inherited launch environment tags, source indicators, and live daemon-effective state. Every write runs through the registry write gate (strictest across raw file bytes, sanitized base bytes, and effective displayed lists) with single-use digest-bound `OwnerAuthProof` (Touch ID or login password) for widening changes, fail-closed refusal when inherited launch environment values fail strict validation or the Keychain seal cannot be read, and atomic mode `0600` settings writes with backup and daemon restart.
- Design only, no code: a Windows native app and system tray, written up in `docs/rfcs/0028-windows-native-app.md`, distributed as a Microsoft Store MSIX. Microsoft signs the package on submission, so browxai holds no Windows signing certificate for the app, and updates come through the Store. Baseline smoke verification notes for the Windows dev host are in `docs/ai-context/investigations/2026-12-09-windows-dev-host-baseline.md`. Nothing here has run against the Store yet.
- `https://browxai.com/install.sh` and `https://browxai.com/install.sh.sha256` now redirect (HTTP `302`, never cached, no proxying) to the `install.sh` and `install.sh.sha256` attached to the latest stable GitHub release, which is the stable address RFC 0026 planned for the Linux and server installer. The getting-started pages, in English and Spanish, gain an "Install on Linux and servers" section that shows the download, check (`sha256sum -c install.sh.sha256`), then run form and says what the installer does: no `sudo`, an install into `~/.local/share/browxai`, a `browxai` link on `PATH`, and SHA-256 plus `gh attestation verify` checks when `gh` is available. The pipe-to-shell one-liner is not advertised, and macOS keeps using the app. The 0.29.0 installer entry said the script was not advertised yet, and this entry supersedes that line.

### Changed

- Localized the macOS status panel footer (`Version ...`, `Open Browxai`, `Quit`) through the shared English and Spanish app catalogs (`popover.footer.*`).

## [0.29.0] - 2026-12-09

**Upgrading from 0.28.1.** Default browser servers (`read,navigation,action,human`) are unchanged, and an MCP client that spawns `browxai` with piped stdio starts the server as before. Intel Mac: the app ships per architecture from this release, an Apple Silicon zip (`browxai-<version>-macos-arm64.zip`) and an Intel zip (`browxai-<version>-macos-x64.zip`), and the Homebrew cask picks the right one. Behavior changes to know. With `Browxai.app` running and desktop apps on, an app on neither list now asks a person (Touch ID or the login password) instead of refusing, and high-reach desktop apps (browsers, terminals, password managers) can now be saved with "Always allow": they still ask the first time, with owner authentication, then open without a prompt, with no expiry, a notice on each use, and removal in Settings. A macOS desktop session on System Settings now refuses with `desktop-app-permabanned`, and Finder joins the high-reach list. `browxai setup` and the `Browxai.app` setup wizard are new, and `browxai doctor` reports findings with codes. Run by a person in a terminal, `browxai` with no arguments now shows a short menu. The opt-in `agy-compact` tool profile (`BROWX_TOOL_PROFILE=agy-compact`) lists the 24 core tools, plugin tools and `tool_catalog` with trimmed descriptions for tight-budget MCP clients such as Antigravity ACP; the default profile is unchanged.

### Added

- High-reach "Always allow" with no expiry, per-use audit line, and passive notice (RFC 0025 Slice P8): signed table-listed high-reach desktop apps (browsers, terminals, script editors, password managers, file managers, installers, remote access, and security tools) can now be added to Permanent Allow from the approval prompt (with the category risk warning, high-reach help text, and mandatory owner authentication) or from Settings > Desktop Apps (with digest-bound `OwnerAuthProof` and write-time uncached signer re-inspection). Unsigned/ad-hoc apps, Browxai itself, built-in blocked apps (System Settings, SecurityAgent, etc.), structural-only `public.app-category.developer-tools` apps not on the high-reach table, and migrated v1 high-reach entries (`via: "migrated"`, kept on R7) remain non-rememberable or prompted until explicitly verified. Silent R5 opens and launches require an active authenticated `desktop-prompt-v2` app channel (refusing with `desktop-app-needs-person` when headless, disconnected, or on a pre-v2 channel), run full macOS kernel-backed signer and `teamId` re-verification (`allowHighReach: true` is passed only on verified R5 entries), write the stderr audit line `desktop open <identity> via always-allow (<category>)` on every R5 open and launch (plus `desktop launch <identity> via always-allow (<category>): verification failed` if a post-launch PID check fails), and emit `desktop-open-notice` so the macOS app updates its status-item feedback row (with an Open Settings button) and posts a passive `UNUserNotificationCenter` notification naming the app display name on every R5 use without coalescing suppression.
- Opt-in `agy-compact` tool profile (`BROWX_TOOL_PROFILE=agy-compact`, `toolProfile: "agy-compact"`, and `browxai bridge --tool-profile agy-compact`) for tight-budget MCP clients such as Antigravity ACP. Lists the 24 core tools, plugin tools, and `tool_catalog` (<= 30 tools) with concise descriptions and prose-stripped JSON Schemas so every serialized tool descriptor fits within 1,100 UTF-8 bytes while preserving all JSON Schema validation keywords, input validation semantics, and capability gates identically. Works on standalone `browxai`, `browxai serve --socket`, and as a client-side `tools/list` projection in `browxai bridge` over a shared full daemon (intersecting with the daemon's advertised tools and leaving `tools/call` untouched). Default, `full`, and `core` profiles are unchanged.
- macOS Settings > Desktop Apps two-list management UI (RFC 0025 Slice P7): Permanent Allow (`Always Allowed Apps`) and Permaban (`Blocked Apps`), each with search, calm empty states, app icons, display names, read-only launch environment tags, conflict indicators, last-used date/time from `desktop-app-usage.json`, Remove, Revoke all (file entries only), a single built-in bans summary line, seal-state and live-sync notices, and an installed-app picker backed by verified bundle facts with no free-text identity input. Adding to Permanent Allow and unblocking a Permaban entry require owner authentication before sealing and pushing live `desktop-lists` frames; narrowing actions require none. Flipped `desktopAlwaysAllowOfferEnabled` to `true` (high-reach apps are covered by the high-reach entry above). Bound verified signer `teamId` (`"apple"` or 10-character Apple Team ID) onto `desktopAlwaysAllow` entries under `browxai-desktop-lists-seal-v4`, handed off via `BROWX_DESKTOP_APPS_TEAMS` and live `desktop-lists.alwaysAllowTeams`, and re-verified the macOS code signature and signer team fail-closed on silent R4 opens and launches (downgrading mismatches to a non-rememberable prompt or `desktop-app-needs-person` with a value-free `desktop-allow-signer-mismatch` warning).
- A built-in block list for the desktop engines. A session open, `desktop_app_launch` or `desktop_app_quit` on one of its apps refuses with the new code `desktop-app-permabanned`, before `BROWX_DESKTOP_APPS` is read and before anyone is asked, and listing the app there changes nothing. It covers macOS System Settings (`com.apple.systempreferences` and the `com.apple.settings` and `com.apple.preference` families), `com.apple.SecurityAgent`, `com.apple.LocalAuthentication.UIAgent`, `com.apple.UserNotificationCenter`, `com.apple.CoreServicesUIAgent` and `com.apple.loginwindow`; Windows `consent.exe`, `CredentialUIBroker.exe` and `LogonUI.exe`; and the Linux polkit agents (`polkit-gnome-authentication-agent-1`, `polkit-kde-authentication-agent-1`, `lxpolkit`) and portal dialog hosts (`xdg-desktop-portal-gnome`, `xdg-desktop-portal-kde`). `desktop-app-self` now covers every macOS id in the `com.kalebtec.browxai` family (the id or the id followed by `.`) and the desktop helper's executable on Windows and Linux. A blocked app is left out of `desktop_app_list`. Both refusals name the app by its display name, or "that app", and carry the identity in a new `detail` field (`identity`, `list`, `listed`) on the `open_session` and `desktop_*` result. The table and its near misses are pinned in `test/fixtures/desktop-permabans/seed.json`.
- Linux and server installer (`scripts/install.sh`) for Linux `x64` and `arm64` without `sudo` (it ships with this release: `release.yml` attaches a version-stamped `install.sh` to the GitHub Release next to the Linux tarballs, their `.sha256` files and their `actions/attest-build-provenance` attestations, see the next entry; README and the site do not advertise it yet, and `browxai setup` on Linux prints its download URL without running it). It refuses root (`id -u == 0`, pointing container users to `npm`), an unowned `$HOME`, shell metacharacters (including `:`) in `$HOME` or `XDG_DATA_HOME`, and unsafe install-tree ownership or ancestry; installs into `${XDG_DATA_HOME:-$HOME/.local/share}/browxai` (ignoring empty or relative `XDG_DATA_HOME`); requires `curl` over HTTPS only (`--proto '=https' --proto-redir '=https' --tlsv1.2`) with a final-host allowlist; verifies embedded default SHA-256 constants (or the release `.sha256` file for `--version` or empty placeholders, warning plainly whenever the checksum is not independently pinned) and `gh attestation verify` (probing `--source-ref` support first, checking `gh auth status --hostname github.com`, and pinning `kalebteccom/browxai/.github/workflows/release.yml`); inspects `tar -tzf` and `tar -tvzf` fail-closed with line-count parity (rejecting absolute paths, `..`, `" link to "` hardlinks, devices, FIFOs, and unsafe or ambiguous symlinks) and extracts with `--no-same-owner --no-same-permissions` inside a `umask 077` `mktemp -d` directory with `EXIT`/`HUP`/`INT`/`TERM` cleanup of temp and staging dirs; swaps `current` atomically before deleting replaced versions; validates `--version` against `^[0-9]+\.[0-9]+\.[0-9]+$`; refuses when `CI` is set or on unsupported systems (pointing macOS users to `Browxai.app` and the Homebrew cask); supports `--dry-run`, `en` and `es` catalogs kept in lockstep with `src/i18n/catalog-{en,es}.ts`; and links `browxai` using a POSIX shell port of the `PATH` link rule tested against all 20 golden cases in `test/fixtures/command-link/cases.json`. Added threat-model rows `I1` to `I4` in `docs/threat-model.md` and the clean-Linux manual checklist in `docs/ai-context/testing/linux-installer-manual-checks.md`.
- Linux and server release files, built by `release.yml` for each stable tag (RFC 0026). `build-linux-artifact` builds `browxai-<version>-linux-x64.tar.gz` and `browxai-<version>-linux-arm64.tar.gz` on native runners with `scripts/linux/build-tarball.sh`: the `dist/` the `reproducibility` job checked, hoisted production `node_modules` with no symlink and no native code, and a bundled official Node.js 26.13.1 pinned by SHA-256 in `packaging/node-pins.json` (so a host needs no Node). Each tarball is packed twice and compared byte for byte, then `bin/browxai --version` runs from it. `stage-linux-installer` stamps `scripts/install.sh` with the version and both tarball digests. `attest-linux-release`, behind the `release` environment and after the registry publish, checks every digest and attests the tarballs, `install.sh` and the per-artifact SBOMs with `actions/attest-build-provenance` (it holds the OIDC token and `contents: read`). `publish-linux-release` then holds `contents: write` and no OIDC token: it uploads only when the files' listing digest equals the one the attest job recorded, refuses to overwrite an existing asset, and attaches eight files to the GitHub Release: the two tarballs, their `.sha256` files, two `.sbom.cdx.json` files (production packages plus the Node binary), `install.sh` and `install.sh.sha256`. No new secret. A prerelease tag builds none of it, since the installer takes strict `X.Y.Z` versions. Threat-model rows `L1` to `L7`.

- `browxai setup` walks a machine through first-run setup in numbered steps: personal computer or server, an offer of the Mac app, the service, a `browxai` command on `PATH`, a browser, your AI tools, consent for desktop apps and the macOS permissions (on a Mac), and a final check. Each step reads its state from the machine, so a finished step says so and a half-done setup resumes where it stopped. Back keeps what you picked, and Leave saves your place and prints how to continue. Flags: `--yes` takes every default with no prompts (it is required when stdin is not a terminal), `--device <personal|server>`, `--clients <list>`, `--lang <en|es>`, `--verbose` and `--json` (one JSON event per line, no prompts). Choosing "Set up browxai" in the no-argument menu starts it. The command and the Mac app write one shared setup record, so a step done in one shows as done in the other.
- `browxai doctor` names each problem with a stable code (30 findings, among them `service.not-running`, `helper.not-running`, `permission.accessibility-missing`, `command.not-on-path`, `client.entry-stale` and `settings.file-invalid`), each with a plain title and a next step. Before setup has run, the summary leads with a line that points at `browxai setup`. `--json` gains a `findings` array next to `checks`. `--fix` walks the fixable findings in a terminal, and `--fix <code>` runs one local fix; an explicit code counts as consent for creating a command link, restarting the service or helper and opening System Settings, while rewriting an AI tool's config or replacing an existing command link always asks in a terminal first. `--fix` cannot be combined with `--json`. `--lang <en|es>` sets the output language.
- `Browxai.app` opens a setup wizard at launch until setup is done (and again from "Review setup"): welcome, service, AI tools, desktop apps, macOS permissions, command line tool and done. The permissions step appears only when desktop apps are on, and the command line step is skipped when the Homebrew cask already put `browxai` on `PATH`. Each step's state comes from the same findings as `browxai doctor`, Back keeps unapplied choices, and "Finish later" saves your place so the wizard does not reopen on its own. Turning desktop apps on in the wizard goes through the same owner authentication as the Settings pane. The permissions step asks for Accessibility and Screen Recording one at a time, and "Show an example" opens a sample approval prompt marked "Example" that sends and records nothing. Done reads "You're all set" only when every required step is done, and "Almost there" with a button for each open item otherwise.
- The wizard's command line tool step installs `browxai` onto your `PATH` from the signed `Browxai.app` in Applications, checking the folder is safe first and leaving an existing `browxai` it did not make alone unless you confirm replacing it. It shows the export line to paste when the folder is not yet on `PATH`, and it keeps a record so removing the app can remove the link. Client snippets use the short `browxai` name.
- Desktop apps ask by default. With `Browxai.app` running and `native-desktop` on, an app on neither list no longer needs an entry on `BROWX_DESKTOP_APPS`: opening or launching it asks a person, who answers with Touch ID or the login password, and Deny is the default button. The prompt names the app, says whether Apple, a named developer or nobody signed it, and carries an unchecked "Always allow" box for ordinary apps (an unsigned app never gets the box). Approved with the box clear, the open is allowed once and the next open asks again. High-reach apps (browsers, terminals, password managers and similar) ask the first time with owner authentication, and the same box saves them for good (see the high-reach entry above). Only one desktop prompt is open at a time (a second open refuses with `desktop-app-prompt-busy`), and three denials of one app within 10 minutes refuse it for 10 minutes with `desktop-app-prompt-cooldown` and no prompt. The prompt text is plain words in English and Spanish, with no paths or bundle ids. Without the app's approval channel (a standalone `browxai` or any other client) nothing changes: an empty `BROWX_DESKTOP_APPS` still refuses every app and an unlisted high-reach app still refuses.
- `BROWX_DESKTOP_PERMABAN` lists apps a person bans from desktop sessions, in the same form as `BROWX_DESKTOP_APPS` (comma separated, with the `path:` and `exe:` forms on Windows and Linux). A banned app refuses with `desktop-app-permabanned` before any prompt and beats every allow, from the settings file or the environment. It adds to the built-in block list and can never remove from it.
- The Permanent Allow and Permaban lists live in `daemon-settings.json` under `desktopAlwaysAllow` and `desktopPermaban`, and the app seals them with an HMAC. The seal key sits in a login Keychain item that only Browxai can read, and every write bumps a generation counter. A file edited by anything else, or restored from an older backup, fails the seal check, and its allows are dropped. Entries read from `BROWX_DESKTOP_APPS` stay read-only allows. A running daemon also takes list changes from the app live, with no restart, and tells the app when a saved allow was used so the app can record the last use in `desktop-app-usage.json`.
- The app's settings file `daemon-settings.json` reads through one registry of every daemon setting (name, type, limits and whether widening it needs owner authentication) and understands version 2. It gains `axTreeApps`, the apps whose web accessibility tree is on, and each entry must also be on `desktopApps`. A file that sets `desktopApps` now owns all three desktop variables, and any inherited `BROWX_DESKTOP_AX_TREE_APPS` is removed before the file's value is set. A file with a version the launcher does not know is refused, and the daemon starts with the default capabilities and no desktop app. Every write is checked by one gate built from the registry: a change that widens what an agent can reach asks for owner authentication, and a change that narrows does not.
- The Advanced pane in the `Browxai.app` window shows, read-only, the settings the daemon started with, from a `daemon-effective.json` record the launcher writes. Each row says where its value came from (the settings file, the launch environment, your saved config, the launcher or the default) and flags a saved change the running daemon has not picked up yet. A secret shows only "set" or "not set". Settings that stay fixed in code are listed as read-only rows. Nothing in it can be edited.

### Changed

- `browxai bridge` now honours `BROWX_TOOL_PROFILE` (and `--tool-profile <full|core|agy-compact>`) as a client-side `tools/list` projection and exits `2` on an unknown value; previously `browxai bridge` warned about and ignored `BROWX_TOOL_PROFILE` in a client entry.
- Official macOS `Browxai.app` downloads now ship one zip per architecture (`browxai-<version>-macos-arm64.zip` for Apple Silicon and `browxai-<version>-macos-x64.zip` for Intel), and `scripts/macos/make-cask.sh` plus `packaging/homebrew/browxai.rb` generate a dual-arch Homebrew cask (`arch arm: "arm64", intel: "x64"` with per-architecture `sha256` digests) so Homebrew selects the right zip automatically while single-zip invocations (`arm64`, `x64`, `universal`) remain supported for dev and legacy use. `scripts/macos/build-app.sh` defaults to `universal` (`arm64` and `x86_64`) for local and dev builds (`BROWXAI_ARCHS=arm64` and `BROWXAI_ARCHS=x86_64` build the thin release bundles). `scripts/macos/verify-app.sh` verifies `lipo -archs` parity across the launcher, bundled Node, and desktop helper, and inspects signatures and entitlements per architecture slice on every Mach-O file. Release instructions and install docs now cover both `arm64` and `x64` downloads.
- `browxai call` and `browxai tools` on macOS now auto-target the running `Browxai.app` daemon socket when neither `--socket` nor `BROWX_SOCKET` is set, after verifying the same owner-only non-symlink socket safety check, and print `"Using the Browxai app service."` on standard error (hiding the internal socket path unless `--verbose` is given). `browxai bridge`, `browxai tools`, `browxai call`, desktop permission errors, disabled-capability hints, and the app's Capabilities pane empty states now use plain language with stable finding codes (`service.not-running`, `service.not-answering`, `permission.accessibility-missing`, `permission.screen-recording-missing`, `helper.not-running`, `settings.saved-list-narrows`), keeping raw socket paths, errnos, `BROWX_SOCKET`, and unsafe-socket guard details behind `--verbose`.
- macOS System Settings leaves the desktop high-reach list for the built-in block list: a listed System Settings used to open after a person approved it, and now refuses with `desktop-app-permabanned`. Finder (`com.apple.finder`) joins the high-reach list as a new `file-manager` category, since it opens any file and a `.command` file runs a shell script: a listed Finder now asks a person at every session open and launch, and an unlisted Finder refuses with `desktop-app-high-reach`. The Linux `polkit-gnome-authentication-agent-1` moves from the high-reach list to the block list. The macOS fixture app's bundle id is now `com.kalebtec.fixture-macos`, outside the Browxai family.
- `browxai init` writes the short command into client entries when the first `browxai` on `PATH` is this install: `"command": "browxai"` in `.mcp.json` and in the Claude Code and Codex entries, and `browxai bridge` from the macOS app. Claude Desktop and Cursor keep the full path, since an app opened from the desktop does not see the shell's `PATH`, and an install that is not on `PATH` keeps today's form. `init` gains `--verbose`, which prints where this install, its runtime launcher and node are; the default output no longer names the launcher or the npx cache path. `browxai doctor`'s short summary prints no absolute path: a missing build reads "Some browxai files are missing, so it can't start." with the reinstall step, an unwritable workspace says so in a sentence, a macOS app with no daemon on its socket gets a plain next step, and any other path is replaced by a note pointing at `--verbose`. Its closing line suggests `browxai` in place of `npx -y browxai` when that is on `PATH`. `browxai runtime install` prints no runtime, launcher or node path unless `--verbose` is given, and `--link` shows its link as `~/.local/bin/browxai`. These lines print in English or Spanish by the locale. JSON shapes and exit codes are unchanged; the `build` and `workspace` rows in `doctor --json` carry the plain sentence, with the path only under `--verbose`.
- `browxai` with no arguments, run by a person in a terminal, shows a short menu: set up browxai, check this machine, start the MCP server here, help, and quit. It shows only when stdin and stdout are both terminals, there are no arguments and `CI` is unset, and it prints in English or Spanish by the locale. Anything else, an MCP client spawning `browxai` with piped stdio first of all, starts the server exactly as before with nothing on stdout. `browxai --stdio` forces server mode in a terminal. The menu reads one key; Enter picks the check, and `q`, Escape or Ctrl+C exit 0 with nothing more printed. "Set up browxai" starts `browxai setup`.

### Fixed

- The macOS menu bar panel now uses the system menu material and closes when you click outside it.

## [0.28.1] - 2026-12-07

**Upgrading from 0.28.0.** Default behavior is unchanged. On macOS, you can now opt an app into screen-reader accessibility mode with `BROWX_DESKTOP_AX_ENHANCED_APPS` (for example, Arc) so web check boxes and toggles can report their checked state. Apps not listed are untouched, and browxai never writes the flag while VoiceOver is running or its status cannot be checked.

### Added

- `BROWX_DESKTOP_AX_ENHANCED_APPS` turns on an app's screen-reader accessibility mode (`AXEnhancedUserInterface`) for a `macos-app` session and puts it back when the session ends. It is env-only and off by default. Every entry must also be on `BROWX_DESKTOP_APPS` and `BROWX_DESKTOP_AX_TREE_APPS`. The open prompt names the extra mode in plain words. The helper records the prior value in its journal before it writes, restores it on close, a failed open, a lost connection, Stop, `SIGTERM`, `SIGINT`, idle exit and after a crash, and never writes the flag while VoiceOver is running or when it cannot tell. When VoiceOver blocks the enable, the session shows a warning. On Arc, 0.28.0 showed no checked state on web check boxes because Chromium withholds it in its basic accessibility mode. Whether this mode restores it still needs a run on a Mac.

### Fixed

- On `macos-app`, the daemon log line `desktop: check boxes or toggles without a checked state` now also lists, for each of the first three toggles it describes, whether the toggle has a role description, its attribute names (sorted, at most 64) and up to 32 of its attributes that can hold a number or a boolean, with each one's type and, for a boolean or a number only, its value. A live Arc run read an empty string as each web check box's value. The next run's log shows the check boxes' other attributes, with no extra permission. The helper never reads the value, its description or any text, title, label, identifier or URL attribute for this, never logs a title, a label or a string, and does it once per snapshot and only for toggles that gave no state. A password field is never sampled.

## [0.28.0] - 2026-12-06

**Upgrading from 0.27.0.** Default browser servers (`read,navigation,action,human`) are unchanged. The `Browxai.app` pieces below (the approval alerts and the channel they use, the update check, the Updates section, the About Browxai and Check for Updates... menu items, and the Capabilities pane fix) ship in the separate macOS app bundle, outside the npm tarball. Behavior changes to know. A `macos-app` session on a high-reach app (a browser, a terminal, a password manager) can now be approved by a person. When `Browxai.app` starts the daemon, it hosts a private approval socket and shows a native alert for the open; Allow asks for Touch ID or your login password. The daemon waits 90 seconds for the answer. A standalone server from npm has no such channel and still refuses with `desktop-app-needs-person`, word for word as before. While the app hosts the channel, it is the daemon's only answer path, so the app also answers `await_human`, the confirm hooks, and page permission and notification prompts itself. The file-picker prompt has no operator form and stays refused. `desktop_app_launch` of a high-reach app inside a session asks for owner authentication, as an open does. A saved capability list can no longer strip `operator-channel`; `BROWX_CAPABILITIES` alone decides it. Desktop and native device engines (`macos-app`, `windows-app`, `linux-app`, `ios-app`, `android-app`) no longer take the browser profile guards, so they open alongside a browser session on the same profile. `Browxai.app` now asks the public GitHub releases API once a day whether a newer release exists. The check is on by default and can be turned off in Settings. It sends no identifiers and runs in the app only. Nothing is downloaded or installed in this release. The Browxai menu gains About Browxai and Check for Updates.... A switch in the Capabilities pane now changes what the daemon runs: turning a capability on also adds it to a saved capability list (`user.capabilities`) that left it out. `browxai serve` now always exits with status 0 within 10 seconds of `SIGTERM` or `SIGINT`. A prerelease tag now creates its GitHub Release flagged as a prerelease, so macOS app prereleases are tagged as prereleases and the app's update check and the Homebrew cask stay on the last stable version.

### Fixed

- On `macos-app`, a check box, radio button, switch or toggle that gave no state on the first read is read again, once with a single-attribute call and once for its value description, and the checked-state rule also accepts the words checked, unchecked, not checked, partially checked and indeterminate. When a toggle still gives no state, the daemon log records the count with the attribute, the call, the error name and the value type of the first three, never a title or a value. A read-only probe in `docs/ai-context/testing` shows what an app answers. Known limit: Arc (Chromium) web check boxes still show no checked state in this release. On Arc with the web accessibility tree on, every check box answers an empty value and no other attribute carries the state, so a snapshot shows the box without `checked=...`. Native AppKit check boxes show `checked=true`, `checked=false` and `checked=mixed`. Reading Chromium's state needs the app's screen reader mode, which changes how the app behaves and is not turned on yet.
- `Browxai.app` starts its background service on a fresh install. Start asked launchd to start the login agent, but nothing had registered the agent yet, so on a new Mac Start had no service to start. Start now registers the agent first when it is not registered, with the same call the Start at login switch makes, then starts it. While it runs the app shows "Starting the Browxai service". A registered agent is what Start at login shows as on, so the switch reads on afterwards; turning it off works as before. When macOS needs your approval, the app says "macOS needs your approval: open Login Items" with an Open Login Items button, in the popover, the welcome and the Overview. A failure is one plain sentence that names what failed. The agent and what it runs are unchanged.
- On `macos-app`, two actions in a row no longer refuse each other with `desktop-human-active`. The macOS idle time also counts the events the desktop helper posts, so a click followed by a key chord within `BROWX_DESKTOP_HUMAN_IDLE_MS` read the click as a person. The helper now records the time of each event it posts and counts an HID event within 100 ms of one of them as its own. Any other mouse or keyboard event still pauses the session at the next check, including one between two of the helper's events. A person's event inside one of those 100 ms windows is not counted. The refusal now says how long ago the newest event was and whether it was one of the helper's own.
- On `macos-app`, an app on `BROWX_DESKTOP_AX_TREE_APPS` no longer warns that it has no `AXManualAccessibility` switch when only the read of the flag fails. The helper used to stop at a read refused as unsupported and never try the write. It now records the prior value as `unknown` and writes the flag; only a write refused as unsupported opens the session with the warning. An app whose read fails keeps the flag on until it quits, as for any prior value the helper could not read. The helper logs the AXError name and code of the read and the write.
- On `macos-app`, clicking a ref or a `role=...[name=...]` selector inside an app's web content no longer refuses with `stale-element` when the snapshot left out children with no area. The snapshot counted only the children it listed, and the helper counted every child when it followed the path. Both now count the same children. An element path also carries the element's role and label: when the node at the index does not match them, the helper takes the one child of the same parent that does, and refuses with `stale-element` when none or several match. The refusal says at which step the path stopped and how many children matched.
- On `macos-app`, `snapshot` shows `checked=true`, `checked=false` or `checked=mixed` on check boxes, radio buttons, switches and toggles, read from the element's value whether it is a number, a boolean or a string. Desktop snapshots showed no checked state before, only the raw value. A password field never gets a state. When a toggle gives no value the rule reads, the helper logs a count.
- On a `macos-app` session, `desktop_app_list` reports the frontmost app. The helper read it from the workspace, which never updates in the helper, so an app in front, such as Arc, read `frontmost: false`. It now reads the focused app from Accessibility at each call.
- On macOS, listing windows reports Accessibility errors. When the helper could not read an app's windows, `desktop_window_list` answered an empty list and `snapshot` and `screenshot` refused with `desktop-window-not-found`. The helper now reads each attribute again on its own after a failed read, lists the app's focused and main windows when its window list leaves them out (a floating window such as Little Arc), and refuses with the new `desktop-ax-error`, naming the AXError and the pid, only when it can read none of them.
- The macOS desktop helper serves more than one client. It served one connection at a time, so `browxai desktop permissions` timed out while a session was connected. It now serves up to 8 connections at once and runs every request on one serial queue; a ninth connection is refused with `desktop-helper-busy`.
- `Browxai.app` restarts a desktop helper left from an older build. After the app was replaced, the helper from the old build kept running the old code. At start the app now stops and starts a helper that runs another path or started before its executable changed, and leaves a helper the operator stopped alone.
- An approval in `Browxai.app` that nobody answers now says so. The app refused it at the same moment browxai's own timer ran out, so the refusal often arrived first and the tool reported that the operator denied it. The app now waits 3 seconds past the deadline for browxai's timeout, and refuses on its own only when that never arrives.
- A `macos-app` session on an app from the built-in high-reach list (a browser such as Arc, a terminal, a password manager) can now be approved by a person through the operator channel. The open always refused with `desktop-app-needs-person`, because the prompt runs before the session exists and asked with no human channel. With `operator-channel` on, the daemon now gets an approval for `open_session` on `native_desktop_app`, with the app's identity and high-reach category as their own trusted fields. It waits at most 90 seconds, inside the 120 seconds a `browxai call` waits. An approval opens that one session, and a grant on it is ignored, so the next open asks again. A deny, no answer, a dropped connection, a closed channel or a full queue refuses with `desktop-app-needs-person` and a reason naming which. Without the operator channel the refusal is unchanged, word for word. `approve_actions` still cannot answer it. The same applies on `windows-app` and `linux-app`. `desktop_app_launch` inside a session, which asks the same person on the same hook, now has the same 90 second bound and refusal wording too; it used to wait 5 minutes, longer than `browxai call` waits. Its approval now carries the same trusted fields as the open: the app identity the session resolved, and the high-reach category when the app has one. A launch of a high-reach app inside a session therefore asks for owner authentication in `Browxai.app`, just like an open of it. It used to carry neither field and got a plain Allow. Every other confirm hook still waits 5 minutes.
- A desktop-app session no longer collides with a browser session on a browser profile. A `macos-app`, `windows-app` or `linux-app` session on the workspace default profile was refused with `profile-in-use` while a browser session or a Chrome outside the server held that profile. These engines open no browser profile, so they now skip the profile checks and hold no profile, and a browser session opens alongside them in either order. `ios-app` and `android-app` get the same fix. Two desktop sessions on one app still refuse with `desktop-app-leased`, and two browser sessions on one profile still refuse with `profile-in-use`.
- A saved capability list no longer strips the operator channel. A `user.capabilities` or `project.capabilities` list in `config.json` that left out `operator-channel` kept the channel closed even when `BROWX_CAPABILITIES` named it and the launcher handed over the socket and token, so every prompt went back to DevTools. `BROWX_CAPABILITIES` now decides `operator-channel` alone: a saved list can neither turn it on nor leave it out, and `get_config` reports it in the live set when it is open. A saved list that leaves it out while the socket or token is missing still starts, with the channel closed. `set_config` still only narrows.
- Toggling a capability on in the `Browxai.app` Capabilities pane now also adds it to a saved capability list that left it out. The daemon runs the saved list (`user.capabilities` in `~/.browxai/config.json`) and the pane's ceiling together, and the switch used to write only the ceiling, so a capability the list left out stayed off after "Saved. Daemon restarted." Turning one on now adds that one name to `user.capabilities` first, keeping every other byte of the file, then updates the settings file, restarts the daemon and asks it for its live set. The pane reports what the daemon really runs: "Saved. <name> is on." only when the daemon lists it, and an orange "Saved, but <name> is still off: <reason>." with a Turn on button when it does not. A switch shows the effective state, so one the saved list keeps off shows off. A file that has no saved list stays as it is, and no list is created. A `project.capabilities` list, `BROWX_CONFIG_READONLY`, or a `config.json` the pane cannot read or parse is refused before either file changes, and the switch is disabled with the reason. Turning a capability off writes only the settings file, as before. Agents and `set_config` still only narrow.

### Changed

- `browxai serve` always exits 0 within 10 seconds of `SIGTERM` or `SIGINT`. It used to wait on its shutdown with no bound, so a hung session close left it running until the job manager killed it, and a failed close ended in a non-zero exit. Both made the macOS app's login agent start the daemon again after `launchctl stop`. Now a failed close is logged and the daemon exits 0, a close still running at 10 seconds is cut off with exit 0, and a second signal exits 0 at once. The idle drain's exit 75 and every other exit code are unchanged.
- A prerelease tag (a `-` in the version, such as `v0.28.0-next.1`) now creates its GitHub Release flagged as a prerelease, the same rule that publishes it to npm's `next` dist-tag. GitHub's latest release, which the Homebrew cask's livecheck follows, stays on the last stable version. Stable tags are unchanged.

### Added

- `await_human` takes `secret: true` for an `input` whose answer is a password, a one-time code or another secret. It needs the `secrets` capability and refuses without it before anyone is asked; `secret` on another kind is an error. On the operator channel the frame carries `secret: true` and `Browxai.app` shows a masked field that says the text is hidden. The answer is registered in the session's secrets registry under `secretName` (default `HUMAN_SECRET`), and the agent gets `value: "<NAME>"` and `secretName`, never the typed text, so `fill({value:"<NAME>"})` types it and every output masks it. An empty answer registers nothing. The app refuses a frame whose `secret` is not a boolean, and a frame without the field gets a plain text field as before.
- A `native_device_app` approval now names the app on the phone. Its frame carries the bundle id or package name in an `app` field, sent only when the id is letters, digits, `.`, `_` and `-` and at most 255 characters, and `Browxai.app` shows it on an `App on the phone:` line. The approval still covers that one launch or install, with no grant. A frame without the field shows no line.
- The Touch ID reason `Browxai.app` gives for a phone app approval now reads "open an app on a connected phone". Each person-only scope has its own fixed reason, pinned by the app's self-check: a high-reach desktop app, a phone app and a secret fill.
- `BROWX_DESKTOP_AX_TREE_APPS` lets a `macos-app` session see web content in a Chromium-based app such as Arc. For an app on it, the session open asks the desktop helper to turn on the app's web accessibility tree (`AXManualAccessibility`), so `snapshot` shows the page and not only the browser's controls, and closing the session puts back the value the helper found. Off by default, environment only, and every entry must also be on `BROWX_DESKTOP_APPS` (`desktop-setting-invalid`). The helper writes the prior value to a journal next to its socket before it sets the flag, and restores on close, when the session's connection ends, on the operator Stop, on `SIGTERM` or `SIGINT`, and at its next start after a crash. It never turns off a flag it found on or could not read, and never touches VoiceOver's flag. An app without the attribute opens with a warning that every `snapshot` repeats. The high-reach approval for such an app says the session turns on the web tree and that browser origin rules and the `byob_action` hold do not apply. With the tree on, a text field whose role description, identifiers, placeholder or label say "password" counts as a password field even without the `AXSecureTextField` subrole. Whether Arc and Chrome honour the flag and mark their password inputs has not been measured on a Mac yet; the macOS manual checklist lists the runs, and the password input run comes first.
- `Browxai.app` can approve a high-reach app open. When a `macos-app` session asks to open an app on the built-in high-reach list, such as Arc, the app shows a native alert in front of it: the app's name and bundle id, what that kind of app reaches in plain words, the action, and the agent's session name on a line marked unverified. Deny is the default and Escape. Allow asks for Touch ID, your Apple Watch or your login password, and a cancelled or failed authentication denies. An approval opens that one session; nothing is remembered. An app that is not on the desktop apps list asks the same way, without the authentication. A `desktop_app_launch` of a high-reach app inside a session asks for the same authentication as an open of it, in an alert titled with the app's name, such as "Launch Arc?", with the action "launch this app on this Mac". Any other tool value gets the open's wording. The alert closes by itself when browxai stops waiting (90 seconds), the daemon goes away or the app quits, and the status menu then says so in one line. The app hosts this on a private socket in its support folder, with a fresh token at each launch, and the daemon its login agent starts dials it. The launcher hands the daemon the channel only while the app is signed and running; otherwise the daemon starts without it and a high-reach open refuses with `desktop-app-needs-person` as before. Every connection must come from the app's own signed `node`, checked by the peer's audit token. Because the daemon then answers prompts only through the app (DevTools answers do not count on it), the app answers every prompt kind while it hosts the channel. Each confirm hook (an off-allowlist navigation, an action on an attached browser, a phone app launch, a desktop app, a secret fill) and each page permission or notification prompt gets the same kind of alert: what is held in plain words, the tool and app, the agent's or page's text quoted and marked unverified, Deny first and on Escape, and Allow covering that one request. Allow on a phone app or a secret fill also asks for Touch ID or your login password. `await_human` gets OK and Abort for `acknowledge`, No and Yes for `confirm`, numbered choice buttons or a pop-up menu of up to 32 for `choose`, and a text field for `input`; Escape aborts each, and what you type goes only into the answer. No answer from the app carries a grant. A new launch restarts a running daemon so it reads the new token, which closes its open sessions. The status menu gains a line, `Approvals: Ready` or `Not connected`, and the Capabilities pane's `operator-channel` row says the app turns it on. An unsigned or ad hoc build never hosts the channel.
- `Browxai.app` checks for a newer release of itself. By default it asks GitHub once a day, first about 10 minutes after launch, whether a newer Browxai.app exists for its architecture. Settings has a new Updates section with a Check for Updates... button, a status line (up to date with the time of the last check, a newer version with a link to its release notes, checking, could not reach GitHub, or the reason a check failed) and a "Check for updates automatically" switch. Turning the switch off stops every update request; Check for Updates... still works. The setting lives in `~/Library/Application Support/Browxai/update-state.json`. The check reads only the public GitHub releases API for this repository, sends no identifiers, cookies or app version, and sets a fixed `User-Agent`. When a newer version exists, the Overview Version row and the popover say so. This release does not download or install updates: get the new version from its release page or with `brew upgrade --cask browxai`. The "Install updates automatically" switch is shown off and cannot be turned on yet. The Settings button that opens every release is now called All release notes. The welcome window says the app checks once a day.
- The Browxai menu at the top left of the screen, shown while a Browxai window is open, gains About Browxai and Check for Updates... above Hide Browxai. Check for Updates... runs the same check as the Settings button, with the same once-a-minute limit, and opens Settings to show the result. It is greyed out while a check runs. With no window open, the menu bar icon's right-click menu has the same command under the Version row. About Browxai opens the standard About panel. Hide, Hide Others and Quit keep their shortcuts.
- The Updates section in `Browxai.app` Settings shows the release notes of an available version as plain text and a View on GitHub button. The notes sit in a scrolling box you can select and copy from but not edit. Nothing in them is rendered as Markdown or HTML, and a URL in them is text that opens nothing. Control characters, ANSI escape sequences and bidirectional and other invisible formatting characters are removed. Long notes are cut at 64 KB, 1,000 lines and 1,000 characters a line, and the section says when it shortened them. View on GitHub opens the release's own page on github.com and nothing else; it replaces the Release notes button in the section. No new network request is made.
- `scripts/macos/verify-app.sh` takes an optional `BROWXAI_HELPER_DR_BASELINE`, a file with the designated requirement of the nested `Browxai Desktop Helper.app` from an earlier build. When it is set, the helper's requirement must equal the file, or the file is written on the first run, the same way `BROWXAI_DR_BASELINE` works for the app. The helper holds the Accessibility and Screen Recording grants, so a changed requirement would lose them on update. Signing is unchanged.

## [0.27.0] - 2026-12-05

**Upgrading from 0.26.3.** Default browser servers (`read,navigation,action,human`) are unchanged. The `Browxai.app` pieces below (the Capabilities pane, its settings writers and launcher, the operator Stop menu items, Antigravity and the bridge entries in MCP Clients, and the Overview change) ship in the separate macOS app bundle, outside the npm tarball. Four behavior changes to know. `browxai bridge` now sends `notifications/tools/list_changed` after each daemon reconnect, and a bridge started against a pre-0.27 daemon exits once with code 3 when it reconnects to a 0.27 daemon; the client starts it again. On macOS, an element verb falls back to pointer or key events only on `desktop-action-unsupported`, so a macOS helper from an earlier build never falls back; update `Browxai.app` with the package. `desktop_window_focus` now refuses with `desktop-human-active` while the person is using the mouse or keyboard, on every desktop platform. Desktop input is locked to the session's own window and refuses with `desktop-target-window-not-frontmost` when another window of the app has the focus.

### Fixed

- `shortcut` works on the desktop-app engines (`macos-app`, `windows-app`, `linux-app`). It used to refuse there with "has no browser page", so an agent had to send one `press` per key and pass the human-first check on every keystroke. A chord such as `Meta+T` or `Control+Shift+K`, or a sequence of up to 8 chords, now goes to the target window through the desktop helper as one guarded action: one human-first check, one foreground fence and one input-limit charge for the whole call, with every chord parsed and every `<NAME>` alias refused before anything is sent. The result reports `sent`, the chords the helper accepted. The handled report stays browser-only. `safari`, `ios-app` and `android-app` now refuse `shortcut` by name with a hint to use `press`, instead of the "no browser page" error. Browser engines are unchanged.
- Desktop sessions hold a window lock. A session sends input only to its own window of the target app: the window it read first, until `desktop_window_focus` grants another. Before, the session's window was re-picked on every action as whichever window of the app had the focus, so keys and text could land in another window of the same app that the person was using. Input now refuses with the new code `desktop-target-window-not-frontmost` when the session's window is not the app's key window, and sends nothing. On macOS the helper also requires that window to be the app's topmost normal window, and it checks the operator Stop, the human-first idle time, the frontmost app and the window lock again immediately before every posted event or down/up pair, including between the chunks of typed text.
- The macOS helper reads the human-first idle time from named input event types on the HID state, and no longer counts a raised window's `AXMain` as key focus. It reads the frontmost app only from Accessibility and refuses input when that read fails. It gives a window a window server number only when the match is unambiguous; two stacked windows of one size and title get a synthetic id, which a session never holds and input refuses. Pointer input also refuses when another full window of the same app covers the point.
- A client connected through `browxai bridge` learns about tools a restarted daemon added. Before, it kept the tool list it read at start, so after Browxai.app restarted the daemon with another capability on, the tools that capability unlocks showed up only once the client listed again, usually on its own restart. The `serve --socket` daemon now declares `tools.listChanged: true`, and the bridge sends `notifications/tools/list_changed` to its client each time a reconnect to the daemon finishes the handshake. It sends it only when the daemon declares `tools.listChanged` and only to a client that finished its own handshake. A client that ignores the notification behaves as before. No capability, gate or tool changes. A bridge that started against a daemon from an earlier release and reconnects to one from this release sees different capabilities and exits 3 once, as for any change in negotiated terms; the client starts it again.
- `desktop_window_focus` reports `ok: true` only after a fresh read shows the window has the key focus. Otherwise it refuses with the new code `desktop-window-focus-failed`. The macOS helper now raises the window, makes it main and focused, and activates the app through Accessibility before it waits up to 1.5 s for the key focus to move.
- A capability refusal now says why the capability is off. A saved `capabilities` list in `config.json` (the `project` layer's, else the `user` layer's) replaces `BROWX_CAPABILITIES` in the merge and is then cut to it, so a list saved under an older environment kept a capability off after it was added to `BROWX_CAPABILITIES`, and the refusal did not mention the file. The refusal keeps its fields and adds `whyOff: { cause, detail }`, where `cause` is `not-requested`, `saved-config` or `ceiling`, and `detail` names the file (`~/.browxai/config.json` for the default workspace, else `$BROWX_WORKSPACE/config.json`), the key and the fix. `browxai doctor` adds a `capabilities-saved` warning row when a saved list leaves out a capability the start-time list holds.
- `browxai chrome status` reported a Chrome as running from `chrome.pid` alone, so a dead or reused PID read as running while nothing listened on the debugging port. It now reports running only when the PID is alive, its command line reads as the Chrome `start` launched on the recorded profile (the check `stop` makes before any signal), and the debugging port answers `/json/version`. A dead or reused PID is reported as a stale record and cleared, with no signal sent. `start` records the port in `chrome.port` and replaces a stale record instead of refusing. `stop` is unchanged.
- The macOS desktop helper no longer goes away after 5 minutes idle and stays gone. A helper started by `Browxai.app`, by a session or by its launchd agent gets `--managed` and never exits on idle. A `macos-app` session that finds the default helper socket missing or refusing now starts the signed `Browxai Desktop Helper.app` inside the running `Browxai.app` itself, after the same path, bundle id and `codesign` checks `browxai doctor` runs, through LaunchServices, and waits up to 8 seconds for it. Starts are at least 10 seconds apart, sessions that open during a start share its result, and a session inside 10 seconds of a failed start refuses at once. A check that fails, or a helper that does not answer, still refuses with `macos-app-helper-missing`, now with the reason. The start passes `open` a minimal environment. A run from npm or with `BROWX_DESKTOP_HELPER_SOCKET` set never starts anything.
- `set_config` and `reset_config` no longer overwrite `config.json` with the server's in-memory copy. They re-read the file, change only the named scope, and replace it through a 0600 temp file and an atomic rename, so an edit another server or the Browxai.app made after this server started is kept, and so are keys browxai does not know. A file that is a symlink, not a regular file, owned by another user, over 8 MB or malformed is left as it is, and the call answers `{ ok:false, error:"config-not-written" }`. Before, a failed write was logged and the call still reported success. The running server's view and its live capabilities stay what it read at start plus its own patches.

### Changed

- `Browxai.app` MCP Clients pane shows Antigravity when it is detected (the app, the `agy` tool or its settings folder, or an existing `~/.gemini/config/mcp_config.json`). It is left out entirely when Antigravity is not found. Connect, Update and Remove edit only the `browxai` entry of `~/.gemini/config/mcp_config.json` behind the same confirmation, private backup and atomic replace as Claude Desktop and Cursor. An entry that is switched off (`disabled: true`) shows as switched off with an Enable button, and an entry that runs another command shows as a different launcher.
- The `Browxai.app` Overview no longer shows a Signature row. Version and Socket stay. Copy diagnostics still carries the signing team.
- On `macos-app`, an element verb falls back to pointer or key events only when the element has no Accessibility route for it. The macOS helper now reads the element's action list before `AXPress`, `AXShowMenu` and the other actions, and whether the value or `AXFocused` is settable before writing it. A missing action, a value that is not settable, or an `AXError` of "action unsupported" or "attribute unsupported" refuses with `desktop-action-unsupported`, and only that code falls back. Every other Accessibility error, such as a busy app that cannot complete the call, refuses with `desktop-action-failed`, which `click`, `fill`, `press`, `shortcut`, `select` and `choose_option` now return as they are. Before, any failed call fell back, so a slow app got a synthetic click or typed text in place of the action it did not finish. This tightens behavior: a helper from an earlier build reports both cases as `desktop-action-failed`, so with a new daemon it never falls back on macOS. `windows-app` and `linux-app` are unchanged; the Windows helper still reports a missing UI Automation pattern as `desktop-action-failed`, so that code still falls back there. The wire protocol stays at version 1.
- The MCP Clients pane in Browxai.app connects clients through `browxai bridge`. Claude Code and Codex get `<app>/Contents/Resources/bin/browxai bridge` through their own `mcp add`, and Claude Desktop, Cursor and Antigravity get `{ "command": <app's browxai>, "args": ["bridge"] }`, the same entry `browxai init` writes from the app. Every client the app connects now uses the app's daemon, so the capabilities and desktop apps set in the Capabilities pane apply to it. An entry written by an earlier version, which runs `browxai` with no arguments and starts its own server per client, shows as "Runs its own server" with an Update button; restart the client after updating. The manual setup snippets use the bridge too.

### Added

- An operator Stop for the macOS desktop helper. `Stop Helper` in the `Browxai.app` menu (and Stop in the popover) writes `desktop-helper.stopped` next to the helper socket. A managed helper refuses input at once and exits cleanly within a second, sessions refuse with `desktop-stopped-by-operator` and start nothing, and the helper stays down across logins until `Start Helper` removes the marker. The helper's launchd agent template now restarts it after a crash (`KeepAlive` with `SuccessfulExit` false, 10 second throttle) and leaves a clean exit down. Nothing registers that agent yet. The `Browxai.app` changes ship in the separate macOS app bundle, outside the npm tarball.
- Read-only groundwork for capability and desktop app settings in the Browxai.app companion window: a Swift model that reads the app's settings file and the workspace `config.json`, says per capability whether the settings file, a saved `user` or `project` list, or a pending daemon restart turned it off, and checks desktop app entries. The settings file may name only capabilities the pane offers: the capabilities that need another env setting (`credentials`, `captcha`, `native-secrets`, `operator-channel`, `live-view`) are refused there and stay env-only. Golden files under `test/fixtures/app-settings/` hold the Swift copies of the capability tiers, the bundle id rule, the high-reach list, the `config.json` shape check and the `get_config` document to the daemon's own code.
- The Browxai.app settings writers and confirmation text behind the Capabilities pane. One writes the app's `daemon-settings.json` whole, only with values the launcher's check accepts. The other is the one `config.json` edit the app makes: it adds back to `user.capabilities` the names the app's ceiling holds and the saved list leaves out, or removes that list, by changing that value alone in the file's own bytes. It never writes `project`, never creates the file, refuses a malformed file and respects `BROWX_CONFIG_READONLY`. Both keep the MCP client editor's rules: no symlinks, a private backup (the newest three kept), a temp file and an atomic rename, and no change when the file differs from what the app showed. Golden files hold both outputs to the daemon's parsers.
- A Capabilities pane in the Browxai.app companion window, between Permissions and MCP Clients. It shows each capability with what turned it off (the app's settings file, `BROWX_CAPABILITIES` in the launch environment, a saved `user` or `project` list in `~/.browxai/config.json`, or a running daemon that has not restarted yet) and what the running daemon reports through `get_config`. A switch appears only for capabilities the app may write; the capabilities that need another env setting are listed read-only. A saved `user.capabilities` list that narrows the ceiling can be removed in one click. The desktop apps list can be edited, with a picker of running apps; Browxai's own app and helper are refused. Every change opens a confirmation that names the file, carries the capability's warning and the high-reach copy where it applies, and writes through the safe writers, which refuse when the file changed since the pane read it.
- The Browxai.app launcher applies the app's settings file to the daemon it starts. `browxai-launcher run` reads `~/Library/Application Support/Browxai/daemon-settings.json` with the same checks as the Capabilities pane and sets `BROWX_CAPABILITIES`, `BROWX_DESKTOP_APPS` and `BROWX_DESKTOP_APP` from it. A key the file sets replaces the inherited variable, including one from `launchctl setenv`; a key it leaves out passes the inherited variable on. Nothing else in the daemon's environment changes. A file that is invalid or unreadable starts the daemon with the default capabilities and no desktop app, with a line in `~/Library/Logs/Browxai/browxai.log` and a notice in the pane. The capabilities that need another env setting never come from the file.
- Each confirmed change in the Capabilities pane restarts a running daemon so it applies at once. The confirmation names the restart on its button and says open sessions will close, and the pane then asks the daemon for its live set again and shows it. Removing a saved `user.capabilities` list restarts the daemon too. With the daemon stopped, the change waits for its next start and the sheet says so.
- `self-approval` and `human-gate-override` can be turned on in the Capabilities pane, under their own heading. Turning one on opens the confirmation with the capability's warning, then asks macOS to authenticate you (Touch ID, a paired Apple Watch or your login password), and saves to `daemon-settings.json` only when that succeeds. A cancelled, failed or unavailable authentication saves nothing and the pane says so. Turning one off asks for the confirmation only. A switch for another capability never copies a `self-approval` or `human-gate-override` inherited from the launch environment into the file, and removing a saved `user.capabilities` list that would let one through asks for authentication too. The settings file and the launcher accept both names; a process running as you can still write the file directly, as before. Browxai.app now links `LocalAuthentication.framework`, which needs no entitlement.

### Security

- A desktop session never targets Browxai itself. `com.kalebtec.browxai` (the app with the companion window) and `com.kalebtec.browxai.desktop-helper` refuse a session open, `desktop_app_launch` and `desktop_app_quit` with the new code `desktop-app-self`, checked before `BROWX_DESKTOP_APPS`, so listing either changes nothing. `desktop_app_list` leaves them out. The macOS desktop helper refuses them too: input whose target pid belongs to either is refused, input is refused while either is frontmost, and a pointer event on their windows fails the hit test.
- `desktop_window_focus` waits for the person, like input does. Inside `BROWX_DESKTOP_HUMAN_IDLE_MS` (default 1,500 ms) of their last mouse or keyboard use it refuses with `desktop-human-active`, raises nothing, spends no focus limit and leaves the session's window lock where it was. The daemon checks it on every desktop engine before it asks the helper, and the macOS helper checks the same idle time again before each raise, after its Stop, Accessibility and protected-surface checks. Before, a focus raised the window while the person typed, so their next keystrokes went into the agent's window. On a Linux Wayland session with no idle monitor, `desktop_window_focus` now refuses with `linux-app-wayland-idle-unavailable`, as input already did.
- `daemon-settings.json` joins the protected workspace files. Tools that read or write an agent-chosen workspace path refuse it, for a workspace pointed at the Browxai.app support directory, where the app will keep its daemon settings.
- Arc (`company.thebrowser.Browser`) is on the macOS high-reach browser list. A `macos-app` session on it used to open with no prompt when the operator listed it on `BROWX_DESKTOP_APPS`. It now asks a person through `native_desktop_app` at every session open, as Safari, Chrome, Firefox, Edge, Brave and Chromium do, and an Arc that is not listed refuses with `desktop-app-high-reach`. The `Browxai.app` Capabilities pane shows the same warning for it.
- The backup and temp copies the safe writers put beside a protected workspace file are protected too. A tool that reads or writes an agent-chosen workspace path refuses any name in the workspace root that starts `<file>.browxai-bak-` or `.<file>.browxai-tmp-` for a protected file, such as `config.json.browxai-bak-20261204-101500` or `.daemon-settings.json.browxai-tmp-0a1b2c3d`.
- The signed `Browxai.app` 0.27.0 was built, signed, notarized and stapled once on one Mac (macOS 26.5, arm64, 2026-12-05) and attached to the GitHub Release. `verify-app.sh` passed, including the designated requirement baseline and the nested desktop helper checks, and the app installed over 0.26.3 passed `codesign --verify --deep --strict`, `spctl` and `stapler validate`. The x86_64 and universal builds were not run.

## [0.26.3] - 2026-12-04

**Upgrading from 0.26.2.** Nothing to do. Default browser servers (`read,navigation,action,human`) are unchanged, and no tool, config key or package export changes. The draft replay panel manifest schema in `src/replay/panel-manifest.ts` is new, but it is not exported from the package entry point and the player loads no panels yet, so nothing changes at runtime. The `Browxai.app` change (a Dock icon, a Cmd+Tab entry and a standard menu bar while a window is open, and closing a window closes only the window) ships in the separate macOS app bundle, outside the npm tarball.

### Changed

- `Browxai.app` behaves like a menu bar app with a window, as Tailscale does. It starts menu bar only. Opening the companion window or the welcome gives it a Dock icon, a Cmd+Tab entry and a standard menu bar (Hide, Quit, Edit, Window). Closing the window with the red button or Cmd+W closes only the window: the status item and the daemon keep running, and the Dock icon goes away. Opening the app again while a window is open now finds the running copy instead of starting a second status item.

### Added

- A draft manifest schema for replay player panels, `parsePanelManifest` in `src/replay/panel-manifest.ts`, documented in the plugin authoring guide. It checks a panel's id, title, version, the event types and minimum capture tier it reads, its extension points and its embedded script and style, and refuses remote URLs, network and filesystem calls and unknown keys. The player does not load panels yet, so nothing changes at runtime.

## [0.26.2] - 2026-12-03

**Upgrading from 0.26.1.** Nothing to do. Default browser servers (`read,navigation,action,human`) are unchanged. Registered secrets are masked in one more place: `diagnostics_note` text, where the diagnostics JSONL now holds the `<NAME>` alias. The `Browxai.app` change (one-click Claude Desktop and Cursor setup in the MCP Clients pane) ships in the separate macOS app bundle, outside the npm tarball. It edits a client config file only after a confirmation that names the file, and it writes a private backup first. It changes nothing at launch.

### Changed

- `Browxai.app` MCP Clients pane also connects Claude Desktop and Cursor in one click. After a confirmation that names the file, it edits only the `browxai` entry in `~/Library/Application Support/Claude/claude_desktop_config.json` or `~/.cursor/mcp.json`: a private backup first (the newest three are kept), an atomic replace, and no change when the file is malformed, a symlink or changed meanwhile. Other servers and settings are kept, but the file is rewritten, so key order and spacing can change.

### Fixed

- `diagnostics_note` now replaces a registered secret value in its `insight` and `ref` text with the `<NAME>` alias before the note is written to the diagnostics JSONL. Before, the note text was written as given, while call arguments were already masked. `docs/threat-model.md` also records two accepted limits: a value that is not registered (a refused `register_secret` value included) is written as typed when the agent puts it in note text or another tool's string argument, and an intermediate replay `.jsonl` file stays in the workspace, unmasked for values registered after capture, when the server process is killed before the recording ends.

## [0.26.1] - 2026-12-03

**Upgrading from 0.26.0.** Nothing to do. Default browser servers (`read,navigation,action,human`) are unchanged, and no other behavior changes. The `Browxai.app` changes (native macOS window chrome for the companion window with a split view, a source-list sidebar and a unified title bar, grouped cards, a native switch for Start at login, a status strip at the bottom of the window, one-click Claude Code and Codex setup in the MCP Clients pane, and a Manual setup section with Codex entries) ship in the separate macOS app bundle, outside the npm tarball. The one-click setup reads the client config files, and it runs the client's own `mcp add` and `mcp remove` only after a confirmation that names the command and the file. It changes nothing at launch. The `ios-app` blind secret fill now checks the app and the field again right before it taps. That path sits behind the off-by-default `native-secrets` capability and is still untested on real hardware.

### Changed

- `Browxai.app` MCP Clients pane connects Claude Code and Codex in one click. It reads `~/.claude.json` and `~/.codex/config.toml` to show Connected, Not connected or Not found, and Connect, Update and Remove run the client's own `mcp add` and `mcp remove` after a confirmation that names the exact command and file. Manual snippets move into a collapsible section and gain Codex entries. The app never changes a client at launch, and only the `browxai` entry is touched.
- `Browxai.app` companion window detail polish: Overview components and details sit in grouped inset cards with hairline separators, Start at login is a native switch (in the popover, the companion window, Settings and the welcome), and the result line of the last action moved from between the sections to a quiet strip at the bottom edge of the window that hides when empty.
- `Browxai.app` companion window now uses native macOS window chrome: a split view with a source-list sidebar (full height under the traffic lights, keyboard navigation, system selection and translucency), a unified title bar that shows the pane title, a resizable window that remembers its frame, and panes that scroll.

### Fixed

- A blind secret fill on `ios-app` (`native-secrets`) now checks, right before it taps the password field, that the scoped app is still in front and a `SecureTextField` still sits under the tap point. If another app or a sheet took the screen while the confirm prompt waited, the fill stops with `native-secret-focus-lost` and taps nothing. Before, the tap could land on whatever was there; no part of the value was sent either way, since the per-chunk checks ran before the first chunk.

## [0.26.0] - 2026-12-03

**Upgrading from 0.25.0.** Nothing to do. Default browser servers (`read,navigation,action,human`) are unchanged. The `Browxai.app` changes (the Browxai mark in the menu bar, the popover, the companion window with its MCP Clients and Settings panes, the first-run welcome and the Start Helper fix) ship in the separate macOS app bundle, outside the npm tarball. Blind secret typing on `android-app` and `ios-app` (RFC 0019) sits behind the new off-by-default `native-secrets` capability, which also needs `secrets` and `native-device`. To opt in, list the allowed secret names in env-only `BROWX_NATIVE_SECRET_NAMES`. A person must confirm each blind fill on a real phone, and no secret value goes into a log, a replay event or an error. On `android-app` the typing runs in the pinch helper DEX, now extended with a text entry class. Its pin is still `null` and no DEX ships in the npm package, so set env-only `BROWX_ANDROID_PINCH_DEX_PATH` to a locally built read-only DEX to opt in. Both typing paths are tested against unit fakes and stand-in keystones only and are untested on real hardware, and their hardware verification items are still open.

### Added

- **Blind secret typing on `ios-app` under `native-secrets` (RFC 0019).** A `fill({ ref | selector, value: "<NAME>" })` into a `SecureTextField` that passes every `native-secrets` gate now types the value through WebDriverAgent instead of refusing with `native-secret-unsupported`. The value travels only in the body of `/wda/keys` requests over the local WebDriverAgent connection, in chunks of at most 16 characters. Before and after every chunk the foreground app must still match the secret's `app://` scope and a `SecureTextField` must hold focus, else the fill stops with `native-secret-focus-lost` and sends nothing more. Two new refusals come before the confirm hook: `native-secret-too-long` over 256 UTF-8 bytes, and `native-secret-rate-limited` after 5 blind fills in 60 seconds on one session. A WebDriverAgent refusal keeps its error code and drops its reply text, and every transport refusal is masked. Tested against unit fakes and a stand-in WebDriverAgent keystone; not yet run on a simulator or a real iPhone.
- **Blind secret typing on `android-app` over a stdin-fed helper (RFC 0019, under `native-secrets`).** A native `fill` with a registered `<NAME>` alias that passes every `native-secrets` gate is now typed on `android-app` instead of refusing. The value goes only to the stdin of a new `TextMain` entry point in the same helper DEX as the pinch helper: never `input text`, argv, the environment, the clipboard or a file. One DEX keeps one pin slot (still unset, so `BROWX_ANDROID_PINCH_DEX_PATH` enables it), the same on-device SHA-256 check, single-flight lock and teardown, and `build.sh` now fails when either entry class is missing from the DEX. The value must be printable ASCII (`native-secret-unsupported-chars`) and at most 256 UTF-8 bytes (`native-secret-too-long`). It is typed in chunks of at most 16 characters; the first clears the field with select-all and delete. Before every chunk and once after the last, a fresh hierarchy must still show a focused password field and the scoped app must be in front, else `native-secret-focus-lost`; on a real phone each chunk also passes the foreground fence and the input rate limit. A failed chunk is never retried (`native-secret-helper-failed`, or `android-device-input-unconfirmed` on a phone), and the call waits 2,000 ms after typing. Before the person is asked, the helper DEX must resolve (`native-secret-helper-unavailable`), the shared `native-secret-too-long` and `native-secret-rate-limited` checks run (a denied fill still counts), and on a real phone `settings get system show_password` is read; anything but `0` warns, or refuses with `native-secret-show-password-enabled` under the new env-only `BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT=1`. Not yet run on an emulator or a phone.
- **`native-secrets` capability: blind-secret policy, confirm hook and sinks for `android-app` and `ios-app` (RFC 0019, off by default).** A new off-by-default, loud-warn capability that needs `secrets` and `native-device` as well. With it, a native `fill({ ref | selector, value: "<NAME>" })` is checked in order: the name is on env-only `BROWX_NATIVE_SECRET_NAMES` (`native-secret-name-not-allowed`; a malformed entry stops the server at start), the secret has an `app://<id>` scope (`native-secret-scope-required`), no native video records (`native-secret-video-active`), the target resolves to a password field and is not bare `coords` (`native-secret-non-secure-field`, `native-secret-field-unverified`), the foreground app matches the scope (`native-secret-scope-mismatch`), and a person approves through the new `native_secret_type` confirm hook (`native-secret-confirm-denied`). That hook always asks on a real phone, asks on an emulator or a simulator only when listed in `BROWX_CONFIRM_REQUIRED`, and `approve_actions` cannot grant it. A fill that passes every gate hands off to the engine's transport described above, or refuses with `native-secret-unsupported` on an engine or driver that has none. `press` with a registered alias refuses with `native-secret-press-unsupported`; a literal value into an Android emulator password field refuses with `android-device-secure-field` once the capability is on; a native recording cannot start while a blind fill runs (`native-video-secret-in-flight`). The `.browx` replay gains a `native/secret-typed` event carrying the alias and app id only. Without the capability nothing changes: a registered alias keeps refusing with `native-secret-unsupported`. Tested against unit fakes and the POSIX stand-in `adb` keystone only.

### Changed

- Native device log lines (`console_read` on `android-app` and `ios-app`, and the replay device log rows) are now masked against registered secrets before they enter the per-session ring, as well as when read.
- `Browxai.app` first-run welcome: a three-step window (Welcome, Set up with a live checklist for the background service, helper, Accessibility, Screen Recording and start at login, then a config snippet to connect an AI tool). It shows once, can be skipped, and comes back from Settings under Show welcome.
- `Browxai.app` companion window gains MCP Clients and Settings. MCP Clients shows copy-paste config snippets (the packaged launcher for Claude Desktop, Cursor and `.mcp.json`, a `claude mcp add` command, and an `npx` entry). Browxai never edits client config. Settings holds start at login, release notes, copy diagnostics and Quit.
- `Browxai.app` companion window: "Open Browxai" in the popover, or double-clicking the app while it runs, opens a window with a sidebar. Overview shows the components, version, signature and socket with the same actions as the menu. Permissions shows Accessibility and Screen Recording with Allow and Open Settings. A second launch brings the first window forward instead of adding a second menu bar icon.
- `Browxai.app` status item: left-click opens a friendly popover (background service switch, helper, Accessibility, Screen Recording and start-at-login rows with the same actions as before, an inline feedback line, version and Quit). Right-click keeps the full menu. An orange dot on the icon shows when something needs attention.
- `Browxai.app` menu bar item now shows the Browxai mark as a template image (drawn from the brand mark's geometry, 18 pt, tinted for light and dark menu bars) instead of a generic system symbol.

### Fixed

- `Browxai.app` status item: Start Helper no longer reports "timed out waiting for LaunchServices" when the helper did start. It now polls the helper socket straight away and succeeds as soon as `hello` answers.

## [0.25.0] - 2026-12-02

**Upgrading from 0.24.0.** Nothing to do. Default browser servers (`read,navigation,action,human`) are unchanged. The new `Browxai.app` menu bar status item and app icon ship in the separate macOS app bundle (outside the npm tarball) and run only when `browxai-launcher` starts with no CLI arguments (or only `-psn_*`) and non-TTY stdin. Android multi-touch `gesture_pinch` helper groundwork remains off by default (`ANDROID_PINCH_HELPER_PIN` is `null` and no `.dex` binary is bundled in the npm package); set env-only `BROWX_ANDROID_PINCH_DEX_PATH` to a locally built read-only DEX to opt in on `android-app` (`native-device`).

### Added

- **Menu bar status item and app icon in `Browxai.app` (unverified live on a signed build until the manual checklist runs).** Adds an AppKit-only accessory status item (`LSUIElement`, no SwiftUI or WebKit, no background timers while the menu is closed) when `browxai-launcher` launches with no CLI arguments (or LaunchServices `-psn_*` args only) and non-TTY stdin, preserving all CLI subcommands and exit codes. Displays live daemon status (`launchctl print`), `SMAppService` login item state, nested `Browxai Desktop Helper.app` reachability and Accessibility / Screen Recording permission state (over the existing POSIX-checked Unix socket with a `.launcherStatus` peer role restricted to `hello`, `close`, and `requestPermissions`), app and bundled Node versions, signing team ID, and socket path copy. Provides off-main-thread Start (`launchctl kickstart`), Stop (`launchctl kill SIGTERM`, preserving login-item registration), and Restart daemon actions pinned to `com.kalebtec.browxai.agent`, macOS 13+ login item enable/disable (with System Settings link when approval is needed and a `launchctl` hint on macOS 12), symlink-safe Start Helper for the nested `Browxai Desktop Helper.app`, permission prompt triggers (`requestPermissions`), System Settings privacy links, and inline status row feedback. Generates and seals `AppIcon.icns` (`CFBundleIconFile=AppIcon`) into `Browxai.app` and `Browxai Desktop Helper.app` during `scripts/macos/build-app.sh`, and adds a bundled AppKit fixture app script (`scripts/macos/build-fixture-app.sh`) for manual macOS keystone runs. Compiled cleanly on macOS (`arm64` and `x86_64`) and verified with standalone model checks; live menu bar interaction on a signed build is not yet verified until the manual checklist runs.
- **Android multi-touch `gesture_pinch` helper groundwork and reproducible `d8` CI lane on `android-app` (RFC 0018, off by default until a signed helper release publishes; unverified on real emulator or phone hardware).** Ships the one-shot Java helper source (`helpers/android/pinch/`), deterministic `javac --release 11` + SHA-256-pinned Google `com.android.tools:r8:9.5.34` (`fetch-d8.sh` + `build.sh`) double-build CI lane (`.woodpecker/android-helper.yml`), manual maintainer pin-snippet generator (`print-pin.sh`), `AndroidDevice.pinch` and guarded `AndroidPhoneDevice.pinch` (pinned by `test/architecture/android-phone-device-guard.test.ts`), `NativeActionSubstrate` pinch dispatch, `browxai doctor` `android-pinch` status rows, `WeakMap` session teardown, honest Engine Evidence rows, and the V1-V10 manual hardware verification runbook. No `.dex` binary is bundled in the npm package and `ANDROID_PINCH_HELPER_PIN` remains `null`, so default behavior is unchanged (`native-pinch-needs-multitouch-driver` refusal). Setting env-only `BROWX_ANDROID_PINCH_DEX_PATH` to a locally built read-only DEX enables opt-in staging into `/data/local/tmp/browx-pinch-<16hex>/pinch.dex` (`chmod 0700` dir, `chmod 0444` DEX), single-invocation on-device `sha256sum` verification + `exec app_process`, G6 display and live app-window bounds checks, G7 system-gesture edge exclusion strips, single-flight concurrency, close-during-start teardown, and physical-device G5 pre-launch + 100 ms mid-gesture focus polling with parallel `/proc/$pid/cmdline`-verified `SIGTERM` -> `SIGKILL` abort and shared input rate limits (`adb root` emulators fail closed on `[ -w "$dex" ]`). Tested against unit fakes, the reproducible `d8` CI build, and a POSIX stand-in `adb` keystone only; not yet verified on a real Android emulator or physical phone.

## [0.24.0] - 2026-12-02

**Upgrading from 0.23.0.** Nothing changes for default browser servers (`read,navigation,action,human`), and all new mobile and replay surfaces sit behind off-by-default capabilities (`native-device`, `byob-attach`, `replay`, `file-io`). To opt in a guarded physical Android device on `android-app` (`native-device`), set env-only `BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, and `BROWX_ANDROID_APP_ID` (plus optional `BROWX_ANDROID_DEVICE_URL_SCHEMES` and `BROWX_ANDROID_DEVICE_MAX_*` rate limits); physical Android devices stay refused by default. To drive Chrome or an embedded WebView on Android (`engine: "android"`, `byob-attach`), configure env-only `BROWX_ANDROID_WEBVIEW_APP` for WebView discovery and `BROWX_ANDROID_TARGET_ID` or `BROWX_ANDROID_TARGET_URL` to attach to an existing tab (physical phones reuse `BROWX_ANDROID_DEVICE_ALLOWLIST` and `BROWX_ANDROID_DEVICE_APPS`). Native `.browx` replay capture requires `replay` plus `native-device` (mobile) or `native-desktop` (desktop), while native video capture (`open_session({recordVideo})`, `stop_video`, `get_video`), emulator/simulator file transfer (`app_file_push`, `app_file_pull`), and media/storage `grant_permissions` require `file-io` alongside `native-device`. Every physical-device path (physical Android phone and real iPhone), real emulator/simulator runs for the new phone-use tools, and the Wayland and Windows desktop helpers are tested against unit fakes and POSIX stand-in keystones only and are not yet verified on real hardware; mobile engines continue to refuse registered `<NAME>` secret aliases and password or `SecureTextField` text entry.

### Added

- **Opt-in guarded physical Android device lane for `android-app` (RFC 0017, unverified on real phone hardware).** Physical Android devices stay refused by default; operators can opt in one exact `adb devices` serial via env-only `BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS` (exact case-sensitive packages), and `BROWX_ANDROID_APP_ID` (plus optional `BROWX_ANDROID_DEVICE_URL_SCHEMES` and `BROWX_ANDROID_DEVICE_MAX_*` rate limits). Guarded sessions route through `AndroidPhoneDevice` (pinned against `AndroidDevice.prototype` by `test/architecture/android-phone-device-guard.test.ts`), enforcing the foreground focus fence before reads and input, key and `-p`-pinned deep-link allowlists, `aapt2 dump packagename` APK verification before `app_install`, `native_device_app` person-only confirmation (non-grantable via `approve_actions`, with platform-neutral wording), system-app dual checks (`pm list packages -s` plus system prefixes), `password="true"` secure-field refusal (`android-device-secure-field`), `app_uninstall` and `app_reset` refusals, first-line masked transport errors with no input retry (`android-device-input-unconfirmed`), force-stop on session close, startup warnings, and `browxai doctor` `android-device` checks without exposing serials or `host:port` addresses. Emulator sessions are unchanged. Tested against unit fakes and a POSIX stand-in `adb`/`aapt2` keystone; not yet verified on a physical Android phone.
- **Lossless region/element PNG cropping and `SecureTextField` guards on `ios-app` (unverified on a real iPhone).** `IosCaptureSubstrate` wires `screenshot_region` and element-scoped `screenshot` through `native-png-crop.ts` (mapping XCUITest point bounds to Retina PNG pixels for element targets, keeping `format: "jpeg"` refused and full-screen/region captures free of hierarchy reads). `SecureTextField` values are dropped at WebDriverAgent tree conversion and scrubbed to `<secure>` across `snapshot`, `find`, `text_search`, `extract`, `ActionResult.structure`, `verify_*`, and `[value=...]` selectors; plain-text `fill` (ref, selector, or coords) and non-Return typed `press` targeting or focusing a `SecureTextField` refuse with `ios-secure-field` before dispatching input on both simulator and real iPhone sessions. Tested against unit fakes and a POSIX stand-in `xcrun` + faked WebDriverAgent keystone; not yet verified on a physical iPhone.
- **Masked device log tail for `console_read` on `android-app` and `ios-app` (unverified on real devices).** Lazily starts a bounded per-session log stream (500-line ring, 8 KiB line cap with registered-secret masking before any cut plus URL sanitisation, stopped cleanly on session close with no orphaned child processes) on first `console_read`. On `android-app`, streams `adb logcat -v threadtime --pid=<pid>` resolved via `pidof` (re-resolving on app restart, classifying V/D/I to `log`, W to `warn`, E/F to `error`); physical Android devices enforce the foreground focus fence and allowlisted PID-only scoping, refusing unscoped reads with `android-device-logcat-unscoped`. On `ios-app` Simulator, streams `xcrun simctl spawn <udid> log stream --style ndjson` scoped by process predicate (Default/Info/Debug to `log`, Error/Fault to `error`); physical iPhone sessions refuse with `ios-device-log-unsupported` (RFC 0014 has no syslog transport). Tested against unit fakes and POSIX stand-in `adb`/`xcrun` keystones; not yet verified on real devices.
- **Segmented native video capture for `android-app` and `ios-app` Simulator via `open_session({recordVideo})`, `stop_video`, and `get_video` (unverified on real hardware).** Gated behind `file-io` plus `native-device` and mirroring the browser secrets posture (not refused when `secrets` is enabled; pixels stay unmasked while tool envelopes remain egress-masked, with physical-phone ambient sinks documented in `docs/threat-model.md`). On `android-app` (emulator and allowlisted physical devices), records segmented H.264 `.mp4` via fixed-argv `adb shell screenrecord --time-limit 180` into `/data/local/tmp/browx-rec-*.mp4`, pulls segments into `$BROWX_WORKSPACE`, removes device-side temp files, and returns workspace-relative ordered `segments[]` with `gapMs` metadata without requiring `ffmpeg`; physical Android devices enforce the foreground focus fence before every segment, while recording, and immediately before every `adb pull`, stopping and discarding any out-of-focus in-flight segment on-device without pulling it (`android-device-foreground-not-allowed`) and omitting serials from paths and errors. On `ios-app` Simulator, records H.264 `.mp4` via `xcrun simctl io <udid> recordVideo --codec=h264 --force` finalized by SIGINT. Enforces duration (15 min), segment (10), and total-size (250 MiB) caps, `.mp4`/`.mov` explicit-path allowlist (`native-video-format-unsupported`), read-time `resolveWorkspaceReadPath` symlink checks on `get_video`, close-during-start child cleanup, and post-close `get_video` lookup; physical iPhones refuse with `ios-device-video-unsupported`, desktop engines refuse with `desktop-video-unsupported`, and Safari refuses with `safari-video-unsupported`. Tested against unit fakes and POSIX stand-in `adb`/`xcrun` keystones; not yet verified on real hardware.
- **Native `.browx` replay events for mobile (`android-app`, `ios-app`) and desktop (`macos-app`, `windows-app`, `linux-app`) sessions (RFC 0008, unverified on real hardware).** Gated behind `replay` plus `native-device` (mobile) or `native-desktop` (desktop) while keeping `REPLAY_SCHEMA_VERSION = 1` so the existing offline player opens native archives unchanged. Records compact `native/hierarchy` accessibility keyframes (skipped at `tier: "actions"`, `SecureTextField` and password fields scrubbed to `<secure>`, URL-sanitised and masked before any cut, bounded in memory with oldest-keyframe thinning reported on `manifest.thinnedKeyframes`), live masked `console/message` device log rows (`source: "device"`, sharing `NativeLogTail` and honouring physical-device focus, PID-only, and real-iPhone refusals), `native/touch` pointer/touch dispatches, `app/lifecycle` transitions, `ActionResult.structure` diffs on `action/result`, and `capture/segment` references to finalized native video segments by workspace-relative `relativePath` only (no inline pixels or absolute host paths, with `manifest.videoTotalGapMs` and serial-free `manifest.device`). Re-masks the full merged event log (including keyframes) at `end_recording`, keeps per-session state in module-level `WeakMap`s, and cleans up streams and temp files on close-during-start. Tested against unit fakes and a POSIX stand-in `adb` keystone; not yet verified on real mobile or desktop hardware.
- **Android Chrome and embedded WebView CDP lane for `engine: "android"` (unverified on a real physical phone).** Reuses the Chromium CDP page, DOM, and network substrates behind off-by-default `byob-attach` with existing `byob_action` holds (including attached cookie and storage reads) preserved. Emulator-first (`emulator-<port>`), while physical phones share the RFC 0017 `BROWX_ANDROID_DEVICE_ALLOWLIST` (no second allowlist), an in-process Android device lease table (`device-leases.ts`) coordinated with `android-app`, and the strict `mCurrentFocus` foreground fence before any `adb forward` runs, with physical serials and `host:port` endpoints hashed in attach-pool keys and masked from logs and errors. Adds env-only WebView discovery (`BROWX_ANDROID_WEBVIEW_APP`, resolving `pidof` + `/proc/net/unix` to `localabstract:webview_devtools_remote_<pid>`, requiring `BROWX_ANDROID_DEVICE_APPS` and non-system-app checks on physical phones, and allowing hybrid `android-app` + `android` WebView coexistence for the same allowlisted app). Enforces tab and incognito isolation: Chrome mode opens a fresh non-incognito tab by default and closes it on teardown, attaches to a pre-existing tab only when explicitly named via env-only `BROWX_ANDROID_TARGET_ID` or `BROWX_ANDROID_TARGET_URL`, refuses incognito contexts (`android-incognito-refused`), and never enumerates other tabs' URLs or titles in results or errors. Guarantees idempotent `adb forward --remove` plus CDP client close across teardown, mid-start errors, and close-during-start races (including in-flight cancellation in `SessionRegistry`). Tested with unit tests and a CI stand-in `adb` + real headless Chromium keystone; not yet verified on a real physical Android phone.
- **Native `grant_permissions` and workspace file push/pull (`app_file_push`, `app_file_pull`) for `android-app` emulators and `ios-app` Simulators (unverified on real emulators, simulators, or phone hardware).** Extends `grant_permissions` with an optional `action` (`grant`, `revoke`, `reset`) on native mobile emulator/simulator sessions while preserving existing browser and `noBrowser` behavior: runs fixed-argv `adb shell pm grant/revoke <appId>` on Android emulators and `xcrun simctl privacy <udid> <action> <service> <bundleId>` (always passing `<bundleId>`, never global reset or `grant all`) on iOS Simulators, mirrors browser capability posture (`camera`, `microphone`, `geolocation`/`location`, `notifications` under `action`; `photos`/`media`, `photos-add`, `storage` requiring `file-io`), refuses personal data stores (`contacts`, `calendar`, `reminders`, `phone`, `sms`, `call-log`, `siri` with `native-permission-personal-data-refused`), unknown/privileged permissions, and non-empty `permissions` on `action: "reset"` (`native-permission-not-allowed`), checks canonical, raw, and alias keys against `ask-human` (`human-gate-override`), and refuses iOS Simulator `camera`/`notifications` (`ios-simulator-permission-unsupported`). Adds `app_file_push` and `app_file_pull` gated behind BOTH `native-device` and off-by-default `file-io`, confined to `$BROWX_WORKSPACE` (`resolveWorkspaceReadPath` / `resolveWorkspaceWritePath`) with a 50 MiB size cap, strict filename sanitisation (preserving leading `_` on reserved Windows names such as `_CON`), remote path validation (max 4 segments, no `..` or leading `/` or `-`), multi-segment prefix and leaf symlink refusal across host workspace, Android `scratch` (`/sdcard/Download/browx-<16hex>/`), Android debuggable `run-as` `app-data` (under `files/`, refusing non-debuggable apps with `android-app-not-debuggable`), and iOS Simulator containers (`media` via `simctl addmedia` with strict extension allowlist, `scratch` under `Documents/browx-<16hex>/`, and `app-data`), per-session scratch cleanup on close (registered only after container validation, including close-during-start races), and serial/UDID-free descriptors (`container:...` / `photos:...`). Physical Android devices (`android-device-permissions-refused`, `android-device-file-transfer-refused`) and real iPhones (`ios-device-permissions-refused`, `ios-device-file-transfer-refused`) always refuse. Tested against unit fakes and POSIX stand-in `adb`/`xcrun` keystones; not yet verified on real emulators, simulators, or phone hardware.

### Fixed

- **`android-app` physical-device password-field focus check before typing.** Re-checks the focused accessibility node via a fresh hierarchy read immediately before `typeText` in `fill` (ref, selector, and coordinates) and non-keycode `press`, and omits candidate text or key values from `android-device-secure-field` refusal descriptors.

## [0.23.0] - 2026-12-01

**Upgrading from 0.22.0.** Nothing changes for default browser servers. The new `macos-app`, `linux-app` and `windows-app` desktop engines sit behind the off-by-default `native-desktop` capability and require `BROWX_DESKTOP_APPS` in the environment. No prebuilt desktop helper release is published yet (D20 pin slots remain empty), so `linux-app` and `windows-app` refuse with `<kind>-helper-missing` unless `BROWX_DESKTOP_HELPER_PATH` points at a local `cargo build --release` binary from `helpers/desktop/`, and `macos-app` requires a locally built `Browxai Desktop Helper.app`; Windows and Wayland helper runtimes are not yet verified on real hardware. The three notes below apply only to `ios-app` and `android-app` sessions (`native-device`, also off by default).

**Upgrading: `android-app` drives emulators only.** Before this release an `android-app` session drove any device `adb` listed, a physical one included. It now refuses any serial that is not `emulator-<port>` with `android-device-real-refused`, and `device_list` counts non-emulator Android devices in `androidDevicesNotAllowed` without listing or probing them. Start an emulator with `device_boot({avd})` and point `BROWX_ANDROID_APP_SERIAL` at an `emulator-<port>` serial when multiple emulators are running. Emulator sessions are unchanged.

**Upgrading: native `snapshot` and `find` role names changed for dialogs and menus.** On `ios-app`, XCUITest `Alert`, `Sheet`, `Popover`, `Dialog` and `Menu` nodes now map to `alertdialog`, `dialog` and `menu` where they previously read `generic`. On `android-app`, an alert dialog panel (`/parentPanel`) now maps to `alertdialog` and a foreign-package top-level window root maps to `dialog`. Refs for those nodes, and for unidentified descendants whose structural path runs through them, differ from earlier versions. Refs never persist across sessions, so nothing stored breaks.

**Upgrading: native `fill` and `press` now refuse `<NAME>` aliases when `secrets` is on.** Before this release, passing `<NAME>` to `fill` or `press` on `ios-app` or `android-app` typed the literal `<NAME>` string into the app. With the `secrets` capability enabled, a registered alias now refuses with `native-secret-unsupported` and an unregistered `<NAME>` refuses with the standard web message before any tap or key input runs. With `secrets` off, nothing changes.

### Added

- **`ActionResult.structure` region diffs on `ios-app` and `android-app`.** `click`, `fill`, `press`, `scroll`, `go_back` and `navigate` now diff appeared and removed landmark regions (dialogs, alert dialogs, menus, tab bars and toolbars) inside the app's own hierarchy via the shared `native-structure` helper. `click` and `fill` on ref or selector targets reuse the fresh pre and post hierarchy reads they already take; a failed hierarchy read leaves `structure` empty, appends one warning naming the cause, and never flips `ok`. Console and network slices stay empty.
- **The `native-desktop` capability and three desktop-app engine kinds, `macos-app`, `windows-app` and `linux-app` (RFC 0016).** Off by default with a startup warning, and required at session creation and by the five new tools. Each kind refuses on another OS (`<kind>-os-unsupported`), and `native-device` does not stand in for it. Native helpers live in `macos/desktop-helper/` and `helpers/desktop/`, with no prebuilt helper release published yet (D20 pin slots stay empty, so `linux-app` and `windows-app` refuse with `<kind>-helper-missing` unless `BROWX_DESKTOP_HELPER_PATH` points at a local `cargo build --release` binary).
- **`BROWX_DESKTOP_APPS` and `BROWX_DESKTOP_APP`.** The exact apps a desktop session may reach, in each OS's identity form, and the default target. Environment only, never a config-store key, and a value that does not parse refuses the session. The rate limits (`BROWX_DESKTOP_MAX_*`), the snapshot ceiling, the human-first pause (`BROWX_DESKTOP_HUMAN_IDLE_MS`) and `BROWX_DESKTOP_QUIT_ON_CLOSE` work the same way.
- **The `native_desktop_app` confirm hook**, in the default `BROWX_CONFIRM_REQUIRED` set. An app off the list, or a listed app from the built-in high-reach list of terminals, browsers, password managers, settings, installers and remote-access tools, asks a person every time. `approve_actions` cannot grant it, and leaving it out of the list makes those apps refuse with no prompt.
- **Five tools: `desktop_app_list`, `desktop_app_launch`, `desktop_app_quit`, `desktop_window_list` and `desktop_window_focus`.** Each needs a desktop session and refuses on any other engine with `desktop-engine-required`.
- **`browxai doctor` has a `desktop` group** when `native-desktop` is on or a desktop kind is selected: the allowlist, the default target, the limits and the helper state. It never fails doctor.
- **macOS desktop helper (`macos/desktop-helper/`, RFC 0016).** Plain-`swiftc` helper targeting macOS 14 (`com.kalebtec.browxai.desktop-helper`, `LSUIElement`, hardened runtime, zero entitlements) packaged inside `Browxai.app/Contents/Library/LoginItems/Browxai Desktop Helper.app` by `scripts/macos/build-app.sh`, signed inside-out by `release-app.sh`, and checked by `verify-app.sh`. Serves `hello`, `requestPermissions`, `apps`, `windows`, `tree`, `find`, `frontmost`, `hitTest`, `humanIdleMs`, `captureWindow`, guarded Accessibility and `CGEvent` input, and polite app lifecycle (`launch`, `quit`, `focusWindow`) over a mode `0600` Unix socket with same-UID and bundled-node code-signature peer verification, enforcing foreground, window-bounds/hit-test, human-first idle pause (`1500 ms` default), operator Stop, secure-field and macOS Secure Event Input refusal, and chunked text typing with per-chunk focus checks (`desktop-focus-moved`). Real-Mac signing/notarization and the manual Mac keystone have not yet run on macOS hardware.
- **Shared desktop transport, read and action substrates, guard rails, and `browxai desktop permissions` (RFC 0016).** Adds `desktop-socket-transport.ts` with POSIX owner/mode/symlink verification, `desktop-connect.ts` (`connectorFor`), `connect-macos.ts`, desktop hierarchy/snapshot/element/capture/target substrates (window PNG and lossless region cropping via `screenshot_region`, `jpeg` refused), `DesktopActionSubstrate` covering `click`, `fill`, `press`, `hover`, `scroll`, `select`, `choose_option`, `wait_for`, `double_click`, `drag`, and `mouse_down` / `mouse_move` / `mouse_up` with `ActionResult.structure` region diffs via `observeStructure`, per-session rate limits (`BROWX_DESKTOP_MAX_*`), `native_desktop_app` confirmation, `nativeAliasRefusal` before any helper round trip when `secrets` is enabled, `browxai desktop permissions` (operator-run only, never touches TCC or `tccutil`), per-OS `browxai doctor` desktop helper rows, and a POSIX Unix socket fake-helper keystone exercising the desktop surface in CI.
- **Linux X11 + AT-SPI2 desktop helper workspace (`helpers/desktop/`), D20 helper pinning, and `browxai desktop helper install|status` (RFC 0016).** Adds the Rust workspace (`protocol`, `core`, `backend-linux`, `backend-windows`, `bin`) with AT-SPI2 tree walks, `Action.DoAction`, `EditableText.SetTextContents` (refusing `password text`), XTest pointer/key/chunked-text/scroll input with in-helper foreground, hit-test and human-first fences, and X11 `GetImage` PNG capture over a `0600` UID-verified Unix socket. Wires Linux action fallback (`linux-app-action-unsupported`) into `DesktopActionSubstrate`, adds D20 release pin slots in `src/engine/adapters/desktop/helper-pins.ts` (empty until a helper release is published), the HTTPS-only + streaming SHA-256 installer, `connect-linux.ts` wired into `desktop-connect.ts`, `doctor-desktop-linux.ts`, the GTK 3 fixture and `linux-app.keystone.test.ts` on Xvfb + D-Bus + AT-SPI2 (gated on `scripts/ci-affected.mjs needs desktop` in `.woodpecker/desktop.yml`).
- **Windows UI Automation desktop helper (`helpers/desktop/crates/backend-windows`), input, window capture, named-pipe DACL hardening, and `windows-app` connector wiring (RFC 0016).** Implements `ping`, `listApps`, `listWindows`, `tree` (`CUIAutomation8` with `CacheRequest` batching, password fields never reading `ValuePattern`), `find`, `frontmost`, `hitTest`, `humanIdleMs`, UIA pattern actions (`Invoke`, `Value`, `SelectionItem`, `ExpandCollapse`, `ScrollItem`, `Toggle`), guarded `SendInput` pointer/keyboard/chunked-text/scroll behind in-helper foreground, hit-test, human-first (`1500 ms` default), fail-closed `IsPassword`, system/UAC surface, non-elevated UIPI (`windows-app-elevated-target`), and operator Stop fences, polite `WM_CLOSE` quit (never `TerminateProcess`), explicit-path `CreateProcessW` launch, bounded `PrintWindow(PW_RENDERFULLCONTENT)` PNG capture, and owner-only protected named-pipe DACLs (`O:<sid>D:P(A;;GA;;;<sid>)`) with `FILE_FLAG_FIRST_PIPE_INSTANCE`, `PIPE_REJECT_REMOTE_CLIENTS`, same-session and `TokenUser` SID verification. Wires `connectWindowsHelper` into `desktop-connect.ts` with verified D20 pin/override binary resolution and per-session `\\.\pipe\browxai-desktop-<nonce>` spawning, and adds `doctor-desktop-windows.ts`, the PowerShell WinForms fixture, manual `windows-app.keystone.test.ts`, and the Windows scheduled-task runbook. Windows helper runtime behavior has not yet been verified on Windows hardware.
- **Linux Wayland portal backend in `helpers/desktop/crates/backend-linux` (RFC 0016).** Detects Wayland sessions (`WAYLAND_DISPLAY` / `XDG_SESSION_TYPE=wayland`), keeps AT-SPI2 shared for window enumeration (`atspi:<path>`), tree walks, element actions, active-window foreground checks, and `Component.GetAccessibleAtPoint` hit tests, routes pointer, keyboard, chunked text, and scroll input through `org.freedesktop.portal.RemoteDesktop` (with `ScreenCast.SelectSources` stream coordinate binding and `persist_mode = 0`, never caching consent across sessions and never using `uinput`), routes window capture through `org.freedesktop.portal.Screenshot` (`interactive: true`, refusing protected system/portal/polkit surfaces), and queries `org.gnome.Mutter.IdleMonitor` / `org.freedesktop.ScreenSaver` for human-first idle checks. Fails closed with `linux-app-portal-denied`, `linux-app-portal-unavailable`, `linux-app-portal-error`, `linux-app-wayland-foreground-unavailable`, and `linux-app-wayland-idle-unavailable`. Forwards `WAYLAND_DISPLAY` and `XDG_SESSION_TYPE` in `connect-linux.ts` and adds Wayland portal diagnostics to `browxai doctor`. Wayland portal runtime behavior has not yet been verified on a real Wayland compositor (CI runs X11/Xvfb only).

### Changed

- `go_back`, `go_forward`, `set_viewport` and `act_and_diff` run the engine gate, so an engine can refuse them by name. No shipped browser engine does.
- **`act_and_diff` on `ios-app` and `android-app` returns the standard engine refusal.** Both phone engines now declare `act_and_diff` in `refusedTools` (`{ ok: false, error, engine, hint }` pointing at `snapshot`), and `act_and_diff` also checks the `page` sub-interface gate as a backstop on any Page-free engine before reaching `requirePage`. A caller that previously matched the raw "has no browser page" text should match `ok: false` and `engine` instead.
- **Behavior change: `android-app` enforces an emulator-only serial gate.** `open_session({ engine: "android-app" })` now accepts only `emulator-<port>` serials and refuses non-emulator serials (USB hardware serials, `host:port`, wireless-debugging names) with `android-device-real-refused` before any shell command runs against them. `device_list` lists emulators only and reports non-emulator Android devices as a count in `androidDevicesNotAllowed` without calling `getprop` on them. The live `android-app` keystone gate also selects `emulator-<port>` rows by default unless `BROWX_ANDROID_APP_SERIAL` is set. Emulator sessions are unchanged.
- **Behavior change: native `fill` and `press` refuse `<NAME>` secret aliases when `secrets` is enabled.** `ios-app` and `android-app` check `nativeAliasRefusal` before element resolution or input via `SubstrateDeps.secretsFor` (supplied only when `secrets` is on), returning `native-secret-unsupported` for a registered alias or the web unregistered-alias message without reading secret values or touching the device. The per-fill "secrets do not materialise" warning is removed. With `secrets` off, strings continue to type literally.
- `fill_form`, `watch` and `act_and_sample` run the `page` sub-interface gate before touching a browser page, so sessions on engines without a Playwright page (`ios-app`, `android-app`, `safari` and the desktop engines) return the standard structured refusal instead of throwing.

### Fixed

- **A session's first `navigate` off `about:blank` gets a 15,000 ms cold-start budget floor.** When no explicit `timeoutMs` is passed and `actionTimeoutMs` has not been lowered below the 5,000 ms default, the first navigation off `about:blank` uses a 15,000 ms deadline floor so cold browser startup and initial content-process commit do not trip the 5,000 ms anti-wedge cutoff under load. Explicit `timeoutMs`, lowered `actionTimeoutMs`, every subsequent navigation and every other action keep their existing deadlines.
- **`navigate` no longer fails on a page that loaded while Playwright's `goto` stayed pending.** On Firefox and Chromium a first navigation could commit and parse the requested page and still return `ok: false` with the deadline error, because `goto` never resolved. Shortly before the deadline `navigate` now checks the page once, for at most 500ms: when it is on the requested URL (the fragment and a trailing slash are ignored) and `document.readyState` is `interactive` or `complete`, the result is `ok: true` with the warning `navigate: page loaded but the load event did not resolve within the deadline`. A slow server, a page still loading, a landing on another URL or on `about:blank`, a reload of the current URL that never commits, and a redirect or 204 behave as before, and the scheme and landing checks still run on the result.
- **`navigate` keeps the first navigation live across a commit-stall resend.** Racing the original `goto` alongside the resend prevents a late commit from failing the resend with a same-URL interruption error when the requested document loads.
- Managed sessions now open their own fresh page at launch and close the browser's blank startup tab.
- **`toDiskName` now handles Windows reserved device names and trailing dots or spaces.** On-disk names produced by `downloads_capture`, `asset_export`, `page_archive` and `element_export` now strip trailing dots and spaces (including any exposed by the 200-character length cap) and prefix Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without extension) with `_`, while keeping caller-facing masked download names unchanged.
- Resolved `cross-spawn` to `>= 7.1.2` via `pnpm.overrides`.

## [0.22.0] - 2026-11-28

**Upgrading from 0.21.0.** Behavior change for default servers: tools that write a file into the workspace now need `file-io`, which is off by default. That covers `pdf_save`, `heap_snapshot`, `perf_start` and `perf_stop`, `perf_audit`, `layout_thrash_trace`, `start_har`, `artifact_save`, `auth_save`, `profile_snapshot`, `open_session` with `har` or `recordVideo`, and `dump_storage_state` or `export_playwright_script` with `path`. If you use any of them, add `file-io` to `BROWX_CAPABILITIES` (keep the defaults in the list: `read,navigation,action,human,file-io`). `dump_storage_state` and `export_playwright_script` without `path` are unchanged. In an attached session, `cookies_get`, `cookies_list`, `dump_storage_state`, `localstorage_get`, `localstorage_list`, `sessionstorage_get`, `sessionstorage_list`, `idb_get` and `heap_snapshot` now wait for the `byob_action` approval. For an unattended attached run the ways through are the ones the 0.21.0 notes give for the other held tools: remove `byob_action` from `BROWX_CONFIRM_REQUIRED`, enable `self-approval` and call `approve_actions`, or answer with a grant on the operator channel. The default `BROWX_CONFIRM_REQUIRED` gains `native_device_app`, which acts only in an `ios-app` session on a real iPhone. A custom `BROWX_CONFIRM_REQUIRED` that leaves it out makes such a session refuse an app off `BROWX_IOS_DEVICE_APPS` with no prompt; nothing else changes. `open_session({hars})` now serves only data and static requests from a HAR, as `route` does; a page, iframe, script or worker request goes to the network. If you replay whole pages from a HAR, add `eval` to `BROWX_CAPABILITIES`. With `extensions` on, `extensions_install` loads only from the workspace `extensions/` directory or from a directory outside the workspace named in the new env-only `BROWX_EXTENSIONS_DIR`; move an unpacked extension staged elsewhere into one of them. `caches_put` now refuses an HTML, XHTML, SVG or JavaScript content type without `eval` and stores other entries with `X-Content-Type-Options: nosniff`; add `eval` if you seed a service worker's cache with pages or scripts. A server whose `BROWX_CAPABILITIES` leaves out `action` now refuses `open_session` with `authState` and refuses `profile_restore`; add `action` to the list to keep them. Default servers are unchanged. A plugin tool now refuses when any capability its plugin declares is off, where it used to check only the first one. `batch`, another plugin's `api.callTool` and the SDK now check a plugin tool's arguments against its declared `inputSchema` and drop keys it does not name, as MCP clients already did. Attached sessions now open their own tab and a default launch with no installed Chrome now refuses with `chrome-not-installed`; the two notes below give `BROWX_ATTACH_CLAIM_EXISTING=1`, `BROWX_CHANNEL=chromium` and the extension rule. Text that a size cap cuts is now masked first, so a registered secret that crosses a cut no longer leaves its head in `network_body`, console and page-error text, `ws_read` frames, `find` and `text_search` context, download names and the other capped text. A download name that holds a masked `<NAME>` is saved on disk as `_NAME_`. On Firefox and WebKit, a `network_body` text body cut inside a multi-byte character now comes back as text and no longer as base64. `downloads_capture`, `asset_export`, `page_archive` and `element_export` write each of `<>:"|?*` in a file name as `_` on disk. `asset_export`'s `savedAs` is the on-disk name, and two names that reach the same file take a `-N` suffix, so a script that matched the raw name should match `savedAs` or `path`. Action results now carry `element.container` and `element.ownerControl` where they apply. Those fields never appeared before, because the page-side probe that reads them failed, so a click inside a table row, a list item or a combobox now reports more than it did. `browxai runtime` and the iOS real-device engine are new and off until you opt in; they change nothing for an existing setup.

**Upgrading: attached sessions open their own tab.** An `attached` session now opens a new tab in the attached Chrome for every session and closes it on `close_session`. It no longer claims a tab that was already open, which it used to do when one was free. Set `BROWX_ATTACH_CLAIM_EXISTING=1` in the server's environment to claim an open tab as before. Do that only with one browxai server per attached Chrome, since a second server cannot see the first one's leases. Attached Electron apps are unchanged.

**Upgrading: a default launch with no installed Chrome now refuses.** A chromium session with no `channel` launches the installed Google Chrome and nothing else. On a machine without Chrome it used to fall back to Playwright's bundled Chromium with a logged warning. It is now refused with `chrome-not-installed`. Set `BROWX_CHANNEL=chromium` (or `channel: "chromium"` in config or `open_session`) to use the bundled build, as containers and CI without Chrome now need to. The reference `deploy/Dockerfile` sets it. `extensions_install` also needs that opt-in: a session opened with no channel is refused with `extensions-need-chromium` and keeps running.

### Added

- **`browxai runtime status`, `rollback` and `gc`.** A runtime directory, `BROWX_RUNTIME_DIR` or `~/.browxai-runtime`, keeps each browxai release in its own `versions/<v>` folder, names one with a relative `current` symlink, and starts it through one launcher, `<runtime>/bin/browxai`, a POSIX `sh` script that resolves `current` once and runs that version with every argument unchanged. `status` prints the kept versions and the processes that use them, and `--json` prints the same as JSON. `rollback` points `current` back at the previous version with no network. `gc` keeps three versions and removes older ones that no running process uses. Every verb refuses a runtime directory or `versions/` that is a symlink, writable by group or others, or owned by another user, a directory that overlaps the workspace or has no `layout.json`, and running as root, and it exits 2 inside the signed macOS app. Settings come only from `BROWX_RUNTIME_*` variables and the runtime's own `runtime.json`. Nothing runs in the background and nothing changes unless you create a runtime.
- **`browxai runtime install`, `update` and `uninstall`.** `install` creates the runtime directory, records the `node` it runs on, writes the launcher and installs the channel's newest version. `update` installs a newer version, or the one `--version` names, next to the current one with npm (exact version, `--ignore-scripts`, `--before` one hour after it was published), requires `npm audit signatures` to pass, runs the staged copy once (`--version`, an MCP handshake and `doctor --json`, no browser), and only then switches `current`. A version that fails a step never becomes current. `--check` downloads nothing. `install --write-client-config` points existing client entries that run an installed browxai or `npx browxai` at the launcher, in the active config of each client only, plus each directory named with `--profile-dir`; Claude Code entries get printed `claude mcp` commands. `uninstall` removes the runtime directory. See the [runtime guide](https://browxai.com/guides/runtime-updates/).
- **A background job keeps a runtime current.** `browxai runtime install` now also installs a job that runs `<runtime>/bin/browxai runtime update --auto` every hour as you: a launchd user agent (`com.kalebtec.browxai.runtime-update`) on macOS, a systemd user timer and service (`browxai-runtime-update`) on Linux, none on Windows. `--auto` contacts the npm registry every 6 hours plus up to 60 random minutes, waits 10 to 30 minutes after a restart, makes at most 6 contacts and 2 applies a day, applies a release only 24 hours after it was published (`cooldownHours` in `runtime.json`), and applies it with the same checks as a manual update. A version that fails its checks 3 times, or fails `npm audit signatures` once, is held. Offline, it changes nothing, exits 0 and waits 1 hour, doubling up to 24, before the next contact. A lock keeps one update running at a time, and `<runtime>/journal.jsonl` records every check, apply, rollback and gc. The job's `PATH` starts with the directory of the node `install` recorded, so it finds the same node and npm under mise, nvm or Homebrew. To turn it off, set `"autoUpdate": "off"` in `<runtime>/runtime.json`, or run `browxai runtime install --no-agent`, which installs no job and removes one an earlier install added. `browxai runtime uninstall` removes it too. No MCP tool, capability or default changes, and nothing changes unless you create a runtime.
- **`browxai doctor` has a `runtime` row.** It shows the version `current` names, the channel, the last and next check and the auto-update setting, from the runtime's files with no network call. It warns about a version that waits or is held, a server older than `current`, a deprecated `current`, a recorded node that is gone and a missing background job. It fails doctor only when a version failed signature or provenance verification. Outside a runtime it is an informational line that names the path that won't update.
- **The runtime update self-check runs the staged `runtime status --json`.** A release whose updater can't start never becomes `current`, so it can't leave a machine with no way to update.
- **The runtime launcher follows a symbolic link to itself.** A link to `<runtime>/bin/browxai` in a directory on `PATH` runs the runtime the launcher belongs to. Each `browxai runtime update` rewrites the launcher when its text changed.
- **`browxai doctor --json`.** Prints every row as one JSON document with the same exit code. `browxai runtime update` compares it between the current and the staged version.
- **`browxai init` run through a runtime's launcher writes the launcher path.** The entries it creates name `<runtime>/bin/browxai`, so they follow `browxai runtime update` with no edit. Run from anywhere else, `init` is unchanged.
- **`browxai runtime config` reads and sets the runtime's settings.** With no setting it prints the channel, auto-update and `cooldown-hours` values and where each comes from. `config auto-update on|off`, `config channel latest|next` and `config cooldown-hours N` (0 to 720) write `runtime.json`. Any other word is a usage error that writes nothing, a `runtime.json` that doesn't parse is left alone, and a `BROWX_RUNTIME_*` variable that overrides the new value is named. The settings still come only from those variables and `runtime.json`, never from the workspace config or a tool.
- **Upgrading notes for runtime updates.** The build writes `dist/upgrading.json` from this CHANGELOG's Upgrading notes, so the npm package carries them without the CHANGELOG. After a switch, `browxai runtime update` copies the notes of every version it crossed to `<runtime>/notes/<version>.md` and the journal. `browxai runtime notes [V]` prints them, doctor's `runtime` row warns until you read them, and the first server that starts on the new version prints one line to standard error naming the command. A release whose note is "Nothing to do." adds none.
- **The runtime's background job falls back to the previous version's updater.** When the current version's updater exits 1 on three hourly runs in a row, the launcher runs the previous version's updater once for the next run, writes a `fallback` line to the journal, and doctor says so until the current updater succeeds. Nothing changes unless you run `browxai runtime install`.
- **A `serve --socket` daemon under the runtime moves to a new version when idle.** Started through the runtime launcher, it reads `current` every 5 minutes, a local read with no network. Once `current` names another version and no client has been connected and no session open for 15 minutes, it logs one line and exits 75, so a launchd job with `KeepAlive` and `SuccessfulExit` false or a systemd unit with `Restart=on-failure` starts it on the new version, and a connected bridge reconnects. Set `BROWX_RUNTIME_DAEMON_RESTART=off` in the daemon's environment to keep it running. A daemon started any other way is unchanged.
- **The runtime holds a new major version (RFC 0015, D7).** From 1.0 on, `browxai runtime update` and the background job hold a version whose major is higher than `current`'s, 1.0.0 over a 0.x included, and name the reason. `browxai runtime update --allow-major` applies it once, and `browxai runtime config major allow` (`"majorPolicy": "allow"` in `runtime.json`) lets the job apply it too. `config major hold` is the default, and a value it doesn't know counts as `hold`. Before 1.0 minors still cross on their own. Nothing runs in the background unless you run `browxai runtime install`, and `browxai runtime config auto-update off` turns the job off.
- **The runtime holds a version your node can't run.** A version whose `engines.node` excludes the node the runtime runs is held with a reason that names the range, the node and its version, and doctor's `runtime` row shows it.
- **The runtime holds a Playwright bump on a machine with no Google Chrome (RFC 0015, D20).** When a staged version moves `playwright-core` and the current version's doctor finds no Google Chrome, the version is held and its staged copy removed, with a reason that names `browxai runtime update --version V` and the `npx playwright-core@<version> install chromium` to run after it. The updater never downloads a browser. A machine with Google Chrome applies the version as before.
- **`browxai runtime rollback --to V` and the hold after a rollback.** `--to V` switches to any kept version with no network. The version a rollback leaves is held as "rolled back by user" until a newer version is applied or `browxai runtime update --version V` names it. `update --version V` applies any held version, and doctor's `runtime` row and `browxai runtime status` show held versions with their reason, also with auto-update off.
- **`browxai runtime uninstall --keep-versions`.** Removes the background job, the launcher, the settings and the state, and keeps `versions/` and `layout.json`, so running servers keep their files and a later `browxai runtime install` switches to a kept version with no download.
- **`browxai runtime install --link`.** Links `~/.local/bin/browxai` to the launcher and prints each step. It never replaces a file there that isn't a link to this launcher, says when `~/.local/bin` is not on `PATH`, and names another `browxai` that comes earlier on `PATH`. `browxai runtime uninstall` removes the link while it points at the launcher.
- **The runtime pins each version's provenance to the release workflow (RFC 0015, S3).** After `npm audit signatures`, `browxai runtime update` and the background job read the version's attestations from `dist.attestations.url` and require its SLSA provenance (`https://slsa.dev/provenance/v1`) to name the repository `https://github.com/kalebteccom/browxai`, the workflow `.github/workflows/release.yml` and the tag `refs/tags/v<version>`, in the statement and in its signing certificate, for this package at this version with the tarball's sha512. A version with no attestation, an unknown predicate or any other value is held for good as failing verification, and doctor's `runtime` row fails. An attestation that can't be downloaded counts as an ordinary failed attempt. The download is one plain GET on the registry's host with no credentials. It runs only in `update` and the background job, and `browxai runtime config auto-update off` turns the background job off.
- **The runtime's `next` channel.** With `browxai runtime config channel next` or `BROWX_RUNTIME_CHANNEL=next`, an update takes the `next` dist-tag when it names a newer version than `latest`, and `latest` otherwise, so a machine on a prerelease moves on to the release that passes it. The delay, the deprecated skip, the holds (a new major version included) and every check are the same as on `latest`. Prerelease tags now publish under the `next` dist-tag. On `latest` with a prerelease as `current`, doctor's `runtime` row says it stays until `latest` passes it.
- **`device_list` can list an allowlisted iPhone (RFC 0014, first slice).** With `BROWX_IOS_TARGET=device` in the server's environment, `device_list` runs `xcrun devicectl list devices` and returns `iosDevices`: each iPhone or iPad on `BROWX_IOS_DEVICE_ALLOWLIST` (CoreDevice identifiers or hardware UDIDs, exact match) as `{id, model, osVersion, pairingState, tunnelState, transport, developerMode}`, plus `iosDevicesNotAllowed`, a count of the others. No row carries a device name or a hardware UDID. With the target unset, `devicectl` does not run and the two new fields are `[]` and `0`; nothing else changes. An `ios-app` session on the `device` target refuses with `ios-device-not-allowlisted` when the device is not on the allowlist, and drives the phone through the real-device engine when it is (see the entry below). `BROWX_IOS_TARGET` takes `simulator` or `device`, and any other value fails `device_list` and `open_session` on `ios-app`. All of it sits behind `native-device`, which is off by default. The `devicectl` JSON field names come from Xcode 15 and 16 and have not been checked against Xcode 26.5 yet.
- **`browxai doctor` has an `ios-device` group.** With `BROWX_IOS_TARGET=device` it checks the device and app allowlists (`BROWX_IOS_DEVICE_ALLOWLIST`, `BROWX_IOS_DEVICE_APPS`), `devicectl`, the named phone's pairing, tunnel, Developer Mode and developer disk image state, and WebDriverAgent at `BROWX_IOS_WDA_URL`: an answer within 3 seconds, `ready`, the iOS version against the phone's, and the lock state. The rows warn and never fail doctor. They print the model and iOS version and never a device name, a UDID or the phone's address.
- **An `ios-app` session can drive one allowlisted iPhone (RFC 0014).** With `BROWX_IOS_TARGET=device`, `open_session({engine:"ios-app"})` opens on the phone named by `BROWX_IOS_DEVICE_ALLOWLIST`, with `BROWX_IOS_APP_ID` on `BROWX_IOS_DEVICE_APPS` and `BROWX_IOS_WDA_URL` pointing at a WebDriverAgent you started on the phone. Install and the app list go through `xcrun devicectl`; launch, terminate, deep links and screenshots through WebDriverAgent. Session open checks pairing, the tunnel, Developer Mode and the lock state, ties the WebDriverAgent address to the phone (`ios-device-wda-mismatch`), and leases the phone to one session. `app_uninstall` and `app_reset` still refuse. Behind `native-device`, off by default; with `BROWX_IOS_TARGET` unset nothing changes.
- **Guard rails for that phone session.** A foreground fence refuses input, `snapshot` and `screenshot` when the frontmost app is off `BROWX_IOS_DEVICE_APPS`. `navigate` opens only schemes on the new `BROWX_IOS_DEVICE_URL_SCHEMES` (unset refuses every deep link). `press` sends `home`, `volumeUp` and `volumeDown` only. Per-session rate limits (5 installs, 30 launch or terminate calls, 20 deep links, 3,000 inputs, 5 inputs per second) are set with `BROWX_IOS_DEVICE_MAX_*`. A new confirm hook, `native_device_app`, asks a person before each launch or install of an app off the list or a listed `com.apple.` app; `approve_actions` cannot grant it. The `native-device` startup warning gains a line naming the phone's model, iOS version and allowlisted app count.
- **The iOS real-device engine is unverified on hardware.** `BROWX_IOS_TARGET=device` and the four entries above (the `device_list` rows, the `ios-device` doctor group, the `ios-app` session on a phone and its guard rails) have run only against test fixtures and a fake phone. No run on a Mac with a real iPhone is recorded for this release. Pairing, the tunnel, install, launch, deep links, screenshots, input and the foreground fence have not run end to end on hardware, and the `devicectl` JSON field names have not been checked against Xcode 26.5. It stays behind `native-device`, off by default, and does nothing with `BROWX_IOS_TARGET` unset. Treat it as experimental, and report a device that behaves differently from this description.

### Changed

- **Behavior change: `caches_put` stores documents and scripts only with `eval`.** A service worker can answer the page from CacheStorage, so a stored entry reaches the page the way a `route` answer does. Without `eval`, an HTML, XHTML, SVG or JavaScript `content-type` returns the standard refusal with `requiredCapability: "eval"`, and every other entry is stored with `X-Content-Type-Options: nosniff`, so the browser does not run a JSON-typed body as a classic script. Every `Content-Type` key counts, whatever its case, and a comma-separated value is executable when any part is; the same content-type check now applies that rule to `route`, `route_queue` and `sw_intercept_fetch`. With `eval` the headers are stored as given. **Upgrading.** If you seed a service worker's cache with pages or scripts, add `eval` to `BROWX_CAPABILITIES`.
- **Behavior change: `extensions_install` loads only from `extensions/` or `BROWX_EXTENSIONS_DIR`.** An unpacked extension must sit under the workspace `extensions/` directory, which joins `plugins/` and the profile directories as write-protected, so no tool writes there, `asset_export` with an `intoDir` included. An operator who keeps extensions outside the workspace sets `BROWX_EXTENSIONS_DIR` to that directory in the server's environment; no config layer or tool sets it, and a value that overlaps the workspace is refused. This replaces the list of tool output directories the install refused. **Upgrading.** Move an extension staged elsewhere in the workspace into `extensions/`, or point `BROWX_EXTENSIONS_DIR` at its parent directory.
- **In an attached session, the web storage and IndexedDB reads and `heap_snapshot` wait for the `byob_action` approval.** `localstorage_get`, `localstorage_list`, `sessionstorage_get`, `sessionstorage_list` and `idb_get` return what the person's own apps stored, where sites keep session tokens, so they opt in to the hold as the cookie reads do. `heap_snapshot` is no longer exempt: the snapshot holds the attached tab's whole JS heap. On a server without `file-io` it is refused before the prompt. All of them run without asking in a `persistent` or `incognito` session.
- **Behavior change: `open_session` replays HAR documents and scripts only with `eval`.** A HAR passed in `hars` answers data and static requests (`xhr`, `fetch`, `eventsource`, `image`, `media`, `font`, `stylesheet`, `texttrack`, `manifest`), as `route` does; a matching page, iframe, script or worker request goes to the network. With `eval` on, the HAR answers every match as before. The `open_session` result now carries `fulfils: "data"` or `"all"` next to `harsReplay`. **Upgrading.** If you replay whole pages from a HAR, add `eval` to `BROWX_CAPABILITIES`.
- **Behavior change: tools that write a workspace file need `file-io`.** `pdf_save`, `heap_snapshot`, `perf_stop`, `start_har` and `artifact_save` write a file on every call, and `open_session` writes one for `har` and `recordVideo`. They now return the standard refusal with `requiredCapability: "file-io"` when the capability is off, before anything is written or launched. `dump_storage_state` and `export_playwright_script` need it only with `path`, and still return their result inline without it. `perf_start` needs it too: a trace leaves only through the file `perf_stop` writes, so a server without `file-io` no longer starts one. `perf_audit` and `layout_thrash_trace` need it as well, since every call writes its trace evidence under `<workspace>/perf/`. `auth_save` writes its slot under `.auth-states/` and `profile_snapshot` its copy under `profile-snapshots/`, so both need it too. Each tool keeps its own capability (`action`, `read` or `human`) and adds `file-io` for the write. The `.browx` archive and the diagnostics JSONL stay under `replay` and `diagnostics`, and reading a workspace file needs no `file-io`. On an engine that lacks the tool, the engine refusal still comes first. A `start_har` or `open_session` HAR with `embed` or `attach` bodies on a server without either capability names `network-body` first.
- **In an attached session, `cookies_get`, `cookies_list` and `dump_storage_state` wait for the `byob_action` approval.** Each returns cookie values from the person's own browser, and cookie values can carry credentials. They stay `read` tools and run without asking in a `persistent` or `incognito` session. `test/architecture/byob-hold-completeness.test.ts` now pins the tools that opt in to the hold, with the reason for each, beside the ones that opt out.

### Fixed

- **A default launch no longer switches to the bundled Chromium on its own.** With no `channel` set and no Google Chrome installed, `open_session` returns `{ok: false, code: "chrome-not-installed"}` with a message that says to install Chrome or set `BROWX_CHANNEL=chromium`. A tool that opens the session on first use fails with the same message. A launch that loads extensions and names no channel is refused with `extensions-need-chromium`, before the running session is closed, and the `extensions_*` rebuild now relaunches on the channel the session opened with. `browxai doctor`'s `chrome` row says whether Chrome is installed and what a session with no channel will launch, and fails when that launch would be refused. Its `chromium` row fails when `channel` is `chromium` and the bundled build is not downloaded. `browxai init`'s smoke check uses `BROWX_CHANNEL` when it is set, and on a machine without Chrome it checks the bundled build and prints a note saying a session with no channel will be refused.
- **Two browxai servers attached to one Chrome no longer bind the same tab.** The attach lease table lives in one process, so a second server saw the first one's leased tab as free and could claim it, and both sessions then drove one page. Each attached session now opens its own tab by default. `BROWX_ATTACH_CLAIM_EXISTING=1`, read from the environment only, restores claiming a tab that was already open. Chrome on Android follows the same default; Electron apps, which cannot create a tab, still claim their open windows.
- **Long device filters and diagnostics arguments are masked before they are cut.** The filters a page passes to `requestDevice`, kept for `device_requests` when they serialise past 4,096 characters, and the diagnostics record of a call (string arguments over 256 characters and the 80-character `eval_js` expression head) are masked with the session's registered secrets first, so no head of a registered value that crosses the cut is kept.
- **Plugin tools check every declared capability and parse their arguments on every caller.** The gate on a plugin tool used to check only the first capability its plugin declared; it now refuses when any of them is off and names that one in `requiredCapability`. A plugin's declared `inputSchema` was applied only on the MCP wire; `batch`, another plugin's `api.callTool` and the SDK now get the same refusal for arguments that do not match, and undeclared keys are dropped for them too.
- **`open_session({authState})` needs `action`, as `storageState` does.** A saved slot writes cookies and storage into the new session, so a server whose `BROWX_CAPABILITIES` leaves `action` out now returns the standard refusal with `requiredCapability: "action"` before anything launches. Default servers are unchanged.
- **`profile_restore` needs `action` as well as `human`.** It replaces a profile's cookies and storage with a snapshot's, the same seeding `open_session({storageState})` does. A server without `action` now refuses it. Default servers are unchanged.
- **A downloaded or exported file name no longer holds a character Windows refuses.** `downloads_capture` and `asset_export` write each of `<>:"|?*` in a name as `_` on disk, and `page_archive` and `element_export` do the same for a URL extension. A masked name `<NAME>` is saved as `_NAME_`. `downloads_capture` keeps `<NAME>` in `suggestedFilename` and `rawSuggestedFilename`, and `path` holds the real file. In `asset_export`, `savedAs` is the on-disk name (`_NAME_.png`), so `join(intoDir, savedAs)` opens the file, and two names that reach the same file on disk, such as `a?b.png` and `a_b.png`, take a `-N` suffix. Windows reserved device names such as `CON` are left as they are.
- **Action results report the row and owning control again.** Since 0.8.0 the `element.container` and `element.ownerControl` fields never appeared in `click`, `fill`, `select` or the other action results, because the page-side probe that reads them threw in the browser and the error was dropped. A click inside a `<tr>`, `<li>` or `role=row`/`listitem`/`article` now reports the row's `kind`, `rowKey`, `rowText` and `changed`, and one inside a combobox, listbox or similar control reports its label and text before and after. Callers that never saw these fields will now get them.
- **`navigate` sends a stalled navigation again once.** On Firefox a first navigation sometimes got its document response and never loaded it, so the page stayed on `about:blank` and `navigate` returned the anti-wedge timeout. When the main-frame document response is in and the frame hasn't committed 1,500 ms later, `navigate` sends the navigation again once, inside the same deadline, and the result carries a warning saying so. A server that is slow to answer is never resent, since the 1,500 ms start only once its response arrives. Redirects, 204 and 205 responses don't count.
- **Diagnostics no longer records a `register_secret` value.** The recorder drops the same argument fields the replay log drops (the `register_secret` value, a `cookies_set` value, an inline storage state) before it writes a call, so a value the registry refused never reaches the JSONL.
- **A WebSocket or SSE frame over 2,000 characters is masked before it is cut.** `ws_read`, the action-result frame slice and the replay log used to cut first, which left the head of a registered value that crossed the cut unmasked.
- **Text over a size cap is masked before it is cut.** `network_body`, console and page-error text, worker messages, `verify_text` and `verify_value` failures, `text_search` and `find` row context, snapshot and `find` names, ActionResult target and hit evidence, `point_probe`, `shortcut`, `shadow_trees`, `overflow_detect`, challenge evidence, download names and `asset_export` file names used to cut first, which left the head of a registered value that crossed the cut unmasked. A download name now holds its `<NAME>` alias in the file on disk as well, with `<` and `>` written as `_`. Page text is read past its cap by the longest registered form (worker messages by a fixed 4,096 characters), and a longer value that crosses the cut still leaves its head; the secrets limitations in the tool reference list the bounds. On Firefox and WebKit, a `network_body` text body cut inside a multi-byte character is now returned as text; it used to come back as base64.
- **Structured masking covers object keys and digit values.** Where a structured value is masked before it is serialised (the replay capture, diagnostics arguments, verify results), an object key holding a registered value is masked like a string, and a number whose digits contain a registered all-digit value of 6 or more characters becomes the string `"<NAME>"`.
- **`browxai bridge` says a call held during a reconnect was not sent.** A call that arrived while the bridge repeated the handshake on a new daemon connection, and that connection dropped before it was up, used to get "may or may not have run". It now gets "The call was not sent.", since it never reached the daemon.

## [0.21.0] - 2026-11-26

**Upgrading from 0.20.2.** If you use `route`, `route_queue` or `sw_intercept_fetch` to mock a page, an iframe document, a script or a worker script, add `eval` to `BROWX_CAPABILITIES` (keep the defaults in the list: `read,navigation,action,human,eval`). Without it those requests now go to the real network. Mocks of JSON and other `fetch` / XHR responses, event streams, images, media, fonts, stylesheets, text tracks and manifests work as before. `navigate` now refuses some URLs it used to load. If you open local HTML with `navigate`, including a packed replay player, add `file-io` to `BROWX_CAPABILITIES` and keep the file inside `$BROWX_WORKSPACE` (or point `BROWX_WORKSPACE` at its directory). If you navigate to `chrome:`, `view-source:` or another non-web scheme, list the scheme in `BROWX_NAVIGATE_EXTRA_SCHEMES` in the server's environment. `javascript:` URLs need `eval` and extension pages need `extensions`. `http:`, `https:`, `about:blank` and `data:` URLs are unchanged. With an origin allowlist or blocklist set, `go_back` and `go_forward` can now ask the human. Three changes to when the `byob_action` confirm hook asks, all on servers that attach to a browser. Servers that only launch their own browsers see no change. First, in an attached session the hook now holds every tool that changes the browser, about 50 more than before, among them `navigate`, `go_back`, `drag`, `double_click`, `route`, `eval_js`, `grant_permissions` and the `set_*` emulation tools. Each un-approved call waits up to five minutes for a human. For an unattended attached run, pick one: remove `byob_action` from `BROWX_CONFIRM_REQUIRED`, enable `self-approval` and call `approve_actions({ scopes: ["byob_action"], ttlSeconds })` at the start, or have the operator answer with a grant on the operator channel. Second, an attached Chrome on Android is now held the same way as attached desktop Chrome, with the same three ways through. Third, a `persistent` or `incognito` session on a server started with `BROWX_ATTACH_CDP` no longer asks. If you relied on that server asking for every session, open those sessions as `attached`. If you set `BROWX_CONFIRM_REQUIRED`, read the new startup warnings: a list that leaves out `byob_action` or `navigate_off_allowlist` turns that hold off, as it always did, and now says so. Socket clients now check the daemon's socket before they connect; see the entry on socket clients under Changed. If you call tools through the SDK, the socket daemon or `batch`, check that the arguments match each tool's input schema in `docs/tool-reference.md`: a call with a wrong-typed, missing or out-of-range argument now returns `{ok:false, error}` and does not run, as it already did over MCP. Keys a tool's schema does not name are dropped. A server started with a `BROWX_CAPABILITIES` list that leaves out `action` now refuses `open_session` with `storageState` or `hars`; add `action` to the list to keep them. If you stage unpacked extensions under a directory browxai writes into (`.artifacts/`, `.downloads/`, `archives/` and the others listed under Changed), move them to a directory of their own.

### Added

- **`browxai bridge`: an MCP server on stdio that relays to a `serve --socket` daemon (RFC 0013, first slice).** An MCP client (Claude Code, Codex, Cursor, Claude Desktop) starts its server as a child process on stdio, so until now it could not reach a daemon that the SDK and the shell route share. `browxai bridge [--socket PATH] [--connect-timeout MS]` is the command for that client's server entry. It relays every message unchanged in both directions, so the client sees the daemon's version, capabilities and tool list, and every call goes through the daemon's capability gate. It runs no tool, opens no listener and writes no file. The socket comes from `--socket` or `BROWX_SOCKET`. Other `BROWX_*` variables in the entry do nothing, and the bridge names them on standard error without their values. At start it waits up to 15 seconds for the daemon and exits 3 when none answers. When the daemon stops later, the bridge stays up: open requests and requests during the gap get a JSON-RPC error with code `-32000`, nothing is replayed, and the bridge reconnects and repeats the client's handshake. It exits 3 if the daemon comes back with a different protocol version or different capabilities. Sessions belong to the daemon: two clients that leave out `session` share `default`, and a client's sessions stay open after it exits. Exit codes are 0 (the client closed, or a stop signal), 1 (internal error, or a client line over 32 MiB), 2 (usage) and 3 (daemon unreachable, socket check failed, or changed terms). See the new guide, [Connect MCP clients to one daemon](https://browxai.com/guides/bridge/).
- **`browxai bridge --start`, for the Browxai macOS app (RFC 0013, second slice).** When no daemon answers, at start or after the connection is lost, the bridge runs the app's launcher once with `login-item start` and prints the launcher's answer on standard error. The launcher gains that command: it asks launchd to start a login agent that is already registered and allowed to run, and exits 2 with the agent's state when it is not. Nothing is registered and `browxai serve` is never run. `--start` works only when the bridge runs from inside the app. Anywhere else it exits 2. The Swift change needs a new build of the app, and none of it has run on a Mac yet: the guide lists the checks.
- **`browxai init` writes the bridge when it runs from the Browxai macOS app.** The user-level entries for Cursor, Codex and Claude Desktop, and the line printed for Claude Code, then name the app's `browxai` command by absolute path with the argument `bridge` and an empty `env`, so those clients use the app's daemon. The workspace `.mcp.json` keeps its two stdio entries, and `init` prints that a project opened with it runs its own server. Run from npm or a source checkout, `init` writes what it wrote before.
- **The `macos-app` row of `browxai doctor` says whether the app's daemon answers.** Run from the app, the row ends with `daemon reachable`, or with `no daemon on the socket` and a next step that names the launcher's `login-item status`. The check opens a connection and closes it, sends nothing and waits 2 seconds at most. The row still never fails doctor, and outside the app it is unchanged.

### Changed

- **`byob_action` holds every tool that changes an attached browser.** The hold ran inside some handlers and was missing from others. It now runs once per call in the wrapper every tool is registered through, for every tool gated by `action`, `navigation`, `eval`, `file-io`, `clipboard`, `canvas`, `extensions` or `device-emulation`. Newly held in an attached session: `navigate`, `go_back`, `go_forward`, `set_viewport`, `tab_visibility`, `double_click`, `drag`, the mouse, touch and gesture tools, `route`, `route_queue`, `ws_send`, `ws_intercept`, `worker_message_send`, `sw_intercept_fetch`, `grant_permissions`, the `set_*` emulation and policy tools, `clock`, `seed_random`, `network_emulate`, `cpu_emulate`, `eval_js`, `poll_eval`, `gesture_chain`, the four `canvas_*` tools, `fs_picker_respond`, the `extensions_*` tools that change an extension, and the device emulation tools. Tools that change nothing in the browser are not held: `wait_for`, `unroute`, `ws_unintercept`, `sw_unintercept_fetch`, `stop_har`, `perf_start`, `perf_stop`, `perf_insights`, `coverage_start`, `heap_snapshot`, `heap_retainers`, `artifact_save`, `auth_delete`, `pdf_save`, `flake_check`, `downloads_capture`, `download_get`, `get_video`, `stop_video`, `asset_export`, `dom_export`, `element_export`, `page_archive`, `screenshot_on`, `screenshot_schedule` and `extensions_list`. `execute` asks once, as `execute`. The engine check runs before the prompt, so nobody is asked to approve a call the engine refuses. A fitness test pins the not-held list.
- **A tool's declared capability is checked before its handler runs.** The registration wrapper applies the capability gate for every tool that declares one. The refusal is the same structured one as before. No shipped tool was missing the check.
- **The server warns at start when `BROWX_CONFIRM_REQUIRED` drops a default hook or names a reserved one.** A value replaces the default list, so `BROWX_CONFIRM_REQUIRED=file_download,file_upload` holds nothing: both names are reserved, and `navigate_off_allowlist` and `byob_action` are gone. The server now logs one warning per reserved name and one per default hook left out, naming what is no longer held and the value that keeps it. `browxai doctor` shows the same warnings as `confirm-hooks` rows, which never fail doctor. Which hooks are in force is unchanged.
- **`byob_action` follows the session's mode.** A `persistent` or `incognito` session opened on a server started with `BROWX_ATTACH_CDP` is a browser browxai launched, and its actions no longer wait for a human. The attached sessions on the same server are held as before.
- **Behavior change: `route`, `route_queue` and `sw_intercept_fetch` answer data and static requests only, unless `eval` is enabled.** A canned response now answers a matching request when the browser gives it one of these resource types: `xhr`, `fetch`, `eventsource`, `image`, `media`, `font`, `stylesheet`, `texttrack`, `manifest`. A matching request of any other type, which covers page and iframe documents, scripts and worker scripts, goes to the real network, and in `route_queue` it consumes no queued response. A page runs a document or script it loads, so a canned one is caller-written script in the page, which is what the `eval` capability covers. The rule reads the request's resource type because the response's content type does not settle it: a browser runs a classic script served as `application/json` when the response has no `nosniff` header. With `eval` on, the three tools answer every matching request as before. Two things tell a caller which applies. A `contentType` (or, for `sw_intercept_fetch`, a `content-type` header) naming HTML, XHTML, SVG or a JavaScript type is refused at install with the standard capability refusal (`requiredCapability: "eval"`) and a `reason`. And results gain two fields: `fulfils` (`"data"` or `"all"`) on `route`, `route_queue` and `sw_intercept_fetch`, and `skippedExecutable` on `unroute`, `sw_unintercept_fetch` and an install that replaces an entry, counting the matches left to the network when that count is above zero. Both fields are additive. An app that evaluates a fetched response, or writes one into the DOM as markup, still runs what a canned `fetch` response holds; the threat model lists it. The tool reference, the threat model and the tool descriptions describe the rule. Covered by unit tests and by `test/keystone/route-fulfil.keystone.test.ts` against a real Chromium.
- **`navigate` opens `http:`, `https:`, `about:blank` and `data:` URLs by default, and other schemes need an opt-in.** A `file:` URL needs the `file-io` capability and a path inside `$BROWX_WORKSPACE`, checked like any other file read: links are resolved, and the browser profile directories are excluded. A `javascript:` URL needs `eval`, and a `chrome-extension:` or `moz-extension:` URL needs `extensions`; all three return the standard gate refusal with `requiredCapability`. Any other scheme (`chrome:`, `view-source:`, `devtools:`, `about:` pages other than `about:blank`, `blob:`, `ftp:`) and a URL with no scheme return `{ ok:false, error:"navigation-scheme: …", scheme, hint }`, and nothing loads. The new `BROWX_NAVIGATE_EXTRA_SCHEMES` (e.g. `chrome,view-source`) opens those other schemes. It is read from the server's environment only, so `set_config` and a saved config layer cannot add a scheme, and a `view-source:` URL is also checked on the URL it wraps. The same rules run on the URL the page landed on: a landing `navigate` would have refused returns the refusal and resets the page to `about:blank`. Deep links on the `ios-app` and `android-app` engines are unchanged.
- **`go_back` and `go_forward` apply the origin rules and the scheme rules to the page they land on.** Their descriptions already said the origin rules applied; the tools now run them. With `BROWX_ALLOWED_ORIGINS` or `BROWX_BLOCKED_ORIGINS` set and `navigate_off_allowlist` in `BROWX_CONFIRM_REQUIRED` (the default), a history move onto a held origin asks the human or returns a `policy:` deny, and the page stays there, as a redirect does for `navigate`. Without those lists nothing changes for web pages.
- **`tools/list` from a `browxai serve --socket` daemon now carries each tool's full description and its real input schema.** It carried the first sentence of the description (140 characters at most) and an open schema. A model behind `browxai bridge` needs the same listing the stdio server gives. The capability stays in `_meta` under `browxai/capability`, and `toolList` and `toolProfile` still decide what is listed. A plugin tool is still listed with a fixed line and an open schema. The daemon does not filter arguments by the listed schema: `tools/call` passes them as sent and the tool validates. `browxai tools` prints the same one line per tool as before, cut from the full description. **Upgrade note:** a socket client that read `description` as a one-line summary now gets the whole text, and the listing is larger.
- **Socket clients check the daemon's socket before they connect.** `browxai call`, `browxai tools`, `browxai bridge` and the SDK's socket transport now require a Unix socket path to be a socket and not a symbolic link, owned by the current user, with no access for group or others. That is how `browxai serve --socket` has always created it, so a daemon you started yourself passes. Anything else is refused before any tool argument is sent: the commands exit 3 with the reason and the SDK rejects with it. **Upgrade note:** a client pointed at a symlink to the socket, at another user's daemon, or at a socket whose mode was widened by hand is now refused. Pass the socket's own path, and leave its mode at `0600`. A Windows named pipe is not checked.
- **Behavior change: every transport checks a tool's arguments against its input schema.** An MCP client already had its arguments checked by the MCP SDK before the tool ran. Calls through the in-process SDK, the socket daemon (`browxai serve --socket`, `browxai call`), `batch`, `flake_check` and the `act_and_*` tools reached the tool unchecked. They are now checked the same way: a wrong-typed, missing or out-of-range argument returns `{ok:false, error}` naming the tool and each argument, and the tool does not run. Keys the schema does not name are dropped, as the MCP SDK drops them. A tool whose capability is off still returns its capability refusal whatever the arguments. There is no opt-out: the schema in `docs/tool-reference.md` is the documented shape.
- **`open_session` needs `action` for `storageState` and `hars`.** Both change what the new session's pages see, as `inject_storage_state` and `route` do. On a server whose `BROWX_CAPABILITIES` leaves out `action`, for example a read-only `BROWX_CAPABILITIES=read,navigation,human`, `open_session` with either argument now returns the standard refusal with `requiredCapability: "action"` before anything launches. The default set includes `action`, so default servers are unchanged.
- **`extensions_install` refuses a directory that browxai tools write into.** A path under `.artifacts/`, `.auth-states/`, `.downloads/`, `archives/`, `assets/`, `diagnostics/`, `dom-dumps/`, `elements/`, `har/`, `heap-snapshots/`, `pdfs/`, `perf/`, `perf-traces/`, `replays/`, `screenshots/` or `videos/` in the workspace is refused: those hold page content and files the agent saved. The check resolves links and ignores case where the filesystem does.
- **`get_credential` without `secrets` returns the standard capability refusal.** It returned `{ok:false, provider, error}`. It now returns the gate refusal with `requiredCapability: "secrets"` and the same explanation in `reason`, and it does so before the provider check.
- **`open_session` on the `ios-app` or `android-app` engine without `native-device` returns the standard capability refusal.** It returned `{ok:false, error}` with the explanation in `error`. It now carries `requiredCapability: "native-device"`, with the explanation in `reason`. A tool that creates the default session on those engines returns the same refusal.
- Docs: `set_config` and `reset_config` need no capability, so a restriction saved with `set_config` can be removed by the agent with `reset_config`. Only the server's environment holds a restriction the agent cannot lift. The threat model says so next to the config ceiling table.

### Fixed

- **In an attached session, `navigate` to a URL the scheme rules refuse returns the `navigation-scheme` refusal without asking the human first.** The attached-session hold asked for approval, and an approved call was then refused. `go_back` and `go_forward` check the page they land on after the move, so they still ask first.
- **An attached Chrome on Android is held by `byob_action`.** The hook was switched on by the server's `BROWX_ATTACH_CDP` setting, and an Android attach needs no endpoint, so its actions ran without asking. The hook now reads the session's own mode, and every `mode: "attached"` session is held: desktop Chrome, Chrome on Android and an Electron app.
- **A socket message line between 10 and 32 MiB no longer fails outside the connection's error handling.** The socket transport documents a 32 MiB line limit, and its read buffer had a lower limit of its own at 10 MiB, so a line between the two raised an error inside the socket's data handler. The read buffer's limit now follows the line limit, so a line up to 32 MiB is delivered and a longer one closes that connection with an error that names the limit. Any error while reading closes only the connection it came from. A line that is not a valid message is dropped, and the lines after it in the same chunk are still delivered, where they waited for the next chunk before.

## [0.20.2] - 2026-11-26

**Upgrading from 0.20.1.** Nothing to do. Registered secrets are masked in more places: escaped forms in text, the server log, replay archives and SDK errors.

### Fixed

- **Registered secrets are masked when they appear JSON-escaped or HTML-escaped inside text.** A value of 6 characters or more that holds a quote, backslash, slash, `< > & '` or a non-ASCII character is now also matched as a JSON encoder writes it (`\"`, `\/`, `\uXXXX` in lowercase or uppercase hex) and as an HTML encoder writes it (`&amp; &lt; &gt; &quot;`, four spellings of the apostrophe, and decimal or hex numeric references), so it becomes `<NAME>` inside a string that itself holds JSON or markup, such as a `network_body` response. A value these encoders leave alone gets no extra form, a value under 6 characters is still masked only as typed, and one value has at most 24 forms.
- **The stderr and file log mask registered secrets and redact URL credentials and query values.** Every log entry has the registered values of every open session replaced with `<NAME>` before it is written, when `secrets` is on. The navigate, confirm-hook, bridge-signal and attach-endpoint log lines print a URL without userinfo, with `?…` for a query and `#…` for a fragment, and with identifier-shaped path segments as `:id`, the same way `browxai doctor` prints `BROWX_ATTACH_CDP`.
- **Replay archives mask registered secrets in recorded call arguments.** The `value` of a `register_secret` call is never recorded, and neither are a `cookies_set` value or an inline storage state. `end_recording` masks the whole event log again with the secrets registered by then, so a value registered partway through a recording is masked in the events captured before it.
- **Replay network events keep a fixed list of fields.** `net/request` and `net/response` no longer carry every field of the CDP event: raw header text, `response.requestHeaders` and the initiator stack are left out, URLs are recorded without query string, fragment or userinfo, redirect response headers follow the header rules, and the base64 request body parts are masked and recorded at the `reexecutable` tier only. The archive format version is unchanged; the offline player reads none of the removed fields.
- **The in-process SDK transport masks tool errors.** A tool that throws still rejects the SDK call, now with registered secrets replaced by `<NAME>` in the message, as the stdio server and the socket daemon already did. The rejection is a plain `Error` carrying that message.

## [0.20.1] - 2026-11-24

**Upgrading from 0.20.0.** Nothing to do. One iOS fix, one macOS-only doctor row, and docs and tooling for a signed macOS app that is not part of the npm package.

### Fixed

- **iOS engine: `gesture_pinch` posts to the route WebDriverAgent serves.** The engine posted to `/session/:id/element/:id/pinch`, which a real WebDriverAgent (v16.15.3) answers with "unknown command". It now posts to `/wda/element/:id/pinch` with the same scale and velocity. The first run against a real iPhone found it. The keystone's stand-in server now refuses the old route as a real build does, and a new `gesture_pinch` test records the pinch.

### Added

- **`browxai doctor` has a `macos-app` row on macOS that says where browxai runs from.** Run from npm or a source checkout, it says that permission grants attach to the launching terminal or MCP client. Run from inside the signed Browxai app (the running `node` is under a `.app/Contents/` directory whose bundle id is `com.kalebtec.browxai`), it runs `codesign -dv --verbose=4` and `codesign --verify --strict` on the bundle and shows whether it is signed, its identifier and team id, whether the hardened runtime is on, whether the signature verifies, and whether the login agent is registered when the launcher reports it. The row never fails doctor or changes its exit code. The short output shows it only as a `⚠` when the app is unsigned, the signature does not verify, the signature has no team id or the hardened runtime is off, and `--verbose` always shows it. Linux and Windows get no row and their output is unchanged. No signed app is published yet, so for now every Mac reports the first case.

### Changed

- **The signed macOS app tooling (RFC 0012) is in the repository, and none of it is part of the npm package.** The package ships only `dist` and `THIRD_PARTY_NOTICES.md`, so `macos/`, `scripts/macos/*` and `packaging/homebrew/` are not in the tarball. A signed app is a separate artifact that a maintainer builds, signs, notarizes and uploads by hand on a Mac. `release.yml` does not build it, and this release publishes no app. What is new: the macOS app sources (a Swift launcher in `macos/launcher/`, the Info.plist and login agent plist templates, and a pinned Node version in `macos/node-version.txt`), `scripts/macos/build-app.sh`, which assembles the unsigned `Browxai.app` that `release-app.sh` signs, and a Homebrew cask template (`packaging/homebrew/browxai.rb`) with `scripts/macos/make-cask.sh`, which prints the finished cask for a release zip with its real SHA-256 and needs no network. The helper's signing identifier is now `com.kalebtec.browxai-cloud`. RFC 0012 gains a Build section with the build commands and a "Homebrew" section with the update path, `RELEASING.md` gains a manual "macOS app" section, and the roadmap marks the slices. The tap repository name `kalebteccom/homebrew-tap` is a proposal, and creating it is a manual maintainer step.
- The macOS app was built and notarized once on one Mac (macOS 26.5, arm64, 2026-11-24). The signed app ran `browxai doctor`, a `serve --socket` daemon and a headless Chromium session. The login item, the x86_64 and universal builds, the cloud helper and the cask are not yet run.
- Docs: the first run of `scripts/ios/wda-run.sh probe` against a real WebDriverAgent (v16.15.3 on an iPhone 17e, iOS 27.2, Xcode 26.5, 2026-11-24) is recorded in RFC 0008 section 10.10, in a second `ios-app (real device)` row of the engine evidence table, in the README and in the roadmap. The engine itself has not run against a device yet.
- Docs only: RFC 0008 gains a real-device lane plan (section 10), and RFC 0012 proposes a signed, notarized macOS app that hosts the server. The roadmap marks item 7 as plan written, with the device lane as a manual runbook, and adds item 12. New helper scripts, never run in CI: `scripts/ios/wda-run.sh` (build, run and probe WebDriverAgent) and `scripts/macos/release-app.sh`, `scripts/macos/verify-app.sh` and `scripts/macos/entitlements.plist` (sign, notarize and check the app on a Mac). No behavior change.

## [0.20.0] - 2026-11-23

**Upgrading from 0.19.1.** Browsers browxai launches now try to run with Chromium's OS sandbox on, where they ran without it before. Set `BROWX_CHROMIUM_SANDBOX=off` to restore the old behavior exactly. Root users and containers keep `--no-sandbox` and see one warning per process that says so, and `BROWX_CHROMIUM_SANDBOX=off` silences it. An agent can raise the setting with `set_config`, and cannot lower it below what the server's environment sets. Containers are detected by marker files (`/.dockerenv`, `/run/.containerenv`) and cgroup hints. Where detection misses, the first launch retries once without the sandbox, and later launches of that browser kind in the same process skip it without another failed start.

### Added

- **The replay player's network and console panels filter, show details and seek.** Both panels take a text filter, and the network panel also filters by status (in flight, succeeded, HTTP errors, failed to load) as it stood at the playhead. Selecting a row seeks the replay to that moment and opens a details pane: for a request, the URL, method, status, type, size, timing, headers and bodies, and for a console message, the whole text and a page error's stack. The row the playhead is on is marked and scrolled into view during playback. The pane reads only what the archive carries, so registered secrets stay as their `<NAME>` aliases and dropped headers and bodies stay as `[redacted: reason]`, and below the `reexecutable` tier the response body says it was not captured at this tier. The player is still one HTML file that opens from `file://`. The plugin panel API from RFC 0007 phase 4 is not part of this change.

### Changed

- **Behavior change: browxai now tries to launch Chromium with its OS sandbox on.** Until now browxai never set `chromiumSandbox`, so Playwright added `--no-sandbox` to every Chromium it launched. The new `chromiumSandbox` config key and `BROWX_CHROMIUM_SANDBOX` env var default to `auto`. In `auto`, a browser browxai launches through Playwright (the managed profile, incognito sessions, the headless shell and the installed Chrome a session opens) asks for the sandbox when the process is not root, is not in a container, and the host supports it: macOS, Windows, and Linux. Root and a container skip it for every browser. For the bundled Chromium and the headless shell, a kernel that allows no unprivileged user namespaces, or an AppArmor policy that restricts them, also skips it. An installed Chrome or Edge is tried on those kernel facts, because it can run sandboxed through its own helper and AppArmor profile. Anywhere it skips the sandbox it launches with `--no-sandbox` and logs one warning per process that says why, says which browsers it covers and names `BROWX_CHROMIUM_SANDBOX=on`. If a launch that asked for the sandbox fails with an error that names it, browxai retries once without the sandbox and logs one warning that quotes the error, and later launches of that browser kind in the same process skip the sandbox without another failed start. A failure that was only transient is remembered too, so restart the server or set `BROWX_CHROMIUM_SANDBOX=on` to try the sandbox again. The installed Chrome and the bundled Chromium (with the headless shell) are two kinds, and each gets its own warning. Any other launch error is not retried. On Windows `auto` tries the sandbox and has no launch-time failure signal for a restricted environment (a Server Core container, a service account), so if pages crash there set `BROWX_CHROMIUM_SANDBOX=off`. Windows is not verified. `on` requires the sandbox: a launch that cannot start it fails with an error that names the usual causes (root, a container without user namespaces, an AppArmor policy on unprivileged user namespaces) and what to change. When the `on` came from a saved layer in `config.json`, which beats the environment, the error says to remove it from that layer. Otherwise it names `BROWX_CHROMIUM_SANDBOX=off`. `off` is the old behavior. The setting does not apply to `browxai chrome start` and `chrome login` (they spawn Chrome directly and keep its sandbox), to an attached Chrome, or to Android, Safari, Electron, Firefox and WebKit. The key is a policy key: `set_config` and a saved layer can raise it toward `on` and cannot go below the level the environment sets, so turning the sandbox off needs `BROWX_CHROMIUM_SANDBOX=off` in the server's environment. It is read when a session launches, so a change applies to the next `open_session`. `browxai doctor` has a new `chromium-sandbox` row, and `browxai --help` lists the variable. The README, the threat model, the adopter security page, the containers guide, the tool reference and the configuration guide describe it. The Woodpecker lane runs as root and keeps the old launch. The release workflow's keystone run is non-root on ubuntu-latest, so `auto` tries the sandbox or skips it on the host's AppArmor and user-namespace facts. The new launch behavior is covered by unit tests that replace the host probe and the browser launcher.
- Docs: the tool reference, the roadmap, RFC 0007 and the capabilities-and-safety page describe the player's filters, details pane and playhead marker, and say the plugin panel API (RFC 0007 phase 4) is not built. The README sentence about which browsers skip the sandbox no longer contradicts itself, and the `browxai doctor` `chromium-sandbox` row says a launch of the installed Google Chrome tries the sandbox, where it implied Chrome is installed.

## [0.19.1] - 2026-11-22

**Upgrading from 0.19.0.** Nothing to do. Browser launch behavior is unchanged. One docs correction matters: browsers browxai launches run without Chromium's OS sandbox, and the first entry below says what that means for you.

### Changed

- **The README and threat model now say that browsers browxai launches run without Chromium's OS sandbox.** The browsers browxai launches through Playwright (the managed profile, incognito sessions, the installed Chrome it opens by default and the bundled Chromium fallback) run without Chromium's OS sandbox, which is Playwright's default, because browxai never sets `chromiumSandbox`. Earlier README and threat model text said the sandbox was on. The text is corrected and the launch behavior is unchanged. A Chrome started with `browxai chrome start` or `browxai chrome login`, and a Chrome you attach to, keeps its own sandbox. The containment for a launched browser is the container or VM you run browxai in. The threat model has a new paragraph and a "not defended" row for it, and the containers guide and the adopter security page now say the same.
- **`rrweb` updated from 2.2.0 to 2.2.2.** A patch update of a runtime dependency, plus patch updates of dev dependencies.
- Docs: a new "Run browxai in a container and in CI" guide, and an "Engine evidence" table in the tool reference with one row per engine (what ran, where, on which version, on what date, how to rerun it). Rows older than the latest release are marked stale, and the README's engine statements match the table.

### Added

- **`tool_catalog` takes an optional `capability` argument (core profile only).** Under the `core` profile, a call with no argument still returns every omitted tool, now measured at 35,285 characters (about 8,800 tokens, 185 tools) on 0.19.0, about 76 percent of the core listing. `capability` (one capability name, `none` or `plugin`) returns only that group, with the same reply shape plus a `capability` field and `omitted` counting the group. A value that is not a group answers with an error that lists the valid groups and their tool counts. The argument is one optional string, and it adds about 160 characters to the `tool_catalog` entry in `tools/list`. The core listing measured 46,473 characters (25 tools, about 11,600 tokens) on 0.19.0, 22.7 percent of the default `enabled` listing, and RFC 0010 and the roadmap now carry the measured numbers.

## [0.19.0] - 2026-11-22

**Upgrading from 0.18.0.** Two things to know. Playwright moved from 1.64.1 to 1.65.1, so if you use the Chromium fallback you already downloaded, run `npx playwright-core@1.65.1 install chromium` once (machines that use Google Chrome need nothing). And `tools/list` from a `browxai serve --socket` daemon now carries a real one-line description for each tool and the tool's capability in `_meta`, where it carried a placeholder description before. A client that read the old placeholder text should read the new text.

### Added

- **A shell route: `browxai tools` and `browxai call`.** An agent with a shell tool and no MCP client can run one tool per command against a daemon started with `browxai serve --socket PATH`. `browxai call TOOL '{"ref":"e7"}'` runs the tool and prints one JSON document on standard output: `isError`, `data` (the parsed result) or `text`, `images` (type and byte length, never pixels) and `truncated`. The exit code tells a shell what happened: 0 ok, 1 the tool failed or `data.ok` is false, 2 usage, 3 the daemon could not be reached, 4 refused by a capability gate. `browxai tools` prints one line per tool (name, capability, description), and `browxai tools NAME` prints a tool's full description and input schema. Arguments come inline, from standard input with `-`, or from `--args-file`, so a secret never has to be on the command line, and `register_secret` refuses inline arguments. The socket path comes from `--socket` or `BROWX_SOCKET`, with no default and no search. The session id comes from `--session` or `BROWX_SESSION`. `--max-chars` caps the printed result (default 40,000 characters, 0 for no cap), `--timeout MS` sets how long a call waits for the daemon (default 120,000, exit 3 when it does not answer), and `--out FILE` writes the first image of a successful result to a file, owner-only, without overwriting unless `--force` is given (`--force` unlinks the old entry first, so a symlink is replaced and never followed). The commands are clients of the daemon: they add no capability and no listener, every call goes through the daemon's own handler, and a gated tool refuses the same way it does over MCP. They keep no state, so sessions and refs live in the daemon. See RFC 0011, the tool reference and the "Drive browxai from a shell" guide, and the `driving-browxai` skill has a section for agents with shell access.
- **The `serve --socket` daemon lists real descriptions and capabilities.** Its `tools/list` entries carried a placeholder description (`browxai/<name>`). They now carry the first sentence of the tool's own description, and the tool's capability in `_meta` under `browxai/capability` (`none` for a tool that declares none, `plugin` for a plugin tool). The listing still follows `toolList` and `toolProfile`, and the input schema stays open.

### Changed

- **Playwright updated to 1.65.1.** The browser to download for a Chromium fallback is the 1.65.1 build (the getting-started page names the new version). The reference `deploy/Dockerfile` base image moves to `playwright:v1.65.1-noble` to match. Upgrading: a Playwright update changes the browser build, so if you already downloaded the 1.64 browser, run `npx playwright-core@1.65.1 install chromium` after upgrading. Machines that use Google Chrome need nothing.

- **The docs cover the shell route and Playwright 1.65.1.** A new "Drive browxai from a shell" guide, a tool reference section for `browxai tools` and `browxai call`, a section in the `driving-browxai` skill for agents with shell access, a README bullet, the roadmap, and RFC 0011 (accepted, built). Every `playwright-core` pin in the README, the getting-started and troubleshooting pages, the remotxai integration page and the harness adapter READMEs reads 1.65.1.

### Fixed

- **`browxai call` and `browxai tools` exit 1 when the result cannot be written.** A write to standard output that failed for any reason except a closed pipe (a full disk, an I/O error) was ignored and the command exited 0. It now prints a line on standard error and exits 1. A reader that closes the pipe early, as `| head -c1` does, still ends quietly with the code the command computed. `--args-file` is read through one open file descriptor and a path that is a FIFO or a directory is refused at once, and `--out` refuses a path whose parent is a file before the tool runs.
- **The `serve --socket` daemon treats `constructor`, `valueOf` and the other names every object has as unknown tools.** A call by one of those names looked up a function on the handler map's prototype and tried to run it. It now answers `unknown tool` like any other missing name.
- **Tool errors raised on the `serve --socket` daemon now have registered secrets masked, the same as over stdio.** A tool handler that threw reached a socket client as an error whose message skipped the secret mask the stdio server applies. The daemon now serves the same masked handlers as stdio, and a thrown error comes back as a masked error result.

## [0.18.0] - 2026-11-22

**Upgrading from 0.17.3.** Two behavior changes. `tools/list` now shows only the tools the server can run, so a tool whose capability is off is no longer listed. Nothing becomes callable or uncallable. To get the old listing back, set `BROWX_TOOL_LIST=all` or `toolList: all`. And every SDK call resolves to the tool's own result instead of `{ content, data }`. There is no option to get the old shape back, so a script that reads a tool result drops one `.data`:

```ts
res.data.data.title; // 0.17.3
res.data.title; // 0.18.0
```

### Added

- **A `core` tool profile for a much smaller `tools/list`.** The new `toolProfile` config key (and `BROWX_TOOL_PROFILE`) takes `full`, the default, or `core`. With `core`, `tools/list` reports 24 tools for the observe, locate, act and verify loop (`navigate`, `go_back`, `snapshot`, `find`, `text_search`, `inspect`, `extract`, `screenshot`, `console_read`, `network_read`, `click`, `fill`, `fill_form`, `select`, `hover`, `press`, `scroll`, `wait_for`, `verify_text`, `verify_visible`, `verify_count`, `close_session`, `list_sessions`, `batch`), every plugin tool, and a new `tool_catalog` tool. `tool_catalog` takes no arguments, belongs to no capability, and returns the tools the listing leaves out, grouped by capability, with a one-line summary each and how to reach them. It exists only under `core`. The profile changes the listing only: a tool it leaves out still answers a call by name through the same capability gate, with the same refusal and hint, and no capability changes. It composes with `toolList`: the capability filter runs first, then the profile. `set_config` can change it, `get_config` reports the live value with a `toolProfilePendingRestart` flag, `browxai doctor` has a `tool-profile` row, and an unknown value stops the server at start. See RFC 0010 and the tool reference.

### Changed

- **Behavior change: `tools/list` shows only the tools the server can run by default.** The `toolList` config key (and `BROWX_TOOL_LIST`) now defaults to `enabled`. It defaulted to `all` since 0.17.0, where `enabled` was opt-in. A tool whose capability is off, such as `eval_js`, `network_body` or `upload_file` with the default capabilities, is left out of the listing. Calling it by name still returns the same refusal and hint, so no tool becomes callable or uncallable and no capability changes. With the default capabilities the listing goes from 209 tools and 270,977 characters to 163 tools and 204,761 characters, about 24 percent smaller, or about 16,500 fewer tokens as an estimate (characters divided by 4). A client that pinned the name of a tool that is now unlisted will not see it until its capability is granted. To get the old behavior, set `BROWX_TOOL_LIST=all` or `toolList: all` (with `set_config`, then a restart). `get_config` reports `enabled` when nothing is set, `browxai doctor` shows `enabled (default)` on its `tool-list` row, and `browxai --help` names the new default. Upgrading: if a client relies on seeing every tool, set `all`; otherwise nothing to do. See the tool reference and the troubleshooting page.

- **Behavior change: every SDK call resolves to the tool's own result.** The typed methods, `callTool` and `client.plugins.<namespace>.<tool>` returned `{ content, data }`, where `data` was the parsed tool result. For `extract` that put the title at `result.data.data.title`. They now return the parsed tool result itself, so a script reads `result.data.title`. There is no option to get the old shape back.

  ```ts
  // Before (0.17)
  const res = await browxai.extract({ schema });
  console.log(res.data.data.title); // res is { content, data }, data is the tool result

  // After (0.18)
  const res = await browxai.extract({ schema });
  console.log(res.data.title); // res is the tool result
  ```

  One rule for every method. A result that is one text item resolves to that text parsed as JSON when it is an object or an array, and to the text string when it is not JSON (a text that parses to a bare number, boolean or `null` stays a string). `snapshot` is a string. `console_read` is an array, which `data` never held before. A result with an image or several content items keeps `{ content, data? }`, with the raw MCP `content` array: an inline `screenshot` (and `screenshot_marks`, `screenshot_region`) comes back this way, and `screenshot` with `path` set returns its JSON. Errors are unchanged. The SDK throws for a gated tool, an unknown tool and a closed client, and a tool failure on the server is still returned as its message (a string) or as `{ ok: false, ... }`. `callTool<T>(name, args)` takes the expected result type as `T`, and the typed `*Result` aliases (`ExtractResult`, `FindResult`, `ActionResult`, and the rest) are now the tool's result type itself. The plugin schemas (`@browxai/plugin-*/schema`) type their tools the same way.

  **Upgrade.** Drop one `.data` where you read a tool result: `result.data.data.title` becomes `result.data.title`, and `res.data.ok` becomes `res.ok`. Replace `res.content[0].text` with `res` (a string for `snapshot`, an object for the JSON tools). Keep reading `content` only for an inline screenshot.

- **The docs match the code for the new default, the profile and the SDK return shape.** The tool reference has a new "SDK return values" section and the configuration page, the capabilities page and the troubleshooting page describe `toolList` as `enabled` by default and name `toolProfile`. The README SDK example, the recipes page, the plugin authoring guide and the plugin `schema.d.ts` files read the tool result in its new place. The roadmap marks the default flip, the core profile and the SDK change.

## [0.17.3] - 2026-11-22

**Upgrading from 0.17.2.** `browxai help chrome` now prints the `chrome` usage, where it printed the top-level help. Error, refusal and hint text changed wording in this release, so match on error codes, `failure.source` and exit codes, which are unchanged.

### Fixed

- **`browxai chrome start --help` prints the `chrome` usage.** `--help` and `-h` after a subcommand exited 0 and ran nothing, but printed the text of `browxai --help` for every subcommand. Each of `chrome` (and `chrome start`, `login`, `stop`, `status`), `doctor`, `init` and `serve` now prints its own usage to stdout, `browxai plugin --help` prints the plugin help, and `browxai help chrome` is the same as `browxai chrome --help`. `browxai --help` is unchanged apart from one line. A wrong argument still prints usage to stderr and exits 2.

### Changed

- **The anti-wedge timeout, the wedged-session hint and the failure hints are short and plain.** The timeout error is four sentences where it was a paragraph with capitals and em dashes: retry once, discard the session with `close_session` then `open_session` if it keeps timing out, and raise `timeoutMs` only for one slow call. The `failure.hint` texts and the internal-check (invariant) error lost an internal rule number and the capitals. They still start with `anti-wedge timeout` and `invariant violated`, and `failure.source` is unchanged.
- **One phrase for an engine that cannot run a tool.** The refusal for a missing engine capability reads `tool "x" is not supported on the "e" engine: it has no "<capability>" sub-interface`, matching the other engine refusals. It said `cannot run on` before. The Electron `navigate` refusal is about half as long.
- **Several refusals say what to do next and drop paths and raw JSON.** `profile_snapshot` and `auth_load` name the profile or the tool to call and no longer print a path on disk. `extensions_trigger` lists the Chrome ids as plain text. The `get_config` restart notes, the `cookies_set`, `idb_put` and `artifact_*` errors, the `fs_picker_respond` and `*Policy` mode errors and the attached-session warnings use plain words, with no em dashes, capitals or the term "not-owned".
- **The attach banners on stderr for an external Chrome, Chrome on Android and an Electron app are plain sentences.** They keep the same warnings about the real profile, the unauthenticated debugging port and the refused `navigate` on Electron.

## [0.17.2] - 2026-11-16

### Fixed

- **The SDK example in the README, which ships in the npm package, read the title from the wrong place.** `extract()` returns `{ content, data }`, and `data` is the tool's own result, so the extracted title is at `result.data.title`. The example read `data.title`, which is `undefined`. It now reads `result.data.title`, and the comment names `result.warnings` and the `{ ok: false, failure }` shape. The SDK itself is unchanged.
- **A headed launch on a machine with no display now names `BROWX_HEADLESS=1`.** The Playwright text said to set `headless: true` or run `xvfb-run`, neither of which a browxai user can do. The text is kept and a line is added: "a headed browser needs a display, so set BROWX_HEADLESS=1 to launch headless." It applies to `open_session` and to the first call that opens a session on its own, on the Chromium, Firefox and WebKit engines. Nothing is added when the launch is already headless.

### Changed

- **The docs match the code on confirm hooks, `tools/list` and the capability lists.** `BROWX_CONFIRM_REQUIRED` accepts four names, and only `navigate_off_allowlist` and `byob_action` fire: `file_download` and `file_upload` are accepted but reserved, because no tool consults them yet. The threat model, the agent guidance page and the adopter checklist (which now says to set `BROWX_HEADLESS=1` in a container) are corrected against the source. The roadmap gains measured first-run figures.

## [0.17.1] - 2026-11-16

**Upgrading from 0.17.0.** A fresh install of 0.17.0 resolves `playwright-core` to the newest 1.x (1.65.1), while the getting-started page names the 1.64.1 browser build. On a machine without Google Chrome, `npx playwright-core@1.64.1 install chromium` then downloads a build the installed package cannot launch (`Executable doesn't exist at .../chromium_headless_shell-1255/...`). 0.17.1 pins the exact version the docs name. If you are on 0.17.0, run `npx playwright-core@1.65.1 install chromium` or upgrade to 0.17.1.

### Fixed

- **`playwright-core` is pinned to the exact version the docs name, 1.64.1.** The range `^1.64.1` let a fresh install pick 1.65.1, so the browser a newcomer downloads from the getting-started page was not the one the installed browxai launches. A new check, `pnpm check:playwright-pin`, fails when an `npx playwright-core@X.Y.Z` pin in the README, the docs or the harness differs from the version the lockfile resolves, so a dependency bump stays red until the pins match.

### Changed

- **The 17 capability startup warnings are one or two short sentences.** Each says what the capability lets an agent do and to remove it from `BROWX_CAPABILITIES` to turn it off. Em dashes and internal references are removed. The same 17 capabilities warn, once at start and in the same order. The `live-view` text still says secret masking does not cover pixels, and `secrets` still says screenshots are not masked.
- **The warning on the first `register_secret` call is two short sentences.** It now reads `a secret was registered: its value is now masked in tool output, but screenshots are not masked (see <docs link>). Remove secrets from BROWX_CAPABILITIES to turn it off.` in place of a paragraph with an em dash and capitals. It still prints once per session registry.
- **The `act_and_sample` description names the real return shape.** It said `{ action, ...sampleResult }`, and the tool returns `{ action, sample }`, so it now says that. The returned value is unchanged. The `tools/list` text for that tool is a few characters shorter.
- **The README install steps match what a first run needs.** The browser download comes before `browxai init`, and its size reads about 300 MB to download and 700 MB on disk, where it said about 150 MB. The `init` paragraph says it creates `.browxai/` and that the `browxai` and `browxai-attached` entries set `BROWX_WORKSPACE` to that folder.
- **The docs match the code in the places a first run touches.** The tool reference and the site now say that enabling a capability still takes `BROWX_CAPABILITIES` in the server's environment, that notifications default to `allow` while dialogs, permissions and pickers default to `raise`, that a tool stays in `tools/list` unless `toolList` is `enabled`, and that the iOS engine has only run against a stand-in WebDriverAgent server. The sample `snapshot()` output no longer shows an `actionable` column, which snapshot rows do not have.

## [0.17.0] - 2026-11-16

**Upgrading from 0.16.** A script that passed a misspelled or extra argument to `browxai serve`, or ran `browxai init --test-attrs` with no value, now fails with exit 2 and usage. `toolList` stays `all` by default, so `tools/list` is unchanged.

### Added

- **`toolList` config key (`BROWX_TOOL_LIST`) to list only the tools the server can run.** `tools/list` still returns every tool by default (`all`), including the ones whose capability is off. Set `toolList` to `enabled` and the listing leaves out each tool whose capability is not in the server's active set, using the same capability the call-time gate reads, plugin tools included. A tool that is left out still returns the same refusal with its hint when called by name. Capabilities are read once at start, so the listing does not change while the server runs and no `tools/list_changed` notification is sent. `toolList` is not a policy key, so `set_config` can change it in either direction and a saved value overrides the env. `get_config` reports the live value and flags a saved one that differs until a restart. An unknown value stops the server at start, and `browxai doctor` shows the setting as the server resolves it, saved config included.

### Changed

- **`browxai --help` fits 80 columns and lists every flag.** It now shows `doctor --verbose`, each `init` flag and `serve --engine`, spells out MCP and BYOB where they first appear, and says "animation frames" in place of rAF. The `chrome`, `init` and `serve` usage lines are wrapped the same way. `browxai plugin help` lost its em dash and its long line.
- **`browxai init` marks the snapshot check with a tick and a cross.** `✓ first snapshot in N ms` replaces `ok: first snapshot in N ms`, and a failure starts with `✗` in place of `error:`. The exit codes are unchanged. The existing-`.mcp.json` line now says the file was left alone and to merge the snippet by hand.
- **The refusal for a disabled tool names the capability to add.** The hint reads `BROWX_CAPABILITIES=read,navigation,action,human,eval` for `eval_js`, where it used to print a `<capability>` placeholder. The `shortcut` clipboard note and the refusal for an app tool on a non-native session also give the exact `BROWX_CAPABILITIES=` line and say to restart the server.
- **The `--insecure` and `disableWebSecurity` warnings spell out the same-origin policy.** They no longer use the bare acronym or the warning sign, and the server warning says to unset `BROWX_DISABLE_WEB_SECURITY` to turn it off.
- **Doctor rows and the fatal start line read as sentences.** The unset `BROWX_ATTACH_CDP` row no longer mentions a `--cdp` flag that does not exist, the empty-allowlist hint says what it means, and the engine rows lost their em dashes. A start that fails prints the reason in the message: `browxai could not start: <reason>. Run \`browxai doctor\` ...`.
- **One description of browxai everywhere.** The README, the `package.json` description, browxai.com and its social card now say the same sentence: browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools. The landing page lost its kicker, second button, install note and loop diagram, and the "Token-efficient" claim became "Compact snapshots".
- **`browxai serve` exits 2 with usage on an argument it does not take.** Behavior change: `--sockt`, `--socket=PATH` and stray words were ignored before and now stop the command. The Windows pipe example in its usage also printed doubled backslashes.
- **`browxai init --test-attrs` with no value exits 2 with usage.** Behavior change: it used to carry on and sniff the attributes.

### Fixed

- **`browxai doctor` prints the electron endpoint without userinfo, query or fragment.** The `electron` row printed `BROWX_ATTACH_CDP` as written, so a token in the URL reached the terminal. The `cdp-attach` row already stripped it.
- **`browxai chrome start` sends the "already running" refusal to stderr.** It no longer names the requested port as if it were the running one.

## [0.16.0] - 2026-10-29

### Changed

- **The tool reference on browxai.com is split into nine section pages.** `/reference/tool-reference/` is now an index with the intro, a list of the sections and the stability policy. Each section has its own page under it (for example `/reference/tool-reference/sessions/`), so no page should pass about 135 KB of HTML (estimated) where the single page was 951 KB. A link to an old `#fragment` on the index no longer lands on its heading, except `#stability-and-semver`; the page list on the index says where each tool went. `docs/tool-reference.md` is unchanged and stays the one source, and `/reference/tool-reference.md` still serves the whole file as plain text.
- **`browxai init` writes the user-level client config by default.** It used to write only the project `.mcp.json` unless you passed `--write-user-config <client>`. Now it adds browxai to the user-level config of each of Cursor, Codex and Claude Desktop it finds (for example `~/.cursor/mcp.json`), after printing the change. A config that exists is merged and the old copy kept as `<config>.browxai-bak`. A missing one is created. One that already has a `browxai` entry, or that browxai cannot edit safely, is left untouched and does not fail the run. A read or write error on a config exits 1 after the other clients were tried. Pass `--no-write-user-config` to get the old behaviour, or `--no-write` to write nothing. `--write-user-config` is still accepted and does nothing extra, and with a client it limits the write to that client as before.

### Fixed

- **`snapshot` says why it has no accessibility tier.** When the CDP accessibility call failed, the error was dropped and the snapshot reported `a11yInteractive: 0` with a warning that blamed the page's markup. It now adds `accessibility tree extraction failed (<error>)`, or `Accessibility.getFullAXTree returned no nodes` when the call succeeded with an empty answer. The low-content warning also gives the node count of the tree it read, so a bare root and a page with many nodes and no controls read differently.

## [0.15.0] - 2026-10-28

### Added

- **`browxai init` is the one-command start.** It finds Claude Code, Cursor, Codex and Claude Desktop on the machine and prints the exact command or snippet for each. It still writes only the project `.mcp.json`. `--write-user-config <client>` (`cursor`, `codex` or `claude-desktop`) adds browxai to that client's user-level config. It prints the diff, then writes it without asking, keeps the file mode and leaves the old file as `<config>.browxai-bak`. `--no-write` only prints it. It ends with a smoke test: a headless private session on `about:blank`, one snapshot, then `ok: first snapshot in N ms` or a plain error with the next step (exit 1). `--no-smoke` skips it, and `--no-write` skips it too.

### Changed

- Links in refusals, `browxai doctor` rows and startup warnings now open the section that has the fix: "Configuring" for a disabled tool or a missing capability, "The capability set" for what a capability grants, and the origin and credentials sections. The doctor success line opens the MCP wiring step, and `profile-in-use` and `origin-blocked` link a new troubleshooting page.
- **`browxai doctor` prints a short summary.** One line per area with a tick or a cross, failures first with the next step, and the `claude mcp add browxai -- npx -y browxai` line at the end. `browxai doctor --verbose` prints every row as before. Exit codes are unchanged, and an unknown flag exits 2.
- **`tools/list` is about 18 percent smaller.** It dropped from 328,777 to 269,340 characters
  (about 82,000 to 67,000 tokens) for the same 209 tools. The shared `session`, `timeoutMs`,
  `mode`, `contextRef`, `ref` and `coords` descriptions are shorter, and the stdio listing no
  longer carries `execution.taskSupport: "forbidden"` or the draft-07 `$schema` marker on every
  tool, which clients already treat as the defaults. Tool names, enums, defaults, limits and
  required fields are unchanged, and `open_session` still holds the session id rules.
- **`snapshot` shows container text.** A paragraph, list item, blockquote or unnamed container carries its own words on its row, up to 120 characters a row and 4000 a snapshot. Past the budget rows come bare and a closing line says how many. Text under a button, link, heading or form field is not repeated, so a password field's value stays off container rows.
- **`extract` warns on a selector that matches nothing.** The result gains `warnings`, one line per selector with no match, so an empty `data` with `ok:true` says which selector to fix.

### Fixed

- **`--help` and `-h` print usage on every subcommand.** `browxai chrome start --help` used to launch Chrome and `browxai doctor --help` ran the check. Both now print usage and exit 0 without running anything. `browxai help` works too.
- **`browxai chrome` rejects an argument it does not know.** `browxai chrome start --hlep` used to launch Chrome. Any unknown flag or extra word now prints usage and exits 2.
- **`browxai doctor` prints `BROWX_ATTACH_CDP` without credentials.** A `user:password@` part, a query string and a fragment are dropped from the URL before it is shown.
- **A mistyped capability name no longer prints a stack trace.** `browxai doctor` (and every other subcommand) used to crash on a name such as `evall` in `BROWX_CAPABILITIES`. `doctor` now shows a failing `capabilities` row that names the bad value and lists the valid names, and exits 1.
- **`doctor` warns when `BROWX_CAPABILITIES` drops the defaults.** A list such as `eval` replaces `read,navigation,action,human`. The `capabilities` row shows a warning, not a green tick, and prints the list with the defaults added back.
- **`browxai init` next steps keep the workspace on `chrome login` and `chrome start`.** The generated `.mcp.json` sets `BROWX_WORKSPACE` to `<dir>/.browxai`, so a login made in a shell without it went to `~/.browxai/profile` and the `browxai` entry never saw it. The next steps now print both commands with `BROWX_WORKSPACE` set, and say why.
- **A missing Firefox or WebKit download now says which command to run.** Playwright's own message tells you to run `npx playwright install`, which can fetch a different build from the one browxai uses. The error now ends with the matching `npx playwright-core@<version> install firefox` or `... webkit` line, as the Chromium error already did.
- **`BYOB` is spelled out where you first meet it.** `browxai --help` and `browxai init` now say it means bring your own browser, a Chrome you start yourself and browxai attaches to. `chrome start` now ends with what to do with its `attach` and `caps` lines, and `doctor` says the `browxai-attached` entry is the one `browxai init` writes.

## [0.14.0] - 2026-10-24

This release tightens how browxai handles secrets, plugins, workspace paths and
origin rules, makes profile and session names plain names, and rewrites error
messages to say what to do next. Attaching to an existing Chrome needs the
`byob-attach` capability, `get_credential` needs the account listed in
`BROWX_CREDENTIAL_ORIGINS`, secret scopes and origin entries match exact
origins, file reads and writes follow symlinks before the workspace check, HAR
recordings leave out bodies and credential headers by default, and page-sized
data has limits. The four first-party plugins move to 0.1.2, and zod moves to
4.x.

**Upgrade notes.** Each item below can need a change on your side.

- **Attaching needs `byob-attach`.** Set `BROWX_CAPABILITIES=read,navigation,action,human,byob-attach` in your `browxai-attached` client entry and restart the server, because `BROWX_ATTACH_CDP`, `open_session` with mode `attached` and the `android` and `electron` engines are refused without `byob-attach` and the variable replaces the default set.
- **Profile names and session ids are plain names.** Rename any profile or session id that has a character other than a letter, digit, `.`, `_` or `-`, does not start with a letter or digit, or is over 128 characters (such as `user@x` or `../x`), because it is refused with `invalid-name`.
- **Origin entries without a port match only the default port.** List every port you use in `BROWX_ALLOWED_ORIGINS` and `BROWX_BLOCKED_ORIGINS` (for example `http://localhost:3000`), because `https://app.example.com` no longer matches `https://app.example.com:8443` and an entry with a port matches that port only.
- **`navigate` applies the origin rules to the page it lands on.** List the origins your pages redirect to in `BROWX_ALLOWED_ORIGINS`, because a redirect to a blocked or unlisted origin now asks for confirmation, or returns a deny with the page left on the landed URL.
- **Secret scopes are exact origins.** Write each `register_secret` scope as a full origin such as `http://localhost:3000` (`app.example.com` means `https://app.example.com` only), because a scope with a path, query or `*` is refused and a value typed into an iframe is checked against the iframe's origin.
- **`get_credential` needs the account in `BROWX_CREDENTIAL_ORIGINS`.** Add an entry such as `BROWX_CREDENTIAL_ORIGINS=acme=https://app.acme.com|https://sso.acme.com` for each account you fetch and restart the server, because an account with no entry is refused before the vault is asked and the password is typed only into a frame on a listed origin.
- **`get_credential` and `get_totp` refuse some account names.** Pass the item id for an account name with a character such as `'`, `(`, `&`, `,` or `#`, because a name must start with a letter or digit and use only letters, digits, space and `. _ @ + : / -`.
- **Tool results are masked when `secrets` is on.** With `secrets` in `BROWX_CAPABILITIES`, a JSON result that held a registered value is written out again and a number that contained one becomes a string.
- **Response bodies need `network-body`.** Add `network-body` to `BROWX_CAPABILITIES` if you need bodies, because `caches_get` returns headers and metadata only without it, `start_har` and `open_session({har})` now record no bodies by default, `embed` and `attach` need it, and a replay from a body-less HAR serves empty bodies.
- **Saved `.har` files have empty cookie and authorization values.** A replay that relied on the `Cookie`, `Set-Cookie` or `Authorization` values behaves differently.
- **HAR request bodies are emptied without `network-body`.** Add `network-body` to `BROWX_CAPABILITIES` if you need request bodies and form parameters in saved HARs, because the file is rewritten on close without them otherwise.
- **`.zip` HAR paths are refused.** Pass a `.har` path to `start_har` and `open_session({har})`, because a `.zip` archive cannot be rewritten on close.
- **Reads through a symlink that leads out of the workspace are refused.** Copy the files that `upload_file`, `drop_files`, storage-state files, HAR replay and `extensions_install` read into `$BROWX_WORKSPACE`.
- **Writes through a symlink that leads out of the workspace are refused.** Point `pdf_save`, `screenshot({path})`, `asset_export`, `dump_storage_state`, HAR and video paths and similar tools at a real directory inside `$BROWX_WORKSPACE`, or remove the link.
- **`app_install` takes a path inside the workspace.** Copy the `.apk` or `.app` into `$BROWX_WORKSPACE` and pass its relative path as `apkPath`.
- **First-party plugins 0.1.2 need browxai 0.14.0 or later.** Upgrade browxai to 0.14.0 before you upgrade the first-party plugins, because their tool parameter declarations do not load on an older host.
- **Existing plugin installs show as `community` until re-pinned.** Run `browxai plugin sync` (or `browxai plugin upgrade`) once after upgrading, because until then the first-party plugins log the non-first-party warning at start.
- **Plugin installs run no lifecycle scripts.** Build a `file:` plugin before you install it, because installs run with `--ignore-scripts`, a `browxai.register` path outside the package stops the plugin loading, and a spec starting with `-` exits 2.
- **zod 4 for plugin authors.** Upgrade `zod` to 4 in any plugin that imports it, because a plugin's `inputSchema` values are zod 4 schemas.
- **`browxai chrome stop` stops only the Chrome started for this workspace.** When it exits 1 and sends no signal because the PID in `chrome.pid` is not a Chrome with the profile directory recorded in `chrome.profile` (or the default profile for a `chrome.pid` from an older release), or its command line cannot be read (a container without `ps`), quit that Chrome by hand and delete `chrome.pid`.
- **`asset_export` keeps existing files.** A name already on disk gets the next `-N` suffix, so a re-run writes `logo-1.png` next to `logo.png`.
- **Size limits.** Console messages are cut at 8,192 characters, `download_get` refuses files over 16 MiB inline (pass `pathOnly: true`), `network_body` on Firefox and WebKit returns `ok: false` for a body over 256 KB where it used to return the first 256 KB, and the socket transport closes a connection whose message line passes 32 MiB.
- **`browxai serve` keeps a non-socket file at the socket path.** When `browxai serve` stops with exit code 2 and names that path, remove the file yourself.
- **`solve_captcha` needs an https provider base and no redirects.** Set `BROWX_CAPTCHA_API_BASE` to an `https` URL (plain `http` works only for `127.0.0.1`, `::1` and `localhost`) and use a provider that does not answer with a redirect, because a redirect now fails the solve.
- **`export_session_report` redacts `url`.** The `url` field now drops the query string, fragment and userinfo, the same way `network_read` shows URLs.
- **Service-worker tools follow the origin rules.** List a service worker's origin in `BROWX_ALLOWED_ORIGINS`, and leave it out of `BROWX_BLOCKED_ORIGINS`, if you need it, because `workers_list` leaves out a worker on a blocked or unlisted origin and `worker_message_send` refuses it.
- **Error messages are reworded.** Match errors on their codes and `requiredCapability`, which are unchanged, because the message text changed.
- **`BROWX_HEADLESS=true` now runs headless.** Unset `BROWX_HEADLESS` if you set it to `true` from `browxai` or `browxai serve` and expected a visible window, and pass a port from 1 to 65535 to `browxai chrome start --port`, which exits 2 for any other value.

### Plugin packages

- **`@browxai/plugin-{example,figma,tldraw,excalidraw}` 0.1.1 to 0.1.2.** They
  declare their tool parameters, carry an `exports` map so `./schema` resolves
  under NodeNext, and set `browxaiVersion` to `>=0.14.0`.

### Changed

- **Secret scopes match the page origin exactly.** A `register_secret` scope is
  now an origin (`https://app.example.com`, `http://localhost:3000`) or a bare
  host meaning https, and may be a list. `fill`, `press` and `fill_form`
  materialise a scoped value only when the origin of the frame that receives it
  (the target's frame, or the focused frame for a targetless `press`) has the
  same scheme, host and port. A scope with a path, query or `*` is refused at
  registration. The result carries the normalised `origins`. A `blob:` or
  `filesystem:` frame URL counts as the origin it wraps, the same rule
  `BROWX_ALLOWED_ORIGINS` uses.
- **Scoped secrets fill through the checked element.** `fill`, `fill_form` and
  `press` type a scoped value into the same element whose frame passed the
  scope check, and read that frame's URL again right before typing. If the
  frame moved to another origin in between, the action returns `ok:false` and
  nothing is typed. A targetless `press` re-checks the focused frame the same
  way. Unscoped values are unchanged.
- **`get_credential` now requires the account to be listed in
  `BROWX_CREDENTIAL_ORIGINS`.** The new setting binds credentials to configured
  origins: `acme=https://app.acme.com|https://sso.acme.com`. The registered
  password is scoped to that list and typed only into a frame on one of those
  origins. An account with no entry is refused before the vault is asked, with
  a message naming the setting. The setting is read at start, so restart after
  changing it. The result carries `origins`. An account named like an object
  member (`constructor`, `toString`) counts as not listed.
- **`get_totp` and `get_credential` check the account name.** It must start
  with a letter or digit and use only letters, digits, space and
  `. _ @ + : / -`, at most 128 characters. The `op`, `bw` and `lpass` calls pass
  the account after `--`.
- **Tool output masks registered secrets.** With `secrets` on, every tool
  result's text is masked for registered values on the way out, including
  `extract`, `shadow_trees`, `cookies_get`, `idb_get` and `caches_get`. JSON
  results keep their layout and stay valid. The error text of a tool that
  fails is masked the same way, and so are plugin tool results and errors.
  A value of 6 characters or more is also masked percent-encoded (in a URL
  query or form body) and as its own base64 or base64url encoding. A JSON
  number whose digits contain a value is replaced as a whole by the string
  `"<NAME>"`.
- **`caches_get` returns the body only with `network-body`.** Without it the
  result carries the headers and metadata, `byteLength`, `bodyOmitted: true`
  and `requiredCapability: "network-body"`.
- **`start_har` defaults to no bodies; `embed` needs `network-body`.** The
  default `content` for `start_har` and `open_session({har})` is now `omit`.
  Replaying a HAR recorded with `omit` serves empty bodies; record with `embed`
  (needs `network-body`) when the replay needs them.
  `embed` and `attach` are refused without `network-body`. `omit` now really
  omits bodies; it used to fall through to Playwright's `attach` default.
- **HAR files drop credential headers on close.** When a recording session
  closes, the HAR is rewritten with `Cookie`, `Set-Cookie` and `Authorization`
  values emptied (names kept) and registered secrets masked in headers, URLs and
  text bodies. Without `network-body`, request bodies are emptied too, including
  form parameters. A second `start_har` in one session adds a path, and every
  file the session recorded to is rewritten on close.
- **`start_har` and `open_session({har})` refuse a `.zip` path.** The archive
  cannot be rewritten on close, so the call returns an error asking for a `.har`
  path. `content: "attach"` writes sidecar files next to the `.har`.
- **`browxai plugin` passes the spec to the package manager as a spec.** The
  spec follows `--`, a spec or name that starts with `-` exits 2 before the
  package manager runs, and `install`, `upgrade` and `sync` run with lifecycle
  scripts off (`--ignore-scripts`). Build a `file:` plugin before installing it.
- **The plugin entry resolves inside the package.** `browxai.register` must name
  a file inside the package directory, checked on the real path. An absolute
  path, a `../` path or a symlink out of the package marks the plugin
  `load-error` with the reason. `plugins-lock.json` hashes only files inside the
  package.
- **The `kalebtec` trust tier follows the recorded install.** A plugin is
  `kalebtec` only when `plugins-lock.json` records a plain registry spec of its
  exact `@browxai/*` name and the registry integrity hash, and the installed
  package.json carries that name. An `npm:` alias, a git or tarball install, or
  a lock entry without the hash is `community`, and a `kalebtec` claim in the
  manifest or `plugins.json` is dropped with a warning. The lock now stores
  `integrity`. Existing installs read as `community` until
  `browxai plugin sync` or `upgrade` re-pins them.
- **File-reading tools check containment on the real path.** `upload_file`,
  `drop_files`, `inject_storage_state` from a path, HAR replay, replay-artifact
  reads, heap reads and `extensions_install` resolve symlinks before deciding
  whether a path is inside `$BROWX_WORKSPACE`. A link inside the workspace that
  leads out of it, such as a `file:` plugin install under `plugins/node_modules`,
  is refused with "resolves through a link to a path outside $BROWX_WORKSPACE".
- **`app_install` reads its bundle from the workspace.** `apkPath` is now
  workspace-relative and must resolve inside `$BROWX_WORKSPACE`, on its real
  path, like `upload_file`. An absolute path elsewhere on the host, a `../` path
  or a path starting with `-` is refused, with the same message whether or not
  the path exists. Copy the `.apk` or `.app` into the workspace first.
- **`browxai chrome stop` confirms the process is Chrome before stopping it.**
  It reads the command line of the PID in `chrome.pid` (`/proc` on Linux, `ps`
  on macOS, `tasklist` on Windows) and exits 1 without sending a signal when the
  command line cannot be read or is not a Chrome (on Linux and macOS, one
  started for this workspace's profile; on Windows the flag is not checked).
  `start` records its profile directory in `chrome.profile`
  next to `chrome.pid`, and `stop` requires `--user-data-dir=` to name that
  directory (the workspace default profile for a `chrome.pid` written by an
  older release). It reads the command line again before the SIGKILL that
  follows an ignored SIGTERM.
- **Writes stay inside the workspace on the real path.** `pdf_save`,
  `screenshot({path})`, the page and element exports, `asset_export`, HAR and
  video files, heap and trace files, `dump_storage_state`, `auth_save`,
  `artifact_save`, download capture, `profile_snapshot` and the diagnostics log
  resolve symlinks before they write. A link inside `$BROWX_WORKSPACE` that
  leads out of it is refused with "resolves through a link to a path outside
  $BROWX_WORKSPACE". A file that does not exist yet is checked through its
  parent directory. The protected operator files and directories are unchanged,
  and `chrome.profile` joins them. A link that points nowhere is followed to
  where it points, so a write through a dangling link out of the workspace is
  refused, and the containment check ignores case on macOS and Windows.
- **`asset_export` never replaces an existing file.** Files are created
  exclusively, and a name already on disk in `intoDir`, from an earlier export
  or anything else, moves to the next free `-N` name. Re-exporting into the same
  directory now adds `logo-1.png` next to the earlier `logo.png`.
  `chrome.pid` joins the workspace files that path-taking tools neither write
  nor read.
- **Clearer error messages for refused and failed tool calls.** Disabled-tool,
  origin-policy, workspace-path, session, storage, video, SDK, `ref` and `chrome`
  errors now say what to set or check next. Error codes and `requiredCapability`
  are unchanged.
- **`BROWX_CAPTCHA_API_BASE` must be https.** `solve_captcha` returns an error
  naming the variable for a base that is not `https`. Plain `http` still works
  for `127.0.0.1`, `::1` and `localhost`, for a local proxy or a test double.
- **Service-worker tools follow the origin policy.** `workers_list` leaves out a
  service worker on an origin `BROWX_BLOCKED_ORIGINS` blocks or
  `BROWX_ALLOWED_ORIGINS` does not list, and `worker_message_send` refuses it
  with an `origin-blocked` error.
- **`worker_messages_read` says its data is untrusted.** The tool description and
  the tool reference now state that service-worker and web-worker message data
  is reported by the page and is untrusted, like any page text.
- **`open_session` rejects profile names that are not plain names.** A name with
  a path separator or `..` is refused with `invalid-name`, which gives the rule:
  letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most
  128 characters. Session ids follow the same rule, on `open_session` and on any
  tool that creates a session on first use, because a session id names its
  `.downloads/` and `.artifacts/` directories. `profile_snapshot` and
  `profile_restore` apply the rule to `profile` and reject `.` and `..` as a
  snapshot name.
- **Worker tools mask registered secrets.** `worker_messages_read` masks them in
  message data, as `ws_read` does, `workers_list` masks them in worker URLs, and
  `worker_message_send` masks them in an error it echoes from the page.
- **`solve_captcha` keeps the provider API key out of URLs.** The poll request
  is now a POST with the key in the form body, as the submit already was. It
  used to put the key in the query string.
- **`browxai doctor` checks the browser the default launch uses.** It reports the
  installed Google Chrome, and a missing bundled Chromium no longer fails doctor
  while Chrome is installed. It fails when neither is present, and it now checks
  for Node 22 or later and prints the browxai version.
- **`browxai doctor` warns when `BROWX_ATTACH_CDP` is set without `byob-attach`.**
  It prints a `⚠` row with the one-line fix, so the refusal does not first show
  up at the attach. The warning does not change doctor's exit code.
- **A launch with no Chrome and no bundled Chromium names the fix.** The
  Playwright "Executable doesn't exist" error keeps its text and gains a line
  pointing at Google Chrome or `npx playwright-core install chromium`.
- **Browser install hints name the playwright-core version browxai runs.**
  Doctor and the launch error now print `npx playwright-core@<version> install chromium`
  (and the same for firefox and webkit), with the version read from the
  installed package. A bare `npx playwright-core install chromium` fetches the
  newest release, whose Chromium build can differ from the one browxai launches.
  The docs show the current version, 1.64.1.
- **`browxai doctor` says how to enable an opt-in engine.** A chrome, chromium,
  firefox, webkit, android, safari or electron row that is not ready now prints
  an `enable with:` line under it. Before, only failed rows got a hint. Doctor
  also gained a `safari` row: macOS plus `safaridriver`.
- **Running `browxai` in a terminal prints a one-time note on stderr** saying it
  is an MCP server that waits for a client, and pointing at `browxai doctor`.
- **`browxai --help` lists `chrome status` and the `safari` engine.**
- **`browxai init` suggests the npx entry.** The snippet still uses `node` and
  the absolute `dist/cli.js` path, and init now prints one line pointing at
  `{ "command": "npx", "args": ["-y", "browxai"] }`, which survives a move of node
  or the global prefix.
- **`browxai init` next steps cover `byob-attach`.** They name the capability
  the `browxai-attached` entry needs and warn when the written path sits in the
  npx cache, and `browxai chrome start` prints the same capability line next to
  the attach endpoint.
- **The disabled-tool hint says `BROWX_CAPABILITIES` replaces the default set**,
  so a newcomer who sets it to one capability keeps `read,navigation,action,human`.
- **zod 4.** Tool input schemas are built with zod 4, and a plugin's `inputSchema`
  values are zod 4 schemas. `idb_put` now lists `value` as required in its
  advertised input schema.
- **Origin entries match more exactly.** A trailing dot on a host
  (`https://ads.example.com.`) matches the entry for the same host. An entry
  matches the port a request uses: no port means 80 for `http` and 443 for
  `https`, so `https://app.example.com` no longer matches
  `https://app.example.com:8443`, and an entry with a port matches that port
  only. A `blob:` or `filesystem:` URL matches by the origin it wraps.
- **`navigate` checks the URL it landed on.** After a redirect, the final URL
  goes through the same origin policy and confirm hook as the requested one. A
  redirect to a blocked or unlisted origin asks for confirmation (with
  `navigate_off_allowlist` in `BROWX_CONFIRM_REQUIRED`, the default). If the
  answer is no, `navigate` returns a deny and the page stays on the landed URL.
  With the hook off it only logs a warning, which names the
  `BROWX_BLOCKED_ORIGINS` entry that matched.
- **Page-sized data is capped.** A console message is stored cut to 8,192
  characters and ends in a `[truncated N chars]` marker. `download_get` returns
  at most 16 MiB inline: a larger file fails with an error naming the limit and
  the saved path, and `pathOnly:true` returns the path without reading the file.
  The socket transport closes a connection whose message line passes 32 MiB.
- **`network_body` on Firefox and WebKit reads a body when asked.** It no longer
  reads every response as it arrives. A body over 256,000 bytes (the finished
  transfer size, else `content-length`), or of unknown size, is not read and the
  result says so. A compressed body must be under 32,000 bytes on the wire.
  A mutation's `responseShape` is left out on Firefox and WebKit when the
  response size is unknown or over 256,000 bytes.
- **`browxai serve` creates its socket owner-only and handles the path with
  care.** The permissions are set before the socket is created, a relative
  `--socket` path is resolved to an absolute one, and a leftover file at the path
  is removed only when it is a socket. Anything else there stops the start with a
  message naming the path.
- **`solve_captcha` does not follow redirects from the provider.** A redirect on
  the submit or the poll call ends the solve with an error that says so and
  names `BROWX_CAPTCHA_API_BASE`.
- **`export_session_report` redacts the page URL.** The `url` field now drops
  the query string, fragment and userinfo, the same way `network_read` shows
  URLs.
- **Tool descriptions are clearer.** 199 of the 209 tool descriptions and 157
  parameter descriptions are reworded to say what the tool does, when to use it
  over a neighbour, its defaults and units, and the next step to try. Tool
  names, schemas, defaults, error codes and the capability refusal wording are
  unchanged.
- **Error, doctor and warning text links the live docs site.** Refusals, doctor
  rows, startup warnings and tool descriptions said `docs/threat-model.md` and
  similar paths, which the npm package does not ship. They now give the
  `https://browxai.com/` page for the threat model, the tool reference and the
  plugin guides, and the engine matrix note links its file in the repository.
- **The README links every docs, harness and brand page by absolute URL.** The
  relative links to `docs/`, `deploy/` and `brand/` led nowhere from an
  installed copy.

### Fixed

- **A lazily created session refuses a held `ask-human` profile like
  `open_session`.** A session that a tool creates on first use, or that `batch`
  creates, on a profile a closed `ask-human` session held now returns the same
  `human-gate-override` refusal as `open_session`. It used to return plain text.
- **`BROWX_HEADLESS=true` now launches headless from the CLI.** `browxai` and
  `browxai serve` only honoured `1`, while the config layer accepted `1` and
  `true`. Both now accept `1` and `true`, in any case.
- **`worker_message_send` now reaches a service worker, and `workers_list` lists
  them.** Both went through a CDP `sessionId` that Playwright does not route to a
  child session, so the message never arrived and the list could come back empty.
  They now use Playwright's own service worker handles (`context.serviceWorkers()`
  and `Worker.evaluate`), and a worker's `message` listener fires. The `sw-N` ids
  are unchanged and still match the ids `worker_messages_read` returns. Service
  workers are only reachable on Chromium-based engines. `worker_message_send` to
  an `sw-N` and `workers_list({ type: "service" })` return an error naming the
  engine elsewhere, and `workers_list` with the default `all` lists Web Workers
  only. A listed service worker's `state` is now always `running`, since
  Playwright only holds one while it is alive.
- **`browxai chrome start --port abc` is refused.** A port that is not a whole
  number from 1 to 65535 now prints a message and exits with code 2. It used to
  fall back to 9222 without saying so.
- **Server log lines no longer read `browxai: browxai: ...`.** The logger adds the
  prefix, so the message text drops its own.
- **Attaching to an existing Chrome now requires the `byob-attach` capability,
  as documented.** Before, a server started with `BROWX_ATTACH_CDP` and without
  the capability only logged a warning and attached anyway. Every `attached`
  session is now refused at creation without it: `open_session({ mode:
  "attached" })` returns the standard refusal with `requiredCapability:
  "byob-attach"`, and the default session of a `BROWX_ATTACH_CDP` server, a
  session a tool creates on first use, the `android` engine and the `electron`
  engine are refused the same way. To keep
  attaching, set `BROWX_CAPABILITIES=read,navigation,action,human,byob-attach`
  and restart the server; a saved config or `set_config` cannot add it.
- **`worker_messages_read` now returns service-worker messages.** It only ever
  returned Web Worker messages. Messages a service worker posts to the page with
  `client.postMessage` are now recorded and come back with an `sw-N` `workerId`,
  in the same shape as Web Worker messages.
- **Docs corrected.** The install steps state Node 22 and that Chrome is the
  default browser, the `BROWX_CHANNEL` row says an unset channel uses the
  installed Chrome, the BYOB recipe uses the current profile directory, and the
  harness READMEs say Node 22 where they said Node 20.
- **First-run docs and examples corrected.** The docs site fixes the install
  block, MCP client wiring, headless setup and seven missing environment
  variables, and says that attaching to an existing Chrome waits for a person to
  answer each action in DevTools. The README SDK sample uses a valid `extract`
  schema, pasted JSON configs have no trailing commas (a `plugins.json` that
  failed to parse loaded no plugins and said nothing), and the origin allowlist
  wording matches the code. `scripts/check-examples.mjs` (`pnpm check:examples`)
  now checks the shell, JSON and `BROWX_*` examples in the docs in CI.
- **First-party plugins no longer log an "untested combination" warning.** Their
  `browxaiVersion` range was `^0.7.0`, which excludes every later 0.x host. It is
  now `>=0.14.0` and reaches npm with the 0.1.2 plugin release. The plugin
  READMEs also gained the capabilities each needs, an enable example and an
  example prompt.
- **Plugin tool parameters now reach the handler over MCP.** Every plugin tool
  registered an empty input schema, and the MCP SDK drops each argument a schema
  does not declare, so `example.echo({ msg })` and the canvas tools ran with `{}`
  and agents saw no parameters. A plugin can now declare its arguments as a JSON
  Schema object (no `zod` needed) or a zod shape, and the declared parameters show
  up on `tools/list`. The four first-party plugins declare theirs. A tool that
  declares nothing behaves as before.
- **Plugin capability hints now name `BROWX_CAPABILITIES` with the defaults.**
  When a plugin's capability is off, `browxai doctor`, `plugins_list` and the
  refusal on a plugin tool suggested `set_config({capabilities})`, which can only
  narrow the set. They now say to set `BROWX_CAPABILITIES` (for example
  `read,navigation,action,human,canvas`, since the variable replaces the default
  set) and restart.
- **`browxai plugin install file:<dir>` records the package name and accepts
  relative paths.** It wrote the directory name, so
  `file:/abs/packages/plugins/figma` was recorded as `figma` instead of
  `@browxai/plugin-figma`, and a relative path resolved from
  `<workspace>/plugins/`. The name now comes from `<dir>/package.json`, a
  relative path resolves from your shell's working directory, and a directory
  without a `package.json` name is refused before anything is installed.
- **`BrowxaiClientWithPlugins` is now exported from `browxai`.** The first-party
  plugins' `schema.d.ts` files tell consumers to write
  `import type { BrowxaiClientWithPlugins } from "browxai"`, which failed
  because only the SDK module defined it.
- **`screenshot_marks` paints a bare `{ref}` candidate.** A ref from `snapshot`
  or `find` came back with `bbox: null` and nothing painted when the DOM walk
  had found it, and ten of them in a row ran past the 5 s limit because each
  waited out its own 1 s probe in turn. A bare ref now resolves through the ref
  table the way `click` does, all of them at once, and a ref the table has never
  seen is named in `warnings`.
- **`workers_list` keeps a stopped Service Worker in the list, and lists only
  ones the session saw.** A Service Worker that has stopped keeps its `sw-N` id
  and is listed with `state: "stopped"`, so the id `worker_messages_read`
  returned still resolves. It appears as `stopped` only after the session has
  seen it running, so a page cannot get script URLs of its own listed through
  the message ring. Messages from a worker on an origin the origin rules do not
  allow are no longer returned.
- **`get_credential` refuses before contacting the credential provider when
  `secrets` is off.** With `credentials` on and `secrets` off it used to ask the
  vault first, which could show an unlock prompt from `op`, `bw` or `lpass` and
  load the password into server memory before it refused. It now refuses first,
  with the same message.
- **`get_credential` says so when the provider is `oathtool`.** It used to
  answer an unlisted account with the `BROWX_CREDENTIAL_ORIGINS` hint and
  `"provider":"oathtool"`, a provider that holds TOTP seeds only. It now refuses
  first, names `oathtool` as TOTP-only and points at
  `BROWX_CREDENTIALS_PROVIDER`.
- **`doctor` shows the `build` row only in a source checkout.** An installed
  package printed `build  dist/cli.js exists (0d old)`, which says nothing
  there. A missing `dist/cli.js` still fails the check.

### Dependencies

- `zod` `^3.23.0` to `^4.6.7`.
- `body-parser` is held at 2.4.0 or later through a pnpm override.

### Maintenance

- CI now runs as two Woodpecker workflows, `.woodpecker/gate.yml` and
  `.woodpecker/browser.yml`. The real-browser keystone shards run on a
  dedicated browser runner, in parallel with the rest of the gate, and build
  only the example plugin they read. The commit status contexts are
  `ci/woodpecker/push/gate` and `ci/woodpecker/push/browser`.

## [0.13.0] - 2026-10-22

Installed Chrome on one default profile per workspace.

**Behaviour change for existing setups.** A persistent session with no
`profile` now uses the workspace default profile whatever its session id, and
Chromium sessions launch the installed Google Chrome when there is one. Session
ids other than `default` that relied on `profiles/<id>` need `profile: "<id>"`;
see Changed for the migration notes.

### Added

- **`browxai chrome login [--url URL] [--profile NAME] [--force]`.** Opens the
  installed Chrome on the workspace profile with no remote debugging port and no
  automation flags, so a person can clear a bot-protection challenge and sign in
  with nothing attached. Quit it when done and automated sessions on the same
  profile reuse the cookies. browxai still does not defeat or spoof bot
  detection and cannot guarantee access to any site. See the new guide, Sites
  behind bot protection.
- **Installed Chrome by default, with a fallback.** See Changed. The new
  `channel: "chromium"` value (in `open_session`, config `channel` and
  `BROWX_CHANNEL`) pins the bundled Chromium. The existing config key `channel`
  and `BROWX_CHANNEL` env var carry the server-wide default; no separate
  `defaultChannel` key was added.
- **`BROWX_AUTOMATION_SWITCH=1`** restores Playwright's `--enable-automation`
  switch on Chromium launches (see Changed).
- **`browxai chrome start` on the installed Chrome**, with a refusal when the
  profile is already held and `--force` / `--profile NAME` to override (see
  Changed).
- Threat-model rows for the shared default profile and for the installed-Chrome
  launch without the automation switch.

### Changed

- **A persistent session with no `profile` now runs on the workspace default
  profile, whatever its id.** Before, only the `default` session id used
  `<workspace>/profile` (or `BROWX_DEFAULT_PROFILE`) and any other id got
  `<workspace>/profiles/<id>`. Migration: a session id other than `default` that
  relied on its own `profiles/<id>` directory must pass `profile: "<id>"` to keep
  it (existing `profiles/<id>` directories are untouched). One browser holds a
  profile at a time, so a second live session on the default profile is now
  refused with `profile-in-use`, which names the profile and the session that
  holds it, and the same refusal covers a profile held by a Chrome outside the
  server (judged from Chrome's own `SingletonLock`). Use an explicit `profile`
  name or `mode: "incognito"` for a second session. `extensions_*` relaunches
  now resolve the profile the same way.
- **Chromium sessions launch the installed Google Chrome by default.** With no
  `channel` in `open_session`, config `channel` or `BROWX_CHANNEL`, browxai
  launches Playwright channel `chrome` and, when Chrome is not installed, falls
  back to the bundled Chromium with a logged warning (one browser is started:
  Playwright refuses the missing channel before spawning). `channel: "chromium"`
  pins the bundled build, and an explicit channel such as `msedge` is taken as
  given. A launch with extensions and no channel stays on the bundled build,
  because branded Chrome ignores `--load-extension`. The browser version now
  follows the operator's install.
- **Chromium persistent and incognito launches drop Playwright's
  `--enable-automation` switch**, so Chrome does not run in its
  automation-controlled mode. Set `BROWX_AUTOMATION_SWITCH=1` to restore it. No
  other flag, navigator property, script or user agent is changed, and the
  sandbox stays on.
- **`browxai chrome start` launches the installed Google Chrome on the workspace
  default profile** instead of the bundled Chromium on
  `<workspace>/chrome-profile`. Migration: logins kept in `chrome-profile/` are
  not carried over; sign in again, or point `BROWX_DEFAULT_PROFILE` elsewhere.
  It refuses when Chrome is not installed or the profile is already held;
  `--force` launches anyway and `--profile NAME` picks `profiles/NAME`.

### Dependencies

- `playwright-core` 1.63.0 to 1.64.0 (range `^1.64.0`). The reference
  `deploy/Dockerfile` base image moves to `playwright:v1.64.0-noble` to match.
- `@modelcontextprotocol/sdk` `^1.30.0` to `^1.32.1`.
- `rrweb` 2.1.6 to 2.1.7.
- Development tooling: `@cyclonedx/cdxgen` 12.8.6, `jscpd` 5.4.1 (the duplication
  check), `prettier` 3.9.10 and `typescript-eslint` 8.71.2.
- Documentation site: Astro 7, Starlight 0.42, `starlight-links-validator`
  0.26 and `sharp` 0.35.5.

### Maintenance

- Pull-request CI runs on a Woodpecker pipeline: install once, steps in
  parallel, keystone in two shards and a per-step time budget. The GitHub
  Actions `ci`, `quality` and `dependabot-auto-merge` workflows are removed;
  `release.yml` (the OIDC publish) is unchanged.
- Keystone waits poll for the condition instead of sleeping, and the
  direct-dispatch control test judges the report instead of page clicks, which
  removes two flaky tests.

## [0.12.0] - 2026-10-05

Operator channel and live view, and a gate on leaving `ask-human`.

**Breaking for unattended flows.** A new off-by-default capability,
`human-gate-override`, now guards every way the agent could end an `ask-human`
hold. Without it in `BROWX_CAPABILITIES`:

- `set_permission_policy`, `set_fs_picker_policy` and `set_notification_policy`
  refuse any change that moves the top-level mode or a `perPermission` /
  `perAPI` entry off `ask-human`.
- `grant_permissions` refuses `notifications`, `midi`, `midi-sysex`,
  `payment-handler`, `background-sync` and the sensors while their policy is
  `ask-human`.
- `open_session` refuses to reopen a name that last closed holding `ask-human`
  with a policy that ends the hold, and inherits the hold when the call names
  none.

Each refusal is the standard gate shape (`requiredCapability:
"human-gate-override"`, plus a `reason`) and changes nothing. A flow that opens
a session on `ask-human` and switches it later needs the capability added, or
needs to open the session on the policy it means.

### Added

- **`live-view` capability, off by default.** The host daemon on the
  `operator-channel` socket can start a screencast of a Chromium session, so the
  operator sees the agent's browser live. It sends `view.start` and `view.stop`
  per session and acks each frame (`frame.ack`); frames come back as JPEG on
  that socket only, 5 fps, 960 px wide and quality 60 by default, capped at 5
  fps, 1280 px and quality 80. One frame is in flight per stream, a slow socket
  or an unacked frame drops frames and never queues them, and browxai holds back
  its own ack to Chromium so the browser encodes at the stream rate. A daemon
  that falls behind steps the stream down to 1 fps and 640 px. A frame travels
  as `part` / `parts` lines of 30 KiB of JPEG so no line passes the 64 KiB
  limit. The stream ends on `view.stop`, a closed session or page, a dropped
  connection, 30 s without an ack or a CDP failure. It needs `operator-channel`
  (the server refuses to start without it), the agent has no tool to start,
  stop or read it, and no frame reaches a tool result, log, artifact, report,
  HAR or recording. With the capability off a `view.start` gets `view-disabled`.
  **Secret masking does not cover frames**: a secret visible on screen reaches
  the daemon as pixels. See [`docs/threat-model.md`](docs/threat-model.md)
  section 7 and `docs/tool-reference.md`, "Live view (operator channel)".
- **`operator-channel` capability, off by default.** A host daemon passes
  browxai a Unix socket (`BROWX_OPERATOR_SOCKET`) and a shared secret
  (`BROWX_OPERATOR_TOKEN`), and with the capability on, every confirm-hook
  request, `permission` and `notification` `ask-human` prompt and
  `await_human` goes to that socket. Only the daemon's answer counts
  (`approve`, `deny`, `done`, `abort`); DevTools answers are ignored while it is
  on. An approve is one-shot unless the daemon attaches a `session` or
  `workspace` grant of up to 24 hours. `global` is rejected. A request with no
  answer is denied at its timeout, whether the daemon is slow, gone or never
  connected, and nothing falls back to DevTools. The socket must be mode 0600 in
  a 0700 directory owned by the browxai user, or the server refuses to start.
  The daemon and browxai prove they hold the token with a constant-time HMAC
  handshake, so the token never crosses the socket. Both variables are removed
  from the environment at start and never reach a log, an error or a tool
  result. Every string sent is masked and URL-sanitised. With the capability
  off nothing changes; with it on, a missing variable stops the server from
  starting. Outbound strings are cut and no frame exceeds 64 KiB, pending
  requests are capped per class and per session with identical page prompts
  collapsed, and booting with `self-approval` or `human-gate-override` logs a
  warning, since both skip the daemon. The file-picker `ask-human`
  prompt has no approve or deny form and is refused while the channel is on.
  `list_approvals` rows gain an optional `sessionId`. See
  [`docs/threat-model.md`](docs/threat-model.md) section 7 and
  `docs/integrations/remotxai.md`.
- **`docs/integrations/remotxai.md`.** A design for running browxai inside
  remotxai sessions: one stdio server per session, workspace and profile layout
  with `BROWX_DEFAULT_PROFILE` and `BROWX_CONFIG_READONLY`, the human-prompt
  answer path as of v0.11.0, and a proposed operator channel. Not published to
  the site.
- **`human-gate-override` capability, off by default.** `set_permission_policy`
  and `set_fs_picker_policy` now refuse to move a session's policy off
  `ask-human` (the top-level mode or any `perPermission` / `perAPI` entry)
  unless it is enabled, and so does `set_notification_policy`. All three are
  `action` tools, so the agent could switch an `ask-human` policy to `allow`
  and answer the file-picker prompt itself with `fs_picker_respond`. A refused call returns the standard gate refusal
  (`requiredCapability: "human-gate-override"`, plus a `reason` naming the
  keys) and changes nothing. Changes that keep `ask-human` in place, and every
  change on a policy with no `ask-human` key, work as before. Loud warning at
  boot when enabled. **Breaking for unattended flows that open a session on
  `ask-human` and later switch it:** add `human-gate-override` to
  `BROWX_CAPABILITIES`, or open the session on the policy you mean.
  `grant_permissions` is refused for permissions the page-side wrappers don't
  intercept (`notifications`, `midi`, `midi-sysex`, `payment-handler`,
  `background-sync`, the sensors) while their policy is `ask-human`, since a
  native grant skips the prompt. Camera, microphone, geolocation and clipboard
  stay grantable: their wrappers cover the main entry points only, so legacy
  `webkitGetUserMedia` and prototype calls remain a residual.
- **`open_session` can't reopen an `ask-human` session name with a policy that
  ends the hold.** The session registry now records, per name, which of
  `permissionPolicy`, `fsPickerPolicy` and `notificationPolicy` held `ask-human`
  when the session last closed. Reopening that name with a policy that moves a
  held key off `ask-human` (to `allow`, `deny` or `raise`) is refused with
  `requiredCapability: "human-gate-override"` before anything launches, unless
  the operator enabled it. A policy the call leaves out is inherited from the
  hold, so a reopen with no policy, and a lazily re-created `default` session,
  keep `ask-human` too. A name that never held `ask-human` still opens with any
  policy. A different name launched on the held session's persistent profile
  (`open_session({ profile })`) is refused the same way, since the profile
  carries its cookies and login state. The record lives for the server process
  and is keyed on the name; attached sessions are not pinned.

### Security

- **A page can no longer stall its own session by flooding the `__browx_*`
  bindings.** Any script on a page can call the permission, notification,
  file-picker, device and replay bindings, and each call costs a CDP round trip
  that is answered by evaluating back into the page. At about 120 calls/s that
  queue starved the session's own click and snapshot commands (one click answered
  after 164 s on a Linux container). Each page now has token-bucket budgets per
  binding class: decisions (a burst of 100, 25 per second, 32 in flight, plus a
  per-frame share so one iframe cannot spend the page's budget alone),
  `permission_observe` (its own bucket, so `permissions.query()` polling cannot
  shed a real decision), file-picker writes (1024, 100 per second) and replay
  events (1000, 150 per second). A call over budget never reaches the handler, so
  it is not recorded and never asks a human. A few decision calls answer the
  binding's deny-equivalent at once (`deny`, or `refused` for devices), and the
  rest never settle, which sends no reply and adds no traffic. Nothing over
  budget is ever approved. A file write over budget truncates the file: every
  later `write()` or `close()` on that handle rejects with `NotAllowedError`
  instead of reporting success, and the server logs the truncation once per
  handle. Replay events over budget are dropped silently. A flood logs one
  coalesced counter at most every 5 seconds. See `docs/threat-model.md` section 8.

## v0.11.0 — 2026-09-23 — Native and desktop engines, and approval hardening

Security release: fixes GHSA-m8v2-5758-xw44 (approval prompts in 0.10.1 and earlier could be answered by page scripts, a browser extension or the agent itself). Upgrade notes: unattended flows that call `approve_actions` need `self-approval` in `BROWX_CAPABILITIES`; a capability enabled earlier through `set_config` must be added to `BROWX_CAPABILITIES`; profile snapshots taken before 0.11.0 must be taken again; human answers now go through the DevTools context named in the prompt, with the prompt's ticket.

### Added

- **`self-approval` capability, off by default.** It gates `approve_actions`,
  which lets the agent pre-approve the confirm hooks that hold its own actions.
  Without it `approve_actions` returns the standard gate refusal
  (`requiredCapability: "self-approval"`) and grants nothing. Loud warning at
  boot when enabled. **Breaking for unattended flows that call
  `approve_actions`:** add `self-approval` to `BROWX_CAPABILITIES`, or drop the
  hook you mean from `BROWX_CONFIRM_REQUIRED`.
- **`BROWX_CONFIG_READONLY=1`.** `set_config`, `reset_config` and
  `approve_actions` are not registered, so they are absent from `tools/list` and
  from `batch`, and the config store refuses writes. For embedders that manage
  config outside the agent session.
- **`BROWX_DEFAULT_PROFILE=<dir>`.** The persistent profile directory for the
  `default` session, in place of `<workspace>/profile`. Checked at server start:
  it must be absolute (or `~/…`), and the filesystem root, the home directory
  itself, a symlink, a non-directory and a directory owned by another user fail
  the start. A missing directory is created with mode `0700`, re-checked after
  creation, and chmodded through a descriptor opened with `O_NOFOLLOW`. `profile_snapshot` and `profile_restore` use it for the
  `default` profile too. The extensions
  rebuild of a persistent session now relaunches on the directory the session
  actually launched on; it used to recompute one from the session id, and for
  the default session got `<workspace>/profiles/default`, a different profile.

- **Two native engines: `ios-app` and `android-app`. browxai drives native
  mobile apps with the same tools, the same refs and the same evidence format it
  uses for browsers** (RFC 0008). `ios-app` boots an iOS Simulator, launches an
  app and reads its XCUITest accessibility hierarchy; `android-app` leases an
  Android emulator and reads its UiAutomator view hierarchy over `adb`. Neither
  is a browser: no Playwright `Page`, no DOM, no URL and no `Locator` — which is
  why RFC 0009 had to land first — and neither needed an edit to any session
  factory, to `session-registry.ts` or to `host-build.ts`. Each is one new
  adapter and one `registerEngine(...)` call.

  **The point is that nothing new was invented.** Both hierarchies compose into
  the `A11yNode` tree `snapshot` and `find` already return, with the same
  `[ref=eN]` refs, so `find`'s ranking never learns the difference and one CI
  verifier reads a native session and a web session the same way. `click` is a
  tap, `fill` types into the field, `press` reaches the hardware keys, `scroll`
  and `gesture_swipe` are platform primitives, `screenshot` is `simctl io
  screenshot` / `screencap`, and the `verify_*` family runs through
  `ElementSubstrate` — which is what RFC 0009 P2 split `element` from `page` for.
  `gesture_pinch` is a real XCUITest primitive on iOS; on Android it refuses,
  because `adb shell input` has no two-finger primitive and every way to fake one
  reports a pinch the app never received.

  **The accessibility identifier is the tier-1 selector, not a position.** A node
  carrying one — iOS's `accessibilityIdentifier`, Android's `resource-id`, both
  of which a React Native `testID` compiles to — is keyed WITHOUT its structural
  path, so its ref survives a layout change that moves it. A node without one is
  keyed on its path and its ref is snapshot-local: move it and the old ref reports
  `stale-element` rather than resolving to whatever now occupies its rectangle.
  On Android, `snapshot` warns when an app is thin on testIDs, naming the count,
  so a degraded selector model becomes a fixable list for the app team. **Every
  action re-resolves before it dispatches**: a fresh hierarchy read, in the same
  call, never a replayed coordinate. **An ambiguous query refuses**, taps nothing
  and reports the count.

  **Ten new tools for device and app lifecycle**, which browxai had no analogue
  for: `device_list` / `device_boot` / `device_shutdown`, and `app_list` /
  `app_install` / `app_uninstall` / `app_launch` / `app_terminate` /
  `app_reset` / `app_foreground`. **One surface over both engines**: each `app_*`
  verb routes through a `NativeLifecycle` seam on the session handle, which the
  adapter implements over `adb` or `simctl`. A verb the platform has no primitive
  for REFUSES, naming the engine and what is missing — `app_uninstall` and
  `app_reset` do that on `ios-app`, because `simctl uninstall` would remove an app
  from a device the session leases rather than owns and iOS has no per-app data
  clear at all (`simctl erase` wipes every app). A structural refusal is the point:
  `app_reset` answering `ok:true` having cleared nothing is the plausible-empty the
  sub-interface gate exists to catch, one layer down. `device_list` reports iOS
  simulators alongside adb devices; `device_boot` and `device_shutdown` stay
  adb/AVD-scoped, because an `ios-app` session boots the simulator it resolves at
  session creation and never shuts one down. The iOS session's own device and app
  still come from `BROWX_IOS_DEVICE` / `BROWX_IOS_APP_ID` / `BROWX_IOS_APP_PATH`.

  **Behind the new off-by-default `native-device` capability**, gated at SESSION
  CREATION for both engines — every native tool needs a native session first, so
  one check closes the surface, and nothing is booted, installed or launched
  before the gate runs. Installing and launching applications and driving an
  OS-level input pipeline is the same posture class as `replay` and
  `network-body`. See `docs/threat-model.md`.

  **No new dependency, and nothing GPL.** Xcode supplies `xcrun simctl`,
  WebDriverAgent (Apache-2.0) supplies the XCUITest hierarchy over HTTP, and the
  Android SDK supplies `adb` and the emulator. browxai bundles, builds and
  fetches none of them, adds no npm package for any of them, and never creates an
  AVD or a simulator. A missing WebDriverAgent refuses session creation with
  `wda-unreachable` instead of degrading into an empty snapshot.

  **What refuses, and says why.** `eval_js` / `poll_eval` (no scriptable context
  in a release-configuration app), the network family (no protocol-level tap
  without a system proxy or a VPN profile, which is the operator's decision), web
  storage, `frames_list`, `pdf_save`, and the whole CDP-deep family. Registered
  secrets do NOT materialise on either native engine — a `<NAME>` alias is typed
  literally — which is also why RFC 0008 §6's `adb shell input text <secret>` leak
  sink does not exist here. Real devices are out of scope by policy, not by
  mechanism. The full per-tool matrix and the lossy parts of each hierarchy
  mapping are in `docs/tool-reference.md`.

  `android-app` is verified end to end against a real Android 14 emulator: a
  fifteen-case keystone drives `open_session` → `snapshot` → `find` → `click` →
  `press` → `screenshot` → `gesture_swipe` → `app_foreground` → `app_list`
  through the real MCP server and asserts the refusals. `ios-app` has a
  simulator-gated keystone over a faked WebDriverAgent. Both skip cleanly with no
  device attached.

- **browxai drives desktop Electron applications** — VS Code, Slack, Discord and
  anything else built on Electron — as an eighth engine, `electron`, and the only
  one in the desktop-app family. With the two native engines above it takes the
  roster to eight in three families: five browsers, two native app, one desktop.
  An Electron app launched with `--remote-debugging-port` is Chromium behind a
  CDP port, so point `BROWX_ATTACH_CDP` at it, grant `byob-attach`, and the read
  and action surface works against the app's own UI. It reuses the CDP substrates
  and the Playwright post-wire verbatim: no new substrate code, `deep: true`,
  every CDP-deep tool available.

  **You do not declare it.** The desktop attach lane reads
  `Browser.getVersion`'s user agent, which carries an `Electron/<version>` token
  that `product` and `browser.version()` both omit, and reports
  `engine: "electron"` on the session. An app that has replaced its user agent
  reads as `chromium` — the pre-existing behaviour, unchanged — and can be named
  explicitly with `open_session({ engine: "electron" })`.

  **Measured** against VS Code 1.122.1 / Electron 39.8.8 on macOS: `snapshot`
  returned a 132-line tree in 36 ms, `find` ranked three real candidates with
  bounding boxes, a `click` by ref landed, and 113 of 118 named refs held across
  two consecutive snapshots.

  **Three things differ from an ordinary Chrome attach**, each a refusal or a
  documented cost rather than a surprise:

  - `navigate` is **refused** (`{ok:false, engine:"electron", hint}`). It would
    run a web page inside the application's own renderer, privileged on many
    Electron apps through a preload IPC bridge, and discard every scrap of that
    renderer's in-memory state. `reload` / `go_back` / `go_forward` work.
  - A second session on a single-window app is **refused** with
    `attach-target-creation-unavailable`, naming the session that holds the
    target. Electron answers `Target.createTarget` with `"Not supported"`, so
    browxai claims pre-existing renderer targets and cannot mint one. This
    replaces a raw `Protocol error (Target.createTarget): Not supported`.
  - `click` against perpetually-animating desktop chrome costs the shipped
    actionability auto-recovery: measured 4967 ms versus 528 ms for the same
    click passed `force: true`. browxai does not force by default — inside a
    logged-in app, skipping the hit-target check is the difference between
    clicking the control you named and clicking what is under it.

  **Attaching to an app you are signed into is a security decision.** It rides
  the existing `byob-attach` capability (same mechanism, same unauthenticated
  loopback port, one env var), and the `byob_action` confirm hook — on by
  default — fires on every action against it. Launching an app with
  `--remote-debugging-port` alongside `--user-data-dir` matches prebuilt EDR
  rules for infostealer cookie theft (MITRE T1539); that detection is correct,
  and your security team should hear it from you first. Attachability is
  per-app and per-version: Figma's desktop client strips the switch
  (`app.commandLine.removeSwitch("remote-debugging-port")`, read out of the
  shipped `app.asar` of 126.8.18), so it exposes no port at all. See
  `docs/threat-model.md` under `byob-attach`.

- **`EngineCapabilities.refusedTools`** — a third engine-gate dimension, for a
  tool the engine *can* run and must not. `deep` answers "is the raw-CDP escape
  hatch there" and `subInterfaces` answers "is the port implemented"; neither
  can express `navigate` on Electron, which has a Page, a CDP handle and a
  declared `navigation` sub-interface, and whose `page.goto()` returns a 200.
  The refusal carries the same `{ok:false, error, engine, hint}` shape as the
  other two, so a caller can still tell "the engine will not" from "it failed".

### Changed

- **`open_session` threads the session id into every launch mode, not only
  `attached`.** It was attach-only because the attach lane was the only one that
  filed a lease. The `android-app` engine leases too — on a device serial rather
  than a CDP target, because two UiAutomator clients on one device make every
  hierarchy dump fail for both — and without the id every native session claimed
  the lease under the same fallback, so a second session on one device was
  allowed through. No behaviour change on any browser engine.

- **An element both snapshot tiers see is now one line with one ref, marked
  `[from-both]`.** The two tiers keyed their refs on different vocabularies —
  the accessibility tier on the ARIA role plus the accessibility path, the DOM
  walk on the bare tag plus the DOM path — so the same `<a>` was `link` at one
  key and `a` at another, no entry could ever match, and every DOM-walk entry was
  appended unconditionally. Hacker News reported its 228 anchors twice; across
  six real pages `stats.domWalkCombined` was `0` and `[from-both]` never
  appeared. An agent counting buttons got double, and one that clicked the
  DOM-walk ref then re-snapshotted saw the accessibility ref unchanged and could
  not tell whether its click had landed somewhere else.

  **The identity is the CDP backend node id**, which the accessibility tier
  carries on every node. The DOM walk has none — it runs as an injected function
  and sees DOM nodes, not CDP ids — so the join reads it out of the
  `DOM.getDocument` sweep that already runs for test attributes, by walking the
  entry's own `:nth-child` path down the swept document. No extra round trip.

  **Nothing is merged on resemblance.** The path picks one child per level and
  the tag at that index has to match, so it pins the whole ancestor chain; the
  element's `id` and test attribute are checked on top of it. Two buttons with
  the same role, the same accessible name and the same `data-testid` stay two
  refs. Every uncertainty refuses and keeps the duplicate: a path that resolves
  to nothing, an element that disagrees about its own `id` or test attribute, a
  backend node id two accessibility nodes claim, and any path that is not a
  `tag:nth-child(n)` chain — which is every shadow-root path, since the walk's
  path for a shadow-rooted element stops at the shadow boundary. A closed-shadow
  entry carries no path at all and never merges.

  An entry whose accessibility node the serialiser emits no line for (a nameless
  `generic`, a `StaticText`) is also left alone: folding it in would take the
  element out of the snapshot rather than deduplicate it. That is 3 entries of
  1,271 across the six pages.

  **What changes for you.** Where you saw two lines for one element you now see
  one, on the accessibility tier's line, with the accessibility tier's ARIA role
  (`link`, not the bare tag `a`), its accessible name and its ref. That line
  gains the DOM walk's findings: the tag, the positional CSS path, the `href` /
  `input type` discriminators, and the test attribute on roles the accessibility
  tier's own sweep does not cover. `stats.domWalkCombined` is non-zero and means
  what it says; `stats.domWalkNew` counts only elements the accessibility tier
  does not have, so `stats.tier` reads `a11y` rather than `mixed` on a page where
  the DOM walk contributed nothing new.

  **Refs.** No ref moves. The surviving ref is the accessibility tier's, minted
  from the same key as before; the DOM-walk key for the same element is simply
  never minted, so ref numbering for everything else is unchanged within a
  session. A ref a caller already holds from an earlier snapshot still resolves —
  the registry keeps it — it just stops appearing in the output. What you lose is
  the second, `[from-dom]` handle on an element the accessibility tier also
  reports; address it by its accessibility ref instead.

  **Size.** Measured on the same six pages (react.dev/learn, MDN's Using Fetch,
  Wikipedia's GDP table, Bootstrap's forms docs, a GitHub pull request, the
  Hacker News front page): 59,559 → 49,904 estimated tokens for the serialised
  body, −16%. 1,268 of the 1,274 DOM-walk entries merged.

  **Cost.** No additional CDP round trip: the `DOM.getDocument` sweep is the one
  that already ran, and a path is resolved by descending the tree it returned
  rather than from a table of every element in the document. Interleaved over 101
  pairs on the same captured page, the merge went 0.89 ms → 2.09 ms on
  Wikipedia's GDP list and 0.35 ms → 0.56 ms on Hacker News, against whole
  composes of ~236 ms and ~36 ms.

- **A ref keeps the locator inputs the other tier contributed.** `getA11yTree`
  re-minted each ref's locator record wholesale, and it runs on every pre- and
  post-action delta tree as well as on `snapshot` — so the first action of a
  session wiped the positional CSS path the tier merge had just attached, and
  `find`'s tier-5 fallback and the ambiguity re-resolution lost the one input
  that tells two same-role, same-name elements apart. The record is merged now.
  A ref's key hashes its role, name, path and test attribute, so its role and
  name cannot change under it and there is nothing an existing record could be
  stale about.

- **Snapshots now carry the accessibility tree they were always meant to, so
  snapshot output changes on every page.** The CDP conversion dropped an
  `ignored` node's entire subtree, and Chromium marks `<html>` and `<body>`
  ignored (`ignoredReasons: [uninteresting]`) on essentially every page — so the
  a11y tier emitted a bare root, `stats.a11yInteractive` was `0` everywhere, and
  the DOM-walk fallback carried every snapshot on its own. On the repo's own
  keystone fixture the a11y tier went from 1 node to 111.

  **What changes for you.** Snapshots are longer and more deeply nested: roles
  are real ARIA roles (`link`, not the bare tag `a`) and structure that was
  missing entirely is present. (This also surfaced the duplication the
  backend-node-id join above fixes: an element both tiers saw appeared twice,
  once `[from-dom]`-marked, with two unrelated refs.)
  `stats.a11yInteractive` is no longer `0` on semantic pages, so the low-content
  warning stops firing where it was firing spuriously. Use `maxNodes` / `omit` /
  `scope` if a page's snapshot is larger than you want.

  **Size.** Measured across six real pages (react.dev/learn, MDN's Using Fetch,
  Wikipedia's GDP table, Bootstrap's forms docs, a GitHub pull request, the
  Hacker News front page): the serialised body is 3.8× what it was,
  17,527 → 66,627 estimated tokens. It is not 12× because Chromium's text and
  layout leaves are suppressed (below); a raw splice measured 215,386. The
  ratio is against a tier that emitted nothing, so the comparison is "an empty
  accessibility tree versus a real one", and the remaining bulk is the page's
  own structure — `link`, `a` and `cell` nodes are 44,274 of the 66,627, and
  Wikipedia's GDP table alone is 936 `cell` and 990 `link`. `maxNodes` and
  `scope` bound it per call.

  **Refs.** Existing refs do not move on the flip this is built for. An ignored
  node still contributes its path segment to `elementKey`, and sibling indices
  still count raw `childIds` positions, so a wrapper that goes ignored →
  exposed **with its AX role value unchanged** re-keys nothing beneath it
  (verified: giving a bare `<div>` an `aria-label` moves Chromium's
  `uninteresting` verdict off it and the button underneath holds its `eN`).
  Two cases do re-key descendants, both verified against real Chromium: a
  wrapper whose role value changes (`generic` → `group`), because the role is
  part of the segment; and `role="presentation"`, because Chromium drops the
  node from the tree entirely rather than marking it ignored, so the path
  shortens. `aria-hidden` is not a stability case — Chromium marks the
  container and its descendants ignored, so nothing beneath it is in the tree
  at all. A rotated ref is a stale handle, not a wrong click: `[ref=eN]` is
  re-resolved at action time.

  `aria-hidden` subtrees stay out: CDP marks their descendants ignored too.
  Blink's `InlineTextBox` layout leaves are dropped — they duplicate their
  `StaticText` parent and were 32 of 111 nodes on the fixture page.

- **`snapshot` emits no line for Chromium's text and layout leaves.**
  `StaticText`, `LineBreak`, `ListMarker`, `LayoutTable*`, `Abbr`,
  `EmphasizedText`, `StrongText`, `Ruby*`, `superscript` and `subscript` carry
  text an ancestor already names, so a line each printed the page twice: 11,172
  of 19,380 nodes and two thirds of the body across the six pages. Suppressing
  them took the six-page total from 215,386 to 66,627 estimated tokens. The
  nodes stay in the tree — `text_search` still matches their text and
  `extract` still reads them — and one carrying a configured test attribute is
  still emitted.

- **A suppressed node no longer indents its children.** The serialiser skipped
  the line for a generic wrapper but kept its children at `depth + 1`, so 26
  nodes on Bootstrap's docs and 90 on Hacker News sat at an indent that was not
  their parent's plus one and a spliced control read as nested under an
  unrelated sibling. Children of a node that emits no line now take that node's
  own depth. Zero such lines remain on all six pages.

- **`find` no longer ranks text and layout leaves as candidates.** The same
  roles `snapshot` suppresses are not targets: `role=StaticText[name="button"]`
  is not a locator Playwright's engine resolves, so probing one spent an
  auto-wait and reported `actionable: "off-screen"` about something that was
  never actionable. Because the candidate list is cut to `maxCandidates` before
  the probes run, they also took the slots. On Bootstrap's forms docs,
  `find("the search button")` returned five `StaticText` nodes and the warning
  "no visible candidate", with the real button absent from the result; it now
  returns that button at rank 1, `actionable: true`. Across a 13-query battery
  on three pages, top-1 was a non-actionable text leaf on 4 queries and text
  leaves held 33 of 60 candidate slots; both are now 0, and the battery's total
  wall clock is 7,431 ms → 2,645 ms. The document root (`RootWebArea`) is
  excluded for the same reason —
  its accessible name is the page title. A node carrying a configured test
  attribute is still ranked whatever its role.

- **The a11y tier attaches the page's test attributes, so it contributes
  tier-1 `[data-testid=…]` selector hints.** It never had: the per-node
  enrichment passed a CDP `BackendNodeId` where `DOM.getAttributes` wants a
  `DOM.NodeId`, and nothing had called `DOM.getDocument`, so no `DOM.NodeId`
  existed in the session and every call failed with `Could not find node` — 159
  of 159 on a GitHub pull request, 1,035 of 1,035 on Wikipedia. Dormant while
  the tier emitted one bare root. One `DOM.getDocument` sweep replaces the
  per-node loop. Median of five composes on a loaded page: Wikipedia
  912 ms → 294 ms (184 ms before the accessibility tier emitted anything at
  all), Hacker News 100 ms → 56 ms (29 ms). The sweep does not pierce, so an
  element inside a shadow root still gets no test id on the a11y tier; the
  DOM-walk tier under `includeShadow: "open"` is the path that reports one.

- **`stats.tier` and `[from-dom]` stop changing on the second snapshot of an
  unchanged page.** `domWalkNew` counted keys new to the ref registry, which is
  per-session, so the second snapshot reported `domWalkNew: 0` — and a tier of
  `empty` while the DOM walk was carrying the whole thing — and flipped every
  `[from-dom]` marker to `[from-both]`. Both counts now describe the snapshot in
  hand: `domWalkNew` counts entries the a11y tier did not already put in this
  tree, `domWalkCombined` counts entries it did. Both were honest but dormant
  while the two tiers keyed refs on different vocabularies and so never landed
  on the same ref; the backend-node-id join above is what made them reachable.

- **The `snapshot` header's `stats` reports `tier`** — `a11y`, `dom-walk`,
  `mixed` or `empty` — naming which tier supplied the interactive content.
  `dom-walk` means the accessibility tier found nothing and the fallback
  answered anyway. The low-content warning said as much in prose; a caller
  could not branch on prose. Non-Chromium engines and child frames report
  `dom-walk` by construction (no CDP accessibility tree there).

- **`touch_start` / `touch_move` / `touch_end` / `gesture_swipe` / `gesture_pinch`
  are no longer gated on the engine's raw-CDP flag** (RFC 0009 P3). All five
  declared `deep: true`, so the engine gate refused them from `caps.deep` alone —
  before the action substrate was consulted. That question is the wrong one for
  these tools: touch is the primary input on the `ios-app` / `android-app` engines
  RFC 0008 adds, and neither has CDP, so the flag would have refused a native
  agent exactly the five tools it needs most.

  The flag retired and the question became "can this engine dispatch touch",
  asked at the new `ActionSubstrate.gesture(req)`. **Nothing widened.** Firefox
  and WebKit still refuse all five, because their ActionContext carries no CDP
  accessor; Safari refuses in its own adapter. The `error` line is
  character-identical to the one the gate produced, and the envelope is the same
  `{ok, error, engine, hint, tokensEstimate}`. The `hint` is narrower: it names
  CDP `Input.dispatchTouchEvent` and says why there is no page-JS fallback,
  instead of listing eight unrelated CDP domains.

  `mouse_wheel` keeps `deep: true` — no port covers a coordinate-space wheel and
  no native target has one.

- **`pdf_save` and the teardown video flush go through `CaptureSubstrate`**
  (RFC 0009 P3). Both held a Playwright `Page` above the capability seam.
  `pdf(req)` and `prepareVideoSave(state)` join `screenshot`; the Playwright
  bodies are the verbatim calls they replace, including which of them throw.
  `pdf_save`'s engine gate is unchanged, so no engine's answer moves.

- **`route` / `route_queue` / `unroute` go through `NetworkSubstrate`**
  (RFC 0009 P3). The interception registry moved off `SessionEntry` and into the
  substrate, because a route is a handler installed on an engine handle and only
  the substrate holds one. The three tools also gate on the `network`
  sub-interface now: on an engine that declares none, they used to surface
  `requirePage`'s raw throw as `{ok:false, error}` — indistinguishable from "the
  route failed to install" for an interception that was never attempted. They
  return the standard engine-refusal envelope instead. Chromium, Firefox and
  WebKit are unaffected; all three declare `network`.

- **The `verify_*` family, `find`'s candidate probes, gesture geometry and the
  screenshot caption resolve elements through a port instead of a Playwright
  `Locator`** (RFC 0009 P2). `locatorFor(page, refs, target)` was the resolution
  chokepoint for all four, and every caller chained `.count()` / `.isVisible()` /
  `.boundingBox()` / `.innerText()` / `.evaluate()` on the live `Locator` it
  returned, so the whole cluster was Playwright-only by construction. They now go
  through `ElementSubstrate` — `resolve` / `bounds` / `probe` / `count` — with a
  Playwright adapter whose bodies are the verbatim calls they replace, including
  each call's own error handling, and a Safari adapter that refuses all four.

  **Nothing is cached.** `ElementToken` is the query plus its scope, plain data
  that round-trips through JSON; `bounds` and `probe` re-run the recipe. That
  keeps `[ref=eN]` what it already was — a content hash plus a stored locator
  recipe, re-run at action time, holding nothing — rather than the handle an
  earlier RFC draft proposed and then withdrew.

  **Web ambiguity behaviour is unchanged.** An ambiguous ref still resolves to the
  first match and is never refused. `find`'s p95 on the thin-a11y fixture measured
  11.05–12.68 ms before and 9.97–13.88 ms after, across 120 iterations per run:
  no measurable change, because the added `resolve` per probe builds a locator
  synchronously and makes no round trip.

- **The verify family is gated on element resolution, not on holding a Playwright
  `Page`.** `verify_visible` / `verify_text` / `verify_value` / `verify_count` /
  `verify_attribute` ask `subInterfaceGate(tool, "element", e)` instead of
  `"page"`. The two questions coincide only while Playwright is the one engine
  that can resolve an element; a native engine declares `element` and no `page`,
  and the verify family has to run on it. Safari omits both, so its refusal is
  unchanged apart from naming the capability the tool actually needs.

- **`verify_*` reports WebDriver's two distinct reference failures as two facts,
  not two hand-written strings.** A reference the registry never held is
  `no-such-element` and still renders as `source:"browxai"` / "ref no longer in
  the snapshot"; a reference that resolves to zero nodes is `stale-element` and
  still renders as `source:"app"` / "missing (locator matched 0 nodes)". The
  agent-facing output is byte-identical; the distinction is now classified at the
  port, so a second engine reports the same two without restating either string.

### Fixed

- **`frames_list` refuses instead of crashing on an engine with no Playwright
  `Page`.** It called `requirePage(e.session)` outside any try, so on a Safari
  session the chokepoint's refusal escaped the handler as a raw `Error` — the one
  engine-can't case in the read family that did not return the structured
  `{ok:false, error, engine, hint}` envelope every other one does.

- **The capability ports no longer name a Playwright type, and the substrate
  selectors no longer name an engine** (RFC 0009 P1). Six of the seven ports
  declared the interface and its adapters in one module, so the port imported
  `playwright-core` — which meant "a port names no vendor type" could not be
  stated as a rule, only as a wish. Each is now split the way `StorageSubstrate`
  already was: `<name>-substrate-types.ts` holds the port, the adapters sit in
  `<name>-substrate-playwright.ts` / `-safari.ts` / `-cdp.ts`, and
  `<name>-substrate.ts` is a re-export barrel, so every existing import path is
  unchanged. The bodies moved verbatim; only the home changed. Two
  dependency-cruiser rules now hold the line, both at `error`:
  `ports-name-no-vendor-type`, which is REACHABILITY-scoped so a port that reaches
  `playwright-core` through two hops of its own helpers fails the same as a direct
  import, and `no-tools-or-replay-to-playwright-core`, whose surviving modules are
  named `pathNot` exceptions carrying the RFC 0009 phase that empties each one —
  five after P1, three after P2 emptied both `src/tools` entries, and all three
  that remain are in `src/replay`.

  `snapshotSubstrateFor` and `networkSubstrateFor` keyed their first branch on
  `session.engine === "safari"`, which was a second spelling of
  `caps.subInterfaces.has("page")` — a fact already declared once. Both now read
  the declaration through `engineDeclares(engine, sub)`, the single reader of
  `EngineCapabilities.subInterfaces`, and both files left
  `ENGINE_SELECT_ALLOWLIST` in the same commit. A synthetic engine registered at
  runtime, named nowhere in either file, routes correctly on the declaration
  alone; that is what the new test asserts.

- **`list_sessions`, `permission_state`, the session-evidence report, the
  snapshot header and the recorder's URL stamp read the target through a port.**
  A session that backs no Playwright `Page` used to report `url: null` from
  `list_sessions`, `""` from the recorder, and reached a `page()` that throws
  everywhere else. They now go through `TargetSubstrate` — `url()` and `title()`,
  with a Playwright adapter that is the verbatim body of the calls it replaced
  and a Safari adapter over WebDriver Classic — so those surfaces report the real
  URL on every engine. `url()` is async because the second implementation is a
  round trip; nothing on the action hot path changed, since `ActionResult` and
  the secrets scope read their URL inside the Playwright action adapter, below
  the seam.

- **Eight capability ports now name no Playwright type through ANY depth of
  import, and the rule that says so measures it.** `ports-name-no-vendor-type`
  matched only DIRECT edges, so it stated far less than its own comment: six of
  the eight ports satisfied it while reaching `playwright-core` one or two hops
  away — `action-substrate-types` → `actionresult.ts`, `snapshot-substrate-types`
  → `a11y.ts`, `capture-substrate-types` → `screenshot-save.ts` →
  `session/storage.ts`, and so on. Worst of them, the action port took its entire
  argument vocabulary from `import type * as actions from "./actions.js"`, and
  `actions.ts` IS its own Playwright adapter body: the port was defined by one of
  its implementations, which is the dependency direction inverted in the module
  the rule shipped to protect.

  The rule is now `to: { reachable: true }`, and the reach is gone rather than
  excepted. Eleven plain-data leaves were split out so the vocabulary each port
  names sits ABOVE both adapters: `actions-types.ts` (the twelve verb argument
  shapes, `ActionTarget`, `ClickDispatch`), `a11y-types.ts`, `compose-types.ts`,
  `session/emulation-types.ts`, `session/storage-types.ts`,
  `session/cache-storage-types.ts`, `session/dialog-policy.ts` +
  `session/dialog-attach.ts`, and `action-context.ts`, which takes the
  `Page`-carrying `ActionContext` out of the `ActionResult` vocabulary. The
  `RefRegistry` frame binding moved to `ref-frames.ts`, a Playwright-side table
  keyed on the registry instance, so the ref vocabulary every port passes across
  the seam no longer holds a `Frame`; the four policy states' install guards
  became an identity-only `InstallGuard`, so they no longer name a
  `BrowserContext` they never dereference. Every body moved verbatim and every
  original module re-exports, so no import path changed.

  The rule's selector widened to `^src/.+-substrate-types\.ts$` — a port under a
  subdirectory, or with a digit in its name, is now matched — and
  `test/architecture/port-module-naming.test.ts` closes the remaining gap by
  parsing the tree for every exported `interface *Substrate` and asserting each is
  declared in a file the rule's own `from.path` matches. The pattern is read out
  of the config, so the test and the rule cannot drift.

- **An engine's declared sub-interfaces are now enforced against what its tools
  do.** `EngineCapabilities.subInterfaces` had zero production readers before this
  phase — every reference outside the type and the declaration tables was in a
  test — and RFC 0009 P1 promotes it to load-bearing control flow. A declaration
  nothing checks rots, so the reader and the enforcer land together:
  `test/architecture/sub-interface-conformance.test.ts` drives one synthetic
  engine per sub-interface, each declaring all ten except its own, through the
  real server and asserts every consuming tool returns the engine-refusal envelope
  instead of a result. Its substrates answer PLAUSIBLY on purpose — a throwing
  fixture would make a missing gate look like a present one.

  It found fourteen. All are fixed: the network reads, the storage family
  (cookies, web-storage, IndexedDB, Cache API), `eval_js`, the three live-emulation
  setters and `screenshot` now call `subInterfaceGate(tool, sub, e)` before they
  dispatch. Only `safari` is affected today, since it is the only shipped engine
  omitting anything (`network` and `emulation`); the rest closes the hole before
  RFC 0008's native engines arrive and start omitting `script` and `capture`. The
  four universal sub-interfaces (`lifecycle` / `navigation` / `snapshot` /
  `input`) are asserted the other way — every engine must declare them — because a
  refusal path no engine could ever take is untested code on the hottest path.

- **The extension-context rebuild selects substrates through the engine's
  bundle.** `extensions-rebuild.ts` called `networkSubstrateFor(sess)` and
  `snapshotSubstrateFor(sess)` directly, which worked only because extensions are
  chromium-only and chromium's bundle delegates to exactly those two — it made the
  rebuild a second place that knows how an engine picks its adapters. Both now go
  through `engineEntry(sess.engine).makeSubstrates(...)`, sharing the
  snapshot/network-only dependency set with the session registry. A new
  dependency-cruiser rule, `only-the-engine-bundle-selects-a-substrate`, keeps it
  that way: the two standalone selectors are the Playwright bundle's internals and
  only the bundles may import them.

- **`export_session_report` and the network tools no longer answer "no traffic"
  for an engine that cannot watch traffic.** Real Safari has no protocol-level
  network tap, and `SafariNoopNetworkSubstrate` answered `network_read` with
  `{summary:{total:0,byType:{},failed:0}, requests:[]}` — a well-formed,
  plausible, and completely wrong result. `capabilities.ts` already said "the
  network tools must REFUSE on Safari, not skip"; nothing enforced it. It is the
  same defect class as `verify_*` publishing an engine incapability as a failed
  assertion, and it is worse here, because the QA-evidence bundle carries the
  number to a human who cannot tell it apart from a real zero. `network_read`,
  `ws_read` and `network_body` now refuse on the `network` declaration, and
  `export_session_report` carries a `networkUnavailable` explanation in place of
  the summary. The empty rings stay, because a substrate that threw would be the
  L5 violation again — they are just never reached.

- **Safari's session no longer defines `page()`, and `requirePage`'s refusal
  actually fires.** `buildSafariSession` kept a `page` member that threw
  `safari-no-playwright-page`, so `requirePage`'s `if (!session.page)` guard was
  FALSE on the one engine it exists for and the helper delegated straight into the
  old throw: the engine-naming message it was written to produce was dead code on
  every shipped engine. Deleting the member makes the guard fire, and the
  replacement error is strictly better — it names the engine, states that the
  engine declares no `page` sub-interface, and points at the capability
  substrates. `replay/session.ts` catches it exactly as before to fall back to an
  action-only archive. `test/architecture/port-conformance.test.ts` gains the
  assertion RFC 0009 asked for and this would have failed: data-driven over the
  engine registry, every engine's session carries the `page` handle if and only if
  it declares the sub-interface, with the builder map asserted exhaustive so a
  sixth engine is covered the day it lands.

- **The `ocp-engine-contract` synthetic engine is now genuinely Page-free.** It
  declared no `"page"` sub-interface while implementing `page()` over a fake — the
  same disagreement, in the test that exists to prove the open-closed claim. The
  fake is gone. What kept it alive was `find` acquiring its handle with
  `s.safari ? null : requirePage(s)`, a probe for one specific rival engine's
  handle that a sixth engine would silently fail; it reads `engineDeclares(s.engine,
  "page")` now. The contract's snapshot assertion also stopped being a tautology:
  it checked that the header contained `"synthetic"`, which is the engine tag and
  the a11y root's name, so it passed with `TargetSubstrate.title()` returning an
  empty string. It asserts a sentinel only the port can emit.

- **The Playwright-`Page` bypass budget counts handle USES, not the text
  `requirePage(`.** Hoisting one `const page = requirePage(sess)` to the top of
  `extensions-rebuild.ts` would have dropped the old count by 16 with nothing
  architectural changed. Both checks in
  `test/architecture/page-bypass-budget.test.ts` are AST walks now: the budget
  counts each reference to a bound handle (so hoisting moves it by zero), and the
  "only door" check looks for the SHAPE of a `page` member access rather than a
  receiver literally spelled `session` or `sess` — `const s = e.session; s.page!()`,
  `e.session["page"]!()` and `const { page } = e.session` all walked past the
  regex it replaces. The budget is re-pinned at 106 uses; it is not comparable to
  the 102 call-sites it replaces, and it only goes down.

- **Every substrate adapter method typed `Promise<T>` is now `async`, so a gone
  target rejects instead of throwing past the caller's `.catch()`.** The adapters
  are built over an injected accessor — `new PlaywrightTargetSubstrate(() =>
  requirePage(e.session), …)` — and on an attached (BYOB) session that accessor is
  `boundPage`, which throws `attach-target-gone` once the user closes the tab. A
  method declared `url(): Promise<string> { return Promise.resolve(this.page().url()); }`
  evaluates the argument before the promise exists, so the throw propagated
  synchronously through every guard written to catch it. Managed and incognito
  sessions never throw there, which is why the suite stayed green.

  Two surfaces were losing to it. `list_sessions` guards its per-session URL read
  with `.catch(() => null)`; the guard never ran, the `Promise.all` rejected, and
  one dead tab took out the listing for every healthy session in the registry —
  it now reports `url: null` for the dead one and full rows for the rest.
  `point_probe` reads the URL inside its own `catch` block to stamp the triage
  envelope, so the second throw escaped the handler and the agent got a transport
  rejection instead of `{ok:false, point, url, error}` — the envelope is back.

  Of the 91 Promise-returning methods across the 18 adapter implementations, 69
  were not `async`; all 69 now are. That includes the adapters holding a stored
  handle, not only the accessor-injected ones — the hazard is the declaration
  shape, and any body can grow a synchronous throw later.
  `test/architecture/substrate-adapter-async.test.ts` is the gate: it scans every
  `src/page/*-substrate-{playwright,safari,cdp}.ts` file, so an adapter added
  later is covered the day it lands, and it drives each thunk-injected adapter
  with an accessor that is already throwing.

- **`solve_captcha` returns its structured envelope when the site-key cannot be
  read from a selector.** The selector-derived read needs a Playwright `Page` and
  called `requirePage` outside the handler's `try`, so on an engine that backs
  none the agent got a raw `engine "safari" backs no Playwright Page…` rejection
  instead of `{ok:false, provider, error, hint}`. The refusal is now structured
  and names the way through (pass `siteKey` explicitly), and it lands before
  `submitToProvider`, so no provider credit is spent on a solve the caller cannot
  finish. A solve with an explicit `siteKey` still proceeds on such an engine:
  `solve_captcha` never injects the token on any engine — it returns it, and the
  agent wires it back in — and Safari can do that through `eval_js` (WebDriver
  `execute/sync`) or `fill`. The pre-port refusal on that path came from
  `session.page()` throwing, under a "Call open_session + navigate first" hint
  that was unactionable where both of those already succeed.

- **`verify_*` on an engine with no Playwright `Page` now refuses instead of
  reporting a failed assertion.** The five page-bound verifies (`verify_visible`,
  `verify_text`, `verify_value`, `verify_count`, `verify_attribute`) called
  `session.page()` inside the same `try` whose `catch` renders the caught message
  as `failure:{source:"browxai", expected:"… to complete", actual:<message>}`. On
  the safari engine that accessor throws, so a check that had never run was
  published as `ok:false` with a structured assertion failure — indistinguishable,
  to an agent or to the human signing off a QA recording, from a real product
  defect. The engine gate did not cover it: that gate keys on `deep:true`, and the
  `verify_*` family declares `capability:"read"`.

  Each handler now consults `subInterfaceGate(tool, "page", e)` before touching
  the accessor, and holds the resolved page outside the `try`. The refusal reuses
  `engineGate`'s envelope — `{ok:false, error, engine, hint}`, no `failure` key at
  all — so "this engine cannot run the check" is separable by shape from "the
  thing you asked about is false". The new `assertEngineSubInterface` reads the
  engine's declared `caps.subInterfaces`, not a thrown probe, so it stays correct
  when the `page()` accessor itself moves. Refusal and unchanged-Chromium
  behaviour are both under test.

- **`client.callTool(name, args)` now reaches every registered tool, not 45 of
  them.** The SDK seeded its callable set by walking `SDK_TOOLS`, the curated
  list of tools that get a typed method, so 144 of the 199 registered tools had
  no SDK path at all — including 118 on the four always-on capabilities, where
  no posture argument for withholding them exists. `canvas_capture`,
  `gesture_chain`, `sample`, `tab_visibility`, `double_click` and
  `start_recording` are examples; so was `client.frames_list()`, a typed method
  whose name was missing from `SDK_TOOLS` and which therefore threw on every
  call. The documented canvas/vision loop in `docs/tool-reference.md` used two
  of them and could not run.

  **This widens what the SDK can reach. It does not change what any capability
  permits.** `callTool` now gates on capability alone, reading the same
  `TOOL_CAPABILITY` rows the server's `gateCheck` consults, so the SDK's reach
  equals the MCP server's with identical gating on both paths. Every
  off-by-default capability still refuses when it is not named — asserted
  per capability, over every tool each one gates, in
  `test/sdk/capability-gate.test.ts`. `SDK_TOOLS` keeps its stated job: the
  curated set of tools carrying a typed method on `BrowxaiClient`.

- **The SDK gate now covers a tool name nested in the arguments.** `batch`,
  `flake_check`, the `act_and_*` family and `cross_session_sample` dispatch an
  inner tool by name server-side, and the client-side gate only ever looked at
  the outer name. Widening `callTool`'s reach put those six within reach and
  would have made `batch({calls:[{tool:"eval_js"}]})` a way around a client that
  refuses `eval_js` head-on. The gate now resolves every `tool:` string in the
  args and holds each to the same capability check. Collected structurally
  rather than from a list of which tools nest, so a seventh cannot drift past
  it; a name that matches no registered tool is left for the server to reject.
  The server re-gated the inner tool throughout — this closes the client-side
  half.

- **The SDK's refusal no longer names a capability that is already active.** One
  error branch served two different failures, so an unreachable-but-permitted
  tool was reported as a capability the caller had already passed. The branches
  are now separate. A tool whose capability is not active keeps
  `BROWXAI_SDK_NOT_EXPOSED` (a stable tag adopters match on) and names the
  capability to opt in. A name no tool registers gets its own
  `BROWXAI_SDK_UNKNOWN_TOOL`, exported alongside it: no capability can make a
  typo callable, and an unknown name is refused before any capability is
  resolved so it can never land on the permissive `human` default.

### Deprecated

- **`BrowserSession.page()` is now optional and deprecated.** It promised a
  `Page` that the safari engine cannot supply and honoured the promise by
  throwing — the present-but-unconditionally-throwing port method RFC 0004 named
  as the L5 violation. Optional is a phase, not a design: it makes the compiler
  enumerate every caller (141 errors, the number that sizes the rest of RFC
  0009), and RFC 0009 P5 removes the member for `playwright?()`, an engine-named
  escape hatch that mirrors `safari?()`. Page-availability is declared once, as
  `caps.subInterfaces.has("page")`; `if (session.page)` is a second spelling of
  it and is not the migration path. Every existing caller now routes through
  `requirePage(session)` (formerly `src/engine/session-page.ts`, since removed), which mirrors
  `requireCdp`: it returns the handle on an engine that has one and throws a
  structured, engine-naming error on one that does not, instead of letting
  `undefined()` surface as an opaque `TypeError`. Behaviour is unchanged on every
  engine — no adapter, no public shape and no tool response moved.

### Security

- **Page scripts could answer a human prompt (all versions up to and including
  v0.10.1).** `await_human`, the confirm hooks (`byob_action`,
  `navigate_off_allowlist`) and the `ask-human` permission, notification and
  file-picker policies waited on a channel that lived in the page's own
  JavaScript world, so content on the page could supply the answer meant to come
  from a person. The channel now lives in a CDP isolated world named `browxai`,
  behind a per-session binding that exists only there, and a call counts only
  when CDP reports it came from that world. The page-visible `window.__browx` is
  display-only and the `data-browx-signal` attribute is no longer read. A human
  answers from DevTools after picking `browxai` in the console context dropdown.
  Engines without CDP (firefox, webkit, safari, the native engines) have no such
  world and now refuse: `await_human` returns `no-human-channel` at once, and
  the hooks and `ask-human` policies fail closed. An attached session wires only
  its own leased tab. Pinned by `test/keystone/human-channel.keystone.test.ts`.
- **An extension named `browxai` could answer the human prompts.** The first
  version of the isolated-world channel above used a fixed world name, and CDP
  scopes a binding by world name, so an extension with that name received the
  binding in its content-script world. Each session's world is now
  `browxai-<random>`, printed with the prompt, and a context with an extension
  origin is refused regardless of name. An extension with the `debugger`
  permission can still reach the world over CDP, so the `extensions` capability
  is documented as equivalent to `self-approval`.
- **A late answer could answer the next prompt.** Answers that arrived with no
  prompt pending were queued and handed to the next wait. Each prompt now prints
  a ticket, an answer counts only with the current ticket, and nothing is
  queued. The human-facing calls take the ticket as their last argument:
  `__browx.confirm(true, "a1b2c3")`, `__browx.proceed("a1b2c3")`.
- **The agent could approve its own confirm hooks (all versions with
  `approve_actions`).** `approve_actions` had no capability gate. It now needs
  `self-approval` (see Added).
- **The agent could widen its own capabilities across a restart (all versions
  with `set_config`).** A `capabilities` list saved through `set_config`
  replaced `BROWX_CAPABILITIES` at the next server start. `BROWX_CAPABILITIES`
  (or the default set when unset) is now the ceiling: `set_config` refuses a
  patch that names a capability outside the active set, and at every start a
  saved or session list is intersected with the ceiling, with a warning naming
  anything dropped. **If you enabled a capability through `set_config`, it is
  off after upgrading until you add it to `BROWX_CAPABILITIES`.** Unknown names
  in a saved list are dropped too, so they no longer fail the next start.
- **The agent could loosen the rest of its policy through config (all versions
  with `set_config`).** The same env-ceiling rule now covers `confirmRequired`
  (hooks can be added, not removed), `allowedOrigins` (narrow only; an empty or
  disjoint list falls back to the env list instead of meaning "any origin"),
  `blockedOrigins` (add only), `disableWebSecurity` (off only) and `plugins`
  (subset only). `set_config` refuses a loosening patch with
  `policy-not-loosenable`, and saved layers are clamped at start with a warning.
  **`disableWebSecurity` now turns on only with `BROWX_DISABLE_WEB_SECURITY=1`,**
  and a saved `plugins` list may only name plugins listed in the new
  `BROWX_PLUGINS`. If you set either through `set_config`, move it to the
  environment.
- **Write tools could overwrite operator files in the workspace.** `pdf_save`,
  `dom_export`, `asset_export`, heap snapshots and the other tools that write an
  agent-chosen workspace path now refuse `config.json`, `plugins.json`,
  `plugins-lock.json`, the `plugins/`, `profile/` and `profiles/` trees and the
  `BROWX_DEFAULT_PROFILE` directory, plus `profile-snapshots/`, `chrome-profile/`
  and the snapshot key. `profile_restore` refuses a snapshot `profile_snapshot`
  did not write or whose files changed since (a signed manifest in each snapshot),
  and now replaces the profile with exactly the snapshot through a temp directory
  and a swap, instead of copying over it (which wrote through symlinks left in the
  profile, kept files the snapshot lacked, and failed on a leftover `Singleton*`
  link). Tools that read an agent-chosen path (`upload_file`, `drop_files` and
  the rest) refuse operator files, the snapshot key and profile trees;
  **snapshots taken with an earlier version must be taken again.** A
  `config.json` that cannot be parsed now fails the server start instead of being
  ignored, which used to drop the saved restrictions, and `set_config` refuses an
  origin or confirm hook the next start could not parse.

## v0.10.1 — 2026-09-14 — Session replay, and a deep secret-masking fix

### Added

- **Session replay: an append-only capture log and an offline player (RFC 0007,
  phases 1-3).** `start_recording({ replay: { tier } })` writes a
  `session-replay.browx` archive, and `end_recording()` returns its path and
  size on disk. The archive opens in a single self-contained HTML player that
  runs from `file://` with no server and no account, which is what makes it
  usable as a CI artifact attached to a pull request.

  Everything lands in one append-only, schema-versioned log on one clock: the
  DOM stream (rrweb, carried verbatim as the payload of a browxai event so the
  recorder stays swappable), CDP network and WebSocket traffic, SSE frames,
  console output, page errors, and the agent's own tool calls and assertions.
  Nothing is summarised into panel shape at capture time, so a panel written
  later still has data to render. The player ships a timeline with action and
  assertion markers, a step list synced to the DOM replay, jump-to-failure,
  and network, WebSocket, console and coverage panels.

  The coverage panel groups `record_annotate({ label })` spans by label, which
  is how a reviewer answers whether the agent exercised the paths they care
  about. It shows every label whatever the playhead reads, and marks a span the
  recording never closed as unclosed.

  Three capture tiers: `actions` (no DOM stream), `replay` (the default), and
  `reexecutable` (adds bodies and content-addressed assets). Size and event
  caps stop capture and record the reason in `manifest.truncated`; disk
  backpressure records its own reason without stopping capture, because a
  recording that ran to the end having dropped events is a different thing from
  one that stopped early, and a silently short replay is worse than a refused
  one.

  Capture reaches page content, network bodies and storage, so it sits behind
  an off-by-default `replay` capability in the same posture class as
  `network-body` and `diagnostics`. Registered secrets are masked at capture
  time before anything reaches disk, across every tier including WebSocket
  frames, through the same `SecretRegistry` chokepoint every other egress sink
  uses. The archive records **that** a value was removed and never the value.
  An artifact carrying real session data is as sensitive as the session was.

  Forward compatibility is the rule the format rests on: a player must ignore
  event types and fields it does not recognise, and must never fail to open a
  log because of them. A panel that throws is contained to its own tab, and the
  rest of the player keeps working.

### Security

- **A registered secret nested more than 8 levels deep reached the agent
  unmasked (all versions up to and including v0.10.0).** The deep masker,
  `SecretRegistry.applyMaskDeep`, carried a `depth > 8` guard that returned the
  sub-tree **verbatim** once the walk passed that depth. The guard was written
  as stack protection, but past the cap it emitted cleartext, so the thing it
  was protecting against never happened and the thing `register_secret`
  promises — a registered value never reaches an egress sink — silently did not
  hold below the cap.

  **Reach.** One shipped tool: `verify_predicate`. Its `failure.actual` is a
  sub-tree lifted from the caller-supplied `data` bag, which is typed
  `z.record(z.unknown())` and therefore of unbounded depth; the documented use
  is piping a prior `snapshot` or `ActionResult` back in, which is exactly the
  case the handler's re-mask exists to cover. Every other deep-masked sink was
  audited and is structurally too shallow to reach depth 8 (`find` 4,
  `text_search` 4, `act_and_diff` 5, `watch` 4, `point_probe` 3-4, the other
  `verify_*` 2, `solve_captcha` 1, forms plan 4). `snapshot` and `network_body`
  mask a flat string and never used the deep path. Saved diagnostics args are
  structurally redacted at depth 6 before masking, so nothing survives to depth
  8 there either.

  **Severity.** Narrow. It needs the off-by-default `secrets` capability
  granted, at least one value registered, and a `verify_predicate` call whose
  `data` bag carries the registered value below depth 8. There is no mass
  disclosure path and no unauthenticated path. But within that setup, the leak
  is the registry's headline guarantee failing silently, and it also failed on
  cyclic input: a cycle bounced off the cap after 8 hops and returned the raw
  input node, so part of the "masked" result was the unmasked original.

  **Fix.** `applyMaskDeep` now walks the whole structure with no depth cap. It
  runs on an explicit heap stack instead of the call stack, so input nesting
  cannot overflow (measured: it survives 4,000,000 levels, where a recursive
  walk dies near 3,000), and a `WeakMap` cycle guard bounds the work by the
  number of distinct nodes, which also collapses a shared sub-tree to a single
  masked copy. There is still exactly one deep-masking implementation; no
  second, weaker one was added alongside it. On the payload shapes that exist
  today the cost is unchanged in practice — they are wide and shallow, so the
  cap was barely truncating them: `find` with 50 candidates 0.10 -> 0.14 ms,
  `watch` with 60 samples 0.43 -> 0.49 ms, `network_read` with 500 entries 0.46
  -> 0.55 ms.

## v0.10.0 — 2026-09-10 — Attached-session isolation, challenge detection, plugin trust

### Plugin packages

- **`@browxai/plugin-{example,figma,tldraw,excalidraw}` 0.1.0 -> 0.1.1.** No code
  change: their `engines.node` floor moved `>=20` -> `>=22` when the workspace
  standardised on it, and that is published metadata npm enforces at install
  time. The registry still advertised `>=20` because the versions were never
  bumped, so the correction only reaches consumers under a new version.

### Changed

- **Supported Node range widened back to `>=22`** (from the `>=26` that v0.9.0
  shipped). `>=26` excluded every maintained LTS line for no technical reason:
  the build targets ES2022 and the only Node built-ins imported are `crypto`,
  `fs`, `module`, `net`, `os`, `path`, and `url`. The real floor is Node 22,
  because the Safari BiDi client uses Node's global `WebSocket`, which is
  stable from 22 on (it was flag-gated in 20). Both ends of the range are now
  tested — CI runs the unit job on Node 22 and Node 26 — so the floor is a
  verified claim rather than a declaration.

- **The multi-engine claim is now verified on every commit.** The keystone CI
  job installed Chromium only, so the Firefox, WebKit, and mixed-engine
  keystones skipped silently — "drives five browser engines" had no automated
  proof behind it. The job now installs Firefox and WebKit too, which turns 13
  previously-skipped cross-engine assertions on, including one server running a
  Chromium and a Firefox session side by side. Android (needs a USB device) and
  Safari (needs macOS + Safari.app) still skip on a Linux runner and are
  exercised manually.

- **Production dependencies refreshed.** `playwright-core` 1.61 -> 1.62 and
  `@modelcontextprotocol/sdk` 1.29 -> 1.30. Verified against the full keystone
  on the matching browser builds: 22 of 23 keystone files green, including real
  Firefox, real WebKit and real Safari.app; only the Android keystone skips, as
  it needs a USB-connected device. The pinned GitHub Actions
  (`actions/checkout`, `actions/setup-node`, `trufflesecurity/trufflehog`) moved
  to current releases at the same time.

### Added

- **`click({ dispatch: "direct" })` — a click that skips Playwright's locator
  engine entirely.** Off by default; an unset call behaves exactly as before.
  The default path already retries with `force: true` when its actionability
  budget expires, and that covers most busy-SPA clicks. What it cannot cover is a
  view that replaces its own subtree while the main thread is saturated: there,
  every resolution through the locator engine — including the one `force: true`
  still performs — lands on a node that has already been re-rendered away, and
  the click times out no matter how much budget it is given. `dispatch:"direct"`
  measures the target with a single CSS query in the page, then dispatches
  `pointerdown` → `mousedown` → `pointerup` → `mouseup` → `click` at its box
  centre through CDP. The events are trusted (`isTrusted: true`), so framework
  handlers fire as they do for a real user — a page-JS `MouseEvent` would not.

  It makes no visibility / stability / enabled / receives-events guarantee and it
  does not scroll, so every use returns a `warnings[]` entry naming the
  coordinate and the checks it skipped, plus `element.hit.before` / `.after` from
  `document.elementFromPoint` as evidence of what was actually there. It does not
  bypass the browser: an overlay above the target still receives the click, and a
  `disabled` control still fires nothing. Chromium-family engines only —
  elsewhere the call returns a structured `direct-dispatch-needs-cdp` refusal
  rather than silently downgrading. Reach for it only after the default path and
  `force: true` have both failed on the same target; see the dispatch-modes
  section of `docs/tool-reference.md` and §6 of `docs/threat-model.md`.

- **`profile_status` — the managed profile inventory (capability `read`).** A
  workspace accumulates one directory per named profile under
  `<workspace>/profiles/` with no TTL and no collection, and nothing enumerated
  them: `auth_list` reports named auth-state slots, which is a different
  question. Opening a profile expecting an authenticated session and getting the
  signed-out page cost two round trips with no way to check first.
  `profile_status({ profile? })` returns, per profile, the name, the
  workspace-rooted path, size on disk, file count, and last-modified time — the
  staleness signal that makes an abandoned directory collectable — plus the ids
  of any live session currently open on it. Read-only: it launches nothing and
  contacts no page.

  It deliberately does **not** report whether a profile is logged in anywhere.
  Chromium encrypts cookie values with an OS-provided key (Keychain, DPAPI), so
  a closed profile's authentication state is unreadable without launching the
  browser, and a field that guessed would be worse than no field. Two
  substitutes ship instead, each labelled with its provenance: `live.cookieDomains`
  (domains the already-open context holds cookies for, as of this call) and
  `savedAuthState` (the contents of a same-named `auth_save` slot as of its
  `savedAt` — browxai does not record which profile a slot came from, so that
  link is the matching name only). Profile names resolve through
  `resolveWorkspacePath`, so a traversing name is refused; symlinks inside a
  profile are skipped rather than followed out of the workspace; and the
  directory walk carries an entry budget, so a row that hit it is flagged
  `scanTruncated` rather than reported as exact.

- **The recorder captures read operations, not just dispatched actions.**
  `extract`, `find`, `snapshot` and `eval_js` produce no action, so a recording
  of a session whose purpose was to _read_ something used to export as a script
  that performed the navigation and returned nothing. The trace now carries a
  second step kind alongside actions — a recorded read — and both
  `end_recording`'s YAML draft and `export_playwright_script`'s `.spec.ts` lower
  it:
  - `extract` becomes a live per-field re-read bound to a `const`, built from
    the recorded schema's `x-browx-source.selector` (`attr` → `getAttribute`,
    `value` / `prop:"value"` → `inputValue`, otherwise visible text). Fields
    that resolved through the implicit name-as-query rule have no selector to
    lower, so they emit `null` with a TODO and the step counts as `unhandled`.
  - `find` becomes a named locator `const`, using the same name the YAML
    `locators:` block gives it.
  - `eval_js` becomes `await page.evaluate("<recorded expression>")`, and its
    provenance — browxai gates `eval_js` behind the off-by-default `eval`
    capability, Playwright does not — is stated in the generated header.
  - `snapshot` becomes a comment naming its scope. A serialised a11y tree is
    not a script step, so there is nothing to run and the step counts as
    `unhandled`.

  The declared values are logged at the end of the generated test body, so an
  exported read flow prints what it read instead of running silently. The trace
  records what each read _asked for_ (schema / query / expression / scope) and
  the locator it resolved — never the page data it returned.

- **Generated specs name the one-time browser install.** A fresh
  `@playwright/test` install ships no browsers, so the first run of an exported
  spec died on "Executable doesn't exist" before it reached the page. The
  generated header now says to run `npx playwright install chromium` once.

- **`open_session({ channel })` — launch the operator's installed Chrome.**
  Playwright's `channel` option is now exposed on `SessionOptions`, on
  `open_session`, and as the config key `channel` / `BROWX_CHANNEL`. Set it to
  `"chrome"`, `"msedge"`, `"chrome-beta"`, … and a chromium session launches
  that installed browser instead of the bundled Chrome for Testing build; unset
  (the default) is unchanged. Worth knowing on both counts: Chrome for Testing
  reports `navigator.webdriver` true and ships without several components a
  shipping Chrome carries, so some sites behave differently against it; and the
  browser version then tracks the operator's install rather than the version
  browxai pins. This is the stock Playwright option and nothing else — no
  fingerprint patching, and the `stealth` capability is untouched. Chromium
  only: Firefox keeps its own `BROWX_FIREFOX_CHANNEL`, and WebKit / Safari /
  Android ignore it.

- **`open_session({ backgroundThrottling })` — per-session background-tab
  lifecycle control.** `"disabled"` launches a chromium session with
  `--disable-background-timer-throttling`,
  `--disable-backgrounding-occluded-windows` and
  `--disable-renderer-backgrounding`, so a session sitting in the background
  keeps timers and `requestAnimationFrame` running at full rate. Recommended
  for pooled multi-agent attached work, where an agent polling a backgrounded
  tab otherwise stalls to its deadline and the stall reads as a page bug. The
  default stays `"default"` — Chrome's own throttling — because the opposite
  need is equally real: reproducing a background-lifecycle bug requires a
  genuinely throttled tab, and no existing launch changes behaviour. The same
  knob is on the attach-target launcher as
  `browxai chrome start --disable-background-throttling`.

- **Anti-bot challenges are now named on the `ActionResult`.** Every action
  reports `challenge: { kind, vendor, evidence[] }` when gate markers are on the
  page — `kind: "interstitial"` when the document itself is the gate,
  `kind: "widget"` when a real page carries a gated control (a Turnstile on a
  login form); `vendor` is `cloudflare`, `anubis`, or `unknown`. Markers read:
  the `cdn-cgi/challenge-platform` script, a `cf-mitigated: challenge` response
  header, a 403/503 on the document, the document title, a
  `.cf-turnstile[data-sitekey]` element, and the Anubis asset path. The block is
  absent when nothing matched, so the common path costs no tokens, and it never
  changes `ok`. When an action's deadline expires with markers present, the
  error names the gate and points at `await_human` in place of the generic
  anti-wedge timeout — the endless spinner becomes an actionable result.
  Detection only: browxai ships no solver, no token service, and no fingerprint
  patch, and a person clearing the gate under `await_human` is the intended
  flow. Read-only observation of the current page, so it is in the default
  capability set. Covered by a colocated classifier suite and a keystone against
  real Chromium.

- **Attached-session pool limits and lease reclamation.** Building on the
  target-lease fix below: an endpoint holds at most `BROWX_ATTACH_POOL_MAX`
  leases (default 8) and refuses past that with `attach-pool-exhausted` naming
  the live ones, so a runaway loop cannot open tabs until the operator's browser
  dies. A session idle longer than `BROWX_ATTACH_LEASE_TTL_MS` (default 5 min)
  can have its tab reclaimed when another session needs one. Elapsed time alone
  never ends a lease — reclamation happens only under contention, so a long
  think between calls costs nothing — and tool dispatch is itself the heartbeat,
  so there is no timer and no sweeper. A session whose lease was reclaimed is
  refused on its next call instead of being allowed to write to a tab another
  session now owns. `docs/tool-reference.md` also corrects a false claim that
  different session ids are always isolated browser contexts regardless of mode:
  attached sessions get distinct tabs but share one cookie jar, so they are one
  identity.

- **A boot warning naming non-first-party plugins.** The server now lists every
  loaded plugin outside the `@browxai/*` scope with its trust tier and declared
  capabilities, and states that browxai does not sandbox plugins and that a
  declared capability list is disclosure rather than enforcement. First-party
  plugins load quietly. `docs/plugin-governance.md` previously described this
  warning as if it existed; now it does.

- **A reference container deployment.** [`deploy/Dockerfile`](deploy/Dockerfile) —
  Playwright's base image, a non-root user, `--ignore-scripts`, and a workspace
  volume. The README and the adopter best-practices page now say plainly what
  the capability gate is and is not: policy governing what the tool surface will
  do on request, not a boundary around the process. Plugins run in-process with
  full Node access, so for any deployment beyond driving your own machine, the
  containment that actually contains is infrastructure. Adds a deployment
  checklist and drops the suggestion that Node's `--permission` model could
  substitute — it is process-wide, and browxai needs exactly the filesystem and
  child-process permissions that would have to be revoked.

### Fixed

- **`find()` ranking ignored every candidate on a semantically thin page.** When
  the accessibility tree is near-empty — table-based layouts, SPAs built from
  unlabelled `div`s — candidates come from the DOM-walk fallback, which puts the
  element's own tag in `role`: a link arrives as `a`, a top bar as `nav`. Both
  ranking rules that read `role` compare against ARIA role names, so on exactly
  the pages where ranking matters most, the interactive bonus never fired and
  structural wrappers were never demoted below the controls they enclose. Both
  rules now resolve the tag to its implicit ARIA role at the point of use, with
  `<a>` read from `href` and `<input>` from `type`. Measured on a Hacker
  News-shaped fixture (`a11yInteractive: 0`), the query "the past link in the top
  navigation bar" returned the enclosing nav bar first and the `past` link
  second; it now returns the link first, at score 5 rather than 3. The reported
  `role` is unchanged — it feeds the content hash behind every `ref`, so refs
  from an earlier `find` or `snapshot` still resolve.

- **Chromium launch flags reached the browser again on managed sessions.** The
  engine-registry extraction left `buildManagedLaunch`'s chromium argument list
  computed but never passed to `launchPersistentContext`, so on a `persistent`
  chromium session `disableWebSecurity` emitted no `--disable-web-security` and
  `extensions_install` emitted no `--load-extension` — both silently did
  nothing while logging that they had applied. The chromium engine module now
  splices the argument list into the launch, and a unit test pins every flag
  reaching the launch spec. `incognito` was never affected.

- **`find` ranked the element you named below the headlines that merely shared
  its filler words.** The accessible-name bonus compared the name against the
  *entire* query string, so for any natural-language query — the documented
  input — it never fired: on a Hacker News front page, `find("the past link in
  the top navigation bar")` scored the nav link named exactly `past` at 1 and
  three story headlines at 1-5, because the per-token pass paid +1 for every
  `the` and `top` found anywhere in a name. The name is now matched against a
  **contiguous run of query tokens** (+7, plus +3 per content word in the run),
  and closed-class function words score nothing on their own. Same page, same
  query: the `past` link goes from 1 to 11 and ranks first; the top headline
  drops from 5 to 3.

- **Every candidate on a table-shaped page came back `clipped: true` /
  `actionable: "off-screen"` while plainly on screen.** Not a viewport or
  layout-timing problem: when the CDP accessibility tree is thin (Hacker News
  reports zero interactive nodes), candidates come from the DOM-walk fallback,
  which reports an element's **bare tag** in `role`. A named `<a>` therefore
  built the hint `role=a[name="past"]` — a locator Playwright's role engine
  rejects — so both bbox probes failed and every rendered link was classified
  off-screen, which `visibleOnly: true` then dropped entirely. A hint that
  resolves to nothing now falls back to the candidate's positional CSS path
  (tier 5, `stability: "low"`), which resolves; the bbox and `actionable`
  probes report the truth and the emitted hint is one a caller can transcribe.

- **The "no visible candidate" warning pointed at coordinates.** The warning's
  own premise is that `find` matched the wrong element, and clicking a
  coordinate computed from a wrong element's rect converts a miss into a
  confident click on whatever occupies that point. It now recommends re-querying
  or falling through to `snapshot`, and names coordinates (`point_probe`, then
  `coords`) only as the last resort for canvas / painted UI that has no DOM
  element to address.

- **Attached sessions no longer share one browser tab.** Every attach to an
  external Chrome resolved the first context's first page, so N sessions against
  one browser were handed the same `Page` — one agent's `fill` landed on
  another agent's form, silently and with no error. Sessions now lease a
  distinct CDP page target: one shared connection per endpoint, a lease table
  keyed by session id, and a claimed target skipped for everyone else. A session
  that had to create its tab closes it on release; a tab the operator already
  had open is left exactly as it was found. When the leased tab is closed out
  from under a session, the next call reports `attach-target-gone` instead of
  resolving to nothing. Applies to both attached lanes — desktop Chrome over
  `BROWX_ATTACH_CDP` and real Chrome-on-Android over adb.

- **A plugin could self-declare the `kalebtec` trust tier.** The resolver took
  `package.json#browxai.trust` at face value, so any third-party package could
  tag itself first-party and read as such on `plugins_list` — the surface an
  operator audits to decide what they are running. The scope match that
  `docs/plugin-governance.md` documented as mandatory was never checked. A
  manifest may no longer raise its own tier above what its package identity
  substantiates: `kalebtec` now requires the `@browxai/*` scope, and a rejected
  claim is warned with both the claimed and the derived tier. Self-downgrades
  still pass through, and an operator override in `plugins.json` still wins.
  Trust tiers gate identically at dispatch, so this was audit integrity rather
  than privilege escalation.

- **`navigate` reported `ok:true` when it landed somewhere else.** An
  authentication bounce (requesting an inbox while signed out and landing on a
  marketing page) produced a successful `ActionResult` with no signal that the
  requested and landed URLs differed, because `describeNavigation` only ever
  compared the URL before the action to the URL after — the caller's requested
  URL was never passed in. `ActionResult.navigation` gains an optional
  `offOrigin: { requested, landed }`, present only when the landed host differs
  from the requested one. Hosts are compared, not origins, so an http→https
  upgrade stays quiet while a www/apex or subdomain hop fires, since that moves
  cookie scope. Additive field; nothing existing changes shape.

- **Two high-severity advisories in the production dependency tree.**
  `fast-uri` reached the tree at 3.1.2 via `@modelcontextprotocol/sdk` ->
  `ajv`, carrying two host-confusion advisories. Pinned to `>=3.1.4 <4`
  through `pnpm.overrides`, alongside the existing `hono` / `qs` entries.
  `pnpm audit --prod --audit-level=high` now exits 0.
- **The unit suite is hermetic again.** `test/sdk/socket.test.ts` opened a real
  incognito session, so `pnpm test` needed a browser the CI unit job
  deliberately does not install — it failed on CI while passing locally.
  Argument forwarding is now probed through `close_session`, which echoes the
  id it was asked to close and omits the field entirely when arguments are
  stripped. Same regression coverage, no browser, and the case runs in 14ms
  instead of 2.9s.

## v0.9.0 — 2026-06-17 — Per-session engine selection (open_session engine override)

### Added

- **Per-session engine selection — `open_session({ engine })`.** A single browxai
  server can now drive sessions on different engines at once, instead of one
  engine fixed per process at startup. `open_session` takes an optional `engine`
  (`chromium` | `firefox` | `webkit` | `android` | `safari`) that overrides the
  server default (`--engine` / `BROWX_ENGINE` / `createServer({browserType})`, else
  chromium) for THAT session; omit it for byte-identical legacy behaviour. The
  effective engine threads through the single `serverEngine` choke point in the
  session factory (`buildSessionRegistry`), so the per-session substrate bundle
  and the capability/engine gate — already resolved per session from
  `e.session.engine` — light up automatically (no `tool-gate.ts` edits). The
  default mode is resolved per-session too (`defaultModeForEngine`), so an
  explicit `engine:"android"` defaults to `attached` (android is attach-only)
  even on a chromium-default server. An unimplemented engine is refused with a
  structured `{ ok:false, code:"unknown-engine", implementedEngines }` envelope —
  validated in the handler (not only via Zod) so the direct/in-process SDK path is
  covered too, never a silent fallback to chromium. `open_session` and
  `list_sessions` now report each session's `engine`; the SDK `OpenSessionArgs` /
  `OpenSessionResultData` / `ListSessionsRow` carry it. `browxai serve --socket`
  now also honours `--engine` / `BROWX_ENGINE` for its server default (it
  previously ignored them). A mixed-engine keystone proves a chromium + firefox
  session running side by side in one server with a per-session deep-tool gate.

## v0.8.0 — 2026-06-16 — Multi-engine: Firefox + WebKit + Android engines + BROWX_ENGINE selection

### Added

- **Operator engine selection — `BROWX_ENGINE` env var + `--engine <kind>` CLI
  flag.** The multi-engine machinery (the `BrowserEngine` port + the
  chromium/firefox/webkit/android adapters) was fully wired but **unreachable
  when running the MCP server**: `StartOptions.browserType` was only set
  programmatically (tests via `createServer({browserType})`), and the real entry
  point (`src/cli.ts` → `createServer`) never populated it. This closes the last
  mile. `BROWX_ENGINE=<kind>` or `--engine <kind>` picks the engine the server
  runs on, resolved through one pure function (`resolveEngineSelection`,
  `src/engine/select.ts`) with precedence **`--engine` flag > `BROWX_ENGINE` env
  > default `chromium`**. The value is validated against `IMPLEMENTED_ENGINES`
  (`chromium, firefox, webkit, android`); an unknown value (e.g. `safari`) exits
  with a **structured** message listing the valid engines and pointing at RFC
  0002 for Safari status — never a stack trace, never a silent fallback. Default
  stays chromium, so behavior is **byte-identical** for anyone not setting the
  var. It composes with the existing per-engine sub-selectors:
  `BROWX_ENGINE=firefox` + `BROWX_FIREFOX_CHANNEL=moz-firefox` (the experimental
  BiDi channel), and `BROWX_ENGINE=android` + `BROWX_ANDROID_SERIAL=<serial>`
  (device disambiguation). `BROWX_ENGINE=android` **implies attach-mode** (the
  server defaults android to `mode:"attached"`, endpoint discovered over adb — no
  `BROWX_ATTACH_CDP`). `browxai doctor` now reports the **selected** engine
  (resolved the same way) and points at that engine's availability row (binary
  present / device reachable), instead of a hardcoded `chromium`. This makes
  multi-engine real for operators, not just internally wired.

- **Android is a real fourth engine (`browserType:"android"`) — real
  Chrome-on-Android attached over adb + CDP.** The surviving full-fidelity
  real-profile BYOB lane: an `AndroidCdpAdapter`
  (`src/engine/adapters/android-cdp.ts`) attaches to the user's **real** Chrome
  on a USB-connected device with `chromium.connectOverCDP(<ws-from-adb-forwarded-socket>)`.
  We use **`connectOverCDP`, not Playwright's `_android` device API** — it returns
  the exact `Browser`/`CDPSession` the desktop BYOB path already wires, so the
  session model, the snapshot/network substrates, and teardown all work unchanged
  (the most existing-code reuse). The attach path is the adb plumbing
  (`src/engine/adapters/adb.ts`): list/parse devices, select the ready one
  (`BROWX_ANDROID_SERIAL` disambiguates several), `adb forward tcp:<port>
  localabstract:chrome_devtools_remote`, `GET /json/version` →
  `webSocketDebuggerUrl`, then `connectOverCDP` — with `forward --remove` cleanup
  on close and on any post-forward failure (no leaked forwards). **The standout:
  Android Chrome speaks FULL CDP, so `ANDROID_CAPABILITIES` declares `deep: true`**
  — unlike Firefox/WebKit, the existing `CdpSnapshotSubstrate` /
  `CdpNetworkSubstrate` serve it **verbatim** (selected by CDP presence, no new
  substrate), and the capability-based engine gate **auto-allows every tool,
  including the CDP-deep ones** (perf / coverage / heap / cpu / clock / CDP input /
  closed-shadow) with zero gate edits. Android is **attach-only**: managed /
  ephemeral launch returns a structured `android-launch-not-supported` (the user
  opens Chrome on their phone; the server defaults the android engine to
  `mode:"attached"`, endpoint discovered over adb — no `BROWX_ATTACH_CDP`). adb
  failures are structured, not crashes: `adb-missing`, `no-device` (names the
  on-device RSA-prompt / re-plug fix), `ambiguous-device`,
  `chrome-socket-unreachable`. **Chrome-136 finding:** the Chrome-136
  default-profile-attach block is desktop-`--remote-debugging-port`-only; Android
  publishes its DevTools endpoint on the OS `localabstract` socket gated by USB
  debugging, **not** that switch — so the block does NOT apply and the
  real-profile BYOB win survives on Android. A `browxai doctor` android check
  reports how far the adb + CDP chain reaches (informational — never fails
  doctor). A **device-gated keystone** (`test/keystone/android.keystone.test.ts`)
  attaches to a real device, asserts the engine tag, navigate → snapshot → find,
  AND a deep tool (`coverage_start`) running — the proof of `deep: true` — and
  **skips cleanly when no device is connected** (the same honest gate the
  Firefox/WebKit keystones use for their binaries). Chromium + Firefox + WebKit
  unit + keystone suites unchanged. See
  `docs/ai-context/architecture/engine-adapters.md` (the Android section + the
  per-engine matrix's Android column — every row `works`, including the deep
  rows).

- **`network_read` / `ws_read` / `network_body` (and the per-action network
  slice of every `ActionResult`) now run on Firefox and WebKit.** The network/WS
  tap + response-body fetch moved behind one `NetworkSubstrate` interface
  (hybrid): `CdpNetworkSubstrate` keeps the existing CDP `NetworkBuffer` /
  `WsBuffer` / `NetworkTap` / `fetchResponseBody` path on Chromium **verbatim**
  (byte-identical — the Chromium keystones + unit tests pass unchanged), and
  `PlaywrightNetworkSubstrate` drives `context.on('request'|'response'|...)` for
  HTTP, `page.on('websocket')` for WS frames, and a response-time body cache for
  `network_body` on Firefox/WebKit. Both produce the same `NetworkEntry` /
  `NetworkSummary` / `MutationEntry` / `WsFrame` shapes (same noise-fold, same
  secrets masking via the shared egress chokepoint), so every consumer above the
  seam is engine-blind. The substrate is selected by the engine's CDP capability
  (`networkSubstrateFor`, mirroring `snapshotSubstrateFor`), not an engine-name
  check, and captured once per session — the session-wide rings ARE the
  substrate's rings. The hybrid keeps Chromium on CDP on benchmark evidence
  (`scripts/bench-network-envelope.ts`): the per-action envelope measured CDP
  228.40 ms vs Playwright-event 228.45 ms (Δ 0.02 %, within noise), pure tap
  overhead 0.22 ms vs 0.32 ms — the event path adds no measurable hot-path cost,
  but there is no upside to swapping Chromium's byte-identical CDP path, so the
  event path is firefox/webkit-only. Off-Chromium fidelity tradeoffs are
  documented, not regressions: resourceType taxonomy is reconciled onto the CDP
  bucket names (`cdpTypeFromPlaywright`), timing is wall-clock, response bodies
  are captured at response time into a bounded LRU (no after-the-fact CDP fetch),
  and SSE degrades (no discrete Playwright event). `sw_intercept_fetch` stays
  CDP-gated off Chromium (Fetch.\* on the SW target has no Playwright-event
  equivalent). The Firefox keystone gains a `network_read` assertion on real
  Firefox (a real Script subresource record + a substrate-minted requestId) plus
  a `network_body` capability-gate check. See
  `docs/ai-context/architecture/engine-adapters.md` (the network substrate section
  + the updated per-engine matrix).

- **WebKit is a real third engine (`browserType:"webkit"`).** A
  `PlaywrightWebKitAdapter` (`src/engine/adapters/playwright-webkit.ts`) drives
  Playwright's bundled WebKit build — the WebKit-**engine** correctness lane,
  **not** Safari (a real-Safari surface stays a separate, tiered
  companion product, never a browxai engine adapter). It mirrors the Firefox
  adapter: managed (`launchPersistentContext`) + ephemeral (`launch` +
  `newContext`) launch shapes, and **no eager CDP session** — WebKit has no CDP
  at all (`newCDPSession` throws "CDP session is only available in Chromium"). The
  three session factories dispatch the webkit path; `webkit` joins
  `IMPLEMENTED_ENGINES`; `WEBKIT_CAPABILITIES` declares all nine cross-browser
  sub-interfaces + `deep: false`. Because the engine gate is **capability-based**
  (it keys on the `deep` capability, not an engine name), declaring `deep: false`
  **auto-refuses** the ~26 CDP-deep tools (perf / coverage / heap / CPU + network
  throttle / SW interception / extensions / pdf / live locale-timezone-UA / CDP
  input dispatch / closed-shadow pierce) on WebKit with the same structured
  `{error, hint, engine:"webkit"}` envelope Firefox uses — **with no
  `tool-gate.ts` change** (the open/closed-correct design: a new engine = a new
  adapter + a capability row, not a gate edit). Both substrates were already
  engine-agnostic, so WebKit gets `snapshot` / `find` / `navigate` / `click` /
  `fill` / `text_search` / `extract` / `set_of_marks` / `plan` for free via the
  page-side walker (selected by CDP-absence, not engine name), and
  `network_read` / `ws_read` / `network_body` + the action envelope's network
  slice via the Playwright-event substrate (selected the same way) — same as
  Firefox, with no substrate code change. WebKit BYOB is a structured
  `webkit-attach-not-supported` refusal (no CDP/BiDi attach client; Safari has not
  shipped BiDi as of June 2026). A real-WebKit keystone lane
  (`test/keystone/webkit.keystone.test.ts`, threaded via
  `createServer({browserType:"webkit"})`) proves a session opens + tags
  `engine:"webkit"`, drives the class-A surface (cookies / storageState /
  screenshot) and a `navigate → snapshot → find → fill → click` flow on real
  headless WebKit, and asserts structured-refusal for a sample of CDP-deep tools;
  it skips cleanly when the WebKit binary is absent. `browxai doctor` gains a
  WebKit-availability check. Chromium + Firefox stay byte-identical (the existing
  unit + keystone suites are unchanged except additive WebKit rows/columns). See
  `docs/ai-context/architecture/engine-adapters.md` (the WebKit engine section +
  the WebKit matrix column).

- **`snapshot` / `find` / `navigate` / `click` / `fill` (and `text_search` /
  `extract` / `set_of_marks` / `plan`) now run on Firefox.** The snapshot/a11y
  substrate moved behind one `SnapshotSubstrate` interface (hybrid):
  `CdpSnapshotSubstrate` keeps the existing CDP `Accessibility.getFullAXTree` +
  DOM-walk path on Chromium **verbatim** (byte-identical — the 71 Chromium
  keystones + 1663 unit tests pass unchanged), and `PlaywrightSnapshotSubstrate`
  drives a page-side ARIA/DOM walker over `frame.evaluate` on Firefox/WebKit. The
  walker mints the **same** content-hashed refs (stable across substrates and
  re-snapshots), so a `find` candidate's ref survives the next `snapshot`
  regardless of engine. The substrate is selected by the engine's CDP capability
  (`snapshotSubstrateFor`), not an engine-name check, and captured once per
  session so the hot snapshot/find path is a direct delegate (no per-call
  allocation; the dispatch hop is sub-nanosecond, ~7 orders of magnitude below
  the CDP/DOM-walk roundtrip it wraps). The action window builds its pre/post
  `snapshotDelta` from the substrate and detects navigation via the cross-browser
  `page.on('framenavigated')`, so `navigate` / `click` / `fill` produce a real
  `ActionResult` envelope on Firefox (the **network slice is empty** there until
  the Playwright-event network tap lands). The walker was chosen over
  `locator.ariaSnapshot()` on benchmark evidence: ariaSnapshot carries no test
  attributes (0 testId nodes vs the walker's 9 on a testid-tagged fixture, 0/5 vs
  4/5 find targets, ~10× slower). `shadow_trees` (closed-shadow piercing) stays
  CDP-gated on Firefox — no off-Chromium protocol reaches closed shadow roots.
  The Firefox keystone gains a `navigate → snapshot → find → fill → click` flow
  on real Firefox proving stable refs + a ranked target + acted-on effect. See
  `docs/ai-context/architecture/engine-adapters.md` (substrate section + the
  updated per-engine matrix).

- **Firefox is a real second engine (`browserType:"firefox"`).** A
  `PlaywrightFirefoxAdapter` over Playwright's bundled Juggler Firefox lands
  behind the `BrowserEngine` port — the proof the engine port generalizes to a
  second engine. Managed + incognito Firefox sessions launch real Firefox; the
  seam tags each session `engine:"firefox"` (surfaced by `list_sessions`).
  Firefox declares the nine cross-browser sub-interfaces but **no `deep` (CDP)
  escape hatch**, so the ~19 CDP-hard tools (perf / coverage / heap / CPU+
  network throttle / SW-fetch interception / extensions / pdf / live
  locale·timezone·UA / CDP touch+wheel) **structured-refuse on Firefox** with a
  hint naming the engine and the per-engine matrix — the same refusal-with-hint
  pattern `pdf_save`-on-BYOB uses, never an opaque mid-call crash. Three tools
  were re-classified empirically (measured against the installed Playwright):
  `pdf_save` gates with a Firefox-specific hint (`page.pdf()` is
  Headless-Chromium-only), `network_emulate` gates `refuse-pending` (spec'd over
  BiDi, unimplemented), and `set_user_agent` gates with a hint pointing at
  context-creation UA (Playwright has no live UA setter off Chromium). Firefox
  BYOB-attach surfaces a structured `firefox-attach-not-supported` error per RFC
  D3 (Firefox attach is a glass-box BiDi launch, not CDP-attach; the
  `BROWX_ATTACH_BIDI` name is reserved). The experimental stock-Firefox
  `moz-firefox` WebDriver-BiDi channel rides behind `BROWX_FIREFOX_CHANNEL`
  (un-gated by the keystone; the bundled-Juggler lane is the tested one).
  `browxai doctor` gains a Firefox-availability check. A real-Firefox keystone
  lane (`test/keystone/firefox.keystone.test.ts`, threaded via
  `createServer({browserType:"firefox"})`) exercises the CDP-free class-A
  surface (cookies / storageState / screenshot) and asserts the structured
  refusal for a sample of CDP-deep tools. The Chromium unit + keystone suites
  are unchanged. The CDP-fed action/snapshot/network envelope substrate moves
  onto Playwright-portable mechanisms in a later phase, un-gating the rest of
  the class-A surface on Firefox. See
  `docs/ai-context/architecture/engine-adapters.md` (Firefox section + the
  per-engine capability matrix).

- **`BrowserEngine` engine-adapter seam (zero behavior change).** A driver
  port under `src/engine/` decouples the session layer from Chromium: an
  `EngineKind` (`chromium` | `firefox` | `webkit`), a capability-segregated
  `BrowserEngine` port, a `PlaywrightChromiumAdapter` that wraps today's
  Chromium/CDP launch verbatim, and a per-engine capability declaration that
  composes with the existing per-tool capability system. `BrowserSession.cdp()`
  becomes optional — present and fully functional on Chromium (the only engine
  wired today), routed through `requireCdp()` for consumers that need the raw
  handle. A `browserType` option threads (default `chromium`) through the three
  session factories and the server; firefox/webkit are accepted by the type but
  rejected at the launch path with a clear `engine-not-yet-supported` error
  rather than a silent fallback. `browxai doctor` reports the active engine, and
  `list_sessions` surfaces each session's engine. Chromium declares every
  sub-interface and the CDP escape hatch, so nothing is newly gated and all
  existing tests pass unchanged. See
  `docs/ai-context/architecture/engine-adapters.md`.

- **Docs: `docs/agent-guidance.md` + per-tool examples + agent callouts.**
  New agent-facing "reach for this, not that" guidance page (published as
  `guides/agent-guidance` on the website, linked from the sidebar and
  `llms.txt`) covering the recurring footguns: `eval_js` vs the curated
  surface, scoped reads vs full snapshot dumps, ActionResult-first
  verification, screenshot context budgets, `flake_check` before
  transcribing a flow, BYOB override residue, and capability minimalism.
  `docs/tool-reference.md` gains a realistic example call + result shape
  per tool entry (family-canonical where a family shares the pattern) and
  inline "for agents" callouts next to the tempting APIs (`eval_js`,
  `snapshot`, the action `mode` knob, the BYOB emulation caveat); the
  `choose_option` heading now shows the real `ref?|selector?|named?`
  target shape. Website: sidebar group spacing aligned to the shared
  family spec, `llms.txt` page blurbs rewritten to be decision-useful
  with a distilled `## Guidance` section, and the authored pages' code
  examples corrected to the exact tool schemas (`find` candidates,
  `fill_form` field targets, schema-driven `extract`, `act_and_sample`).
- **`browxai doctor` plugins section.** Doctor now inspects the plugin
  runtime's declarative surface and reports ✓/✗/− per check with a
  one-line fix each: `plugins.json` present/parseable (absent is an
  informational `−`, not a failure), declared-but-not-installed drift
  (`browxai plugin sync`), orphan installs in `plugins/node_modules/`
  (`browxai plugin remove <name>` or declare it), lock health (missing
  `plugins-lock.json`, `contentSha256` mismatch vs the installed
  package — fail-closed, audit before re-pinning — and stale pins for
  undeclared plugins), and per-plugin manifest sanity mirroring the
  runtime's resolution stages without executing any plugin code:
  `apiVersion` vs the runtime contract, namespace validity +
  uniqueness, declared capabilities ⊆ the operator-enabled set (the
  missing capability is named in the fix hint), and `dependsOn`
  resolvable + acyclic. Any plugins `✗` fails doctor (exit 1);
  informational `−` rows do not.
- **First-party plugin wiring + reference docs.** New
  `docs/plugins-first-party.md` (published as `plugins/first-party` on
  the website) documenting every tool of the four `@browxai/plugin-*`
  packages — args, return shapes, the `<adapter>-not-loaded` envelopes,
  the `eval`+`canvas` capability rationale, and a `canvas_query` usage
  walkthrough. `docs/plugins.md` gains a complete `plugins.json`
  example, the dev-loop (`file:`) vs published-package install flows,
  and the `sync` + lock-pin flow. Per-plugin package hygiene: README
  for the example plugin, `keywords`/`repository`/`homepage`/`bugs`
  metadata on all four plugin manifests, and the canvas adapters'
  advisory `browxaiVersion` corrected to `^0.7.0` (the `canvas`
  capability ships with the v0.7.0 host). The `canvas_query` MCP tool
  description no longer carries a dangling pre-release sentence and now
  points at the adapter reference.
- **CLI `--version` / `-v` and `--help` / `-h` flags.** `browxai
  --version` prints the package version (the SECURITY.md reporting
  instructions already referenced it); `browxai --help` prints the full
  sub-command usage text. Both exit 0; unknown subcommands still exit 2
  and now point at `--help`.
- **Tooling baseline + OIDC release pipeline.** ESLint flat config,
  Prettier, depcheck, `.editorconfig`, `.npmignore`,
  `.npmrc`, repo `.githooks/` (commit-msg + pre-commit), Dependabot config
  with allowlisted auto-merge, `quality.yml` CI workflow (lint,
  format-check, depcheck, prod audit, license allowlist, bespoke pnpm
  lockfile lint, secret scan, zizmor, package-contents audit; typecheck +
  tests run in `ci.yml`), and an OIDC-trusted-publisher
  `release.yml` workflow plus a package-contents audit script.
- **Public-flip governance docs.** Top-level `CODE_OF_CONDUCT.md`,
  `CONTRIBUTING.md`, `MAINTAINERS.md`, `RELEASING.md`, `SECURITY.md`,
  `THIRD_PARTY_NOTICES.md`; per-plugin MIT `LICENSE` files; supporting
  governance docs (`plugin-governance.md`, `public-flip-checklist.md`,
  `security-best-practices-for-adopters.md`).
- **`AGENTS.md` + ai-context + multi-harness pointers.** Root `AGENTS.md`
  operating rules; cross-harness `.agents/skills/` source of truth with
  eight expert-agent definitions mirrored into `.claude/agents/` and
  `.codex/agents/`; `docs/ai-context/` tree covering architecture,
  agent-process, page-side-functions, plugin-runtime, recorder-and-replay,
  release-process, investigations, and adopter reports.

### Changed

- **npm scope rename: `@kalebtec/browxai-*` → `@browxai/*`.** All
  first-party scoped packages move to the registered `@browxai` npm org
  and drop the redundant product prefix:
  `@kalebtec/browxai-plugin-example` → `@browxai/plugin-example`,
  `@kalebtec/browxai-plugin-figma` → `@browxai/plugin-figma`,
  `@kalebtec/browxai-plugin-tldraw` → `@browxai/plugin-tldraw`,
  `@kalebtec/browxai-plugin-excalidraw` → `@browxai/plugin-excalidraw`.
  The bare `browxai` host package name is unchanged. The first-party
  trust heuristic now matches `@browxai/*`; the `kalebtec` trust tier
  identifier itself is unchanged. None of the old names were ever
  published to npm.
- The published docs-site surface (Astro + Starlight in `website/`,
  synced from an allowlist of `docs/*.md`) excludes `ai-context/**` and
  `rfcs/**` — internal docs stay in-repo without leaking into the
  published site.

### Added (plugin runtime)

- **`browxaiVersion` advisory warning.** The manifest docs always said a
  host/plugin version mismatch "only warns" — now it actually does: at
  resolve time the runtime compares the plugin's advisory
  `browxaiVersion` range against the host version and logs a warning on
  mismatch (the plugin still loads; the field never rejects). The
  example plugin's dead `^0.5.0` range is corrected to `^0.7.0`, as is
  the manifest example in `docs/plugin-authoring.md`.

### Changed (plugin CLI)

- **`browxai plugin` falls back to npm.** `install` / `remove` /
  `upgrade` / `sync` shelled out to `pnpm` unconditionally and died with
  a bare spawn ENOENT for adopters who installed browxai with npm. The
  CLI now probes for an available package manager (`pnpm` preferred,
  `npm` fallback, with the operation verbs mapped per manager) and, when
  neither is on PATH, exits with an actionable error naming the
  requirement.

### Changed (CI)

- **depcheck actually runs in CI.** The changelog claimed it; now the
  `quality.yml` lint job runs `pnpm run depcheck` (with the depcheck rc
  keys corrected to the names the CLI reads). The unused `lockfile-lint`
  devDependency it flagged is removed — the bespoke
  `scripts/lockfile-lint.mjs` replaced that package long ago because
  upstream cannot parse `pnpm-lock.yaml`.

- **zizmor now gates.** The workflow audit in `quality.yml` ran with
  `continue-on-error: true` while pre-existing high-severity findings
  were open; those are fixed (the remaining low findings — undocumented
  permissions, missing concurrency limits, version comments that didn't
  match their pinned action SHAs — were closed in this pass), so the job
  now fails the build on any low-or-above finding. zizmor is pinned
  (1.16.3) and runs without the Advanced-Security SARIF upload, with
  inline PR annotations instead.

### Fixed

- **`browxai serve --socket` forwards tool arguments again.** The socket
  transport re-registered every tool with an empty input schema, so the MCP
  layer stripped all arguments before the handler ran — `navigate` reached its
  handler with no `url` and hung the whole call (~207s, never resolving). The
  per-connection handler now routes raw `CallTool` arguments straight to the
  in-process handler map via the low-level `Server.setRequestHandler`,
  identical to the stdio path, so navigate-over-socket completes in ~560ms. A
  regression test (`test/sdk/socket.test.ts`) asserts a forwarded argument
  survives the round-trip.
- **Plugin publishing actually works under OIDC trusted publishing.**
  `release.yml`'s `publish-plugins` job used `pnpm -r publish`, but pnpm
  9's registry client cannot mint OIDC trusted-publishing tokens (that
  needs npm ≥ 11.5.1 or pnpm ≥ 10.13) and no `NPM_TOKEN` exists by
  design — every plugin publish would have failed. The job now loops
  over `packages/plugins/*` and runs `npm publish --provenance` with the
  upgraded npm CLI, with a registry existence check first so versions
  already published by an earlier tag are skipped instead of failing the
  release. The `publish` job also restores the executable bit on
  `dist/cli.js` after the artifact download (upload/download-artifact
  drops unix mode bits), so the published bin stays executable.
- **`pnpm audit --prod` is clean.** Five moderate advisories reached the
  production tree through `@modelcontextprotocol/sdk@1.29.0` (4× `hono`
  < 4.12.21, 1× `qs` ≤ 6.15.1); the SDK is already at its latest
  release, so root `pnpm.overrides` now force `hono >= 4.12.21` and
  `qs >= 6.15.2`. Drop the overrides once the SDK ships patched ranges.
- **`THIRD_PARTY_NOTICES.md` is real.** The file shipped in the npm
  tarball was a placeholder stub; it now carries the actual notices:
  per-package sections for the host and the plugin packages, license +
  copyright + upstream link for each direct production dependency, the
  CI license-allowlist gate, the SBOM pointer, and the Chromium-download
  licensing note. `pnpm licenses:notices` now prints the raw inventory
  to stdout instead of overwriting the curated file.
- **Internal artifact references swept from public-facing surfaces.**
  Internal work-item and baseline-document citations are removed from MCP tool
  descriptions, workflow and CODEOWNERS/Dependabot comments, `AGENTS.md`, and
  the public docs — the actual reasons are now stated inline instead.
  Historical CHANGELOG entries and the unpublished `docs/ai-context/` layer are
  unchanged.
- **MCP handshake version drift.** The server's exported `VERSION` (sent
  in the MCP handshake and used by the SDK client identities) was a
  hand-maintained `"0.1.0"` literal while the package shipped 0.7.0. It
  is now derived from `package.json#version` at module load
  (`src/util/version.ts`), so the constant cannot drift again; a unit
  test gates against reintroducing a literal.

## v0.7.0 — 2026-06-08 — Canvas substrate + canvas plugins + perf optimization module

At the time, v0.7.0 was planned as the final v0.x release before v1.0.

### Added

- **First-party canvas-app adapter plugins.** Three Kalebtec plugins
  demonstrating that the plugin runtime + the canvas substrate compose
  into a real ecosystem story. Each declares capabilities `eval` +
  `canvas`, routes every tool through `api.callTool("eval_js", {expr})`,
  and returns a structured `code:"<adapter>-not-loaded"` envelope when
  the host app isn't on the page. Resolved via
  `canvas_query({adapter, op, args})` from the canvas-substrate
  dispatcher.
  - **`@kalebtec/browxai-plugin-figma`** — namespace `figma`; surfaces
    `figma.get_selection`, `figma.get_viewport`, `figma.select_node`,
    `figma.move_node`, `figma.create_rectangle` over the page-side
    `figma.*` global (selection, viewport, node mutate, rectangle
    create).
  - **`@kalebtec/browxai-plugin-tldraw`** — namespace `tldraw`;
    surfaces `tldraw.get_selected_shapes`, `tldraw.get_viewport`,
    `tldraw.create_shape`, `tldraw.delete_shape`, `tldraw.select_shapes`
    over Tldraw's `window.editor` global.
  - **`@kalebtec/browxai-plugin-excalidraw`** — namespace `excalidraw`;
    surfaces `excalidraw.get_scene_state`, `excalidraw.get_viewport`,
    `excalidraw.add_element`, `excalidraw.delete_element`,
    `excalidraw.set_scroll` over the host-page `window.excalidrawAPI`
    ref.

- **Canvas-app automation core.** Five MCP tools + a pure-RGBA diff under
  the new off-by-default `canvas` capability — the generic,
  app-agnostic substrate for driving canvas-based editors (Figma, Tldraw,
  Excalidraw, video editors, drawing apps). The capability is loud-warned
  at boot in the same posture class as `eval` / `network-body` /
  `secrets` / `extensions` / `device-emulation` / `diagnostics`.
  - **`canvas_capture({ ref?, selector?, format, session? })`** — extract
    framebuffer or 2D ImageData from a `<canvas>` element. Three formats:
    `png` (`toDataURL` — handoff to host-agent multimodal vision),
    `2d-imagedata` (`getImageData` RGBA bytes, top-left origin),
    `webgl-framebuffer` (`gl.readPixels` RGBA, flipped to top-left to
    match imagedata convention). Bounded at 16384×16384 px (refuses
    larger with a structured `too-large` error); tainted canvases
    refuse cleanly; WebGL requests `preserveDrawingBuffer:true` on
    context acquisition (cannot undo a prior context's choice).
    Capability `canvas` (+ `read`).
  - **`canvas_diff({ beforeBase64, afterBase64, width?, height?, region?, inputFormat?, session? })`** —
    pure pixel/region delta over two RGBA captures. → `{ ok,
    changedPixelCount, changedBytes, percentageChanged,
    bboxOfChanges:{x,y,w,h}|null, warnings[] }`. `bboxOfChanges` is the
    tight bounding box of the changed area; over-flow regions clamp to
    image bounds. PNG-format inputs (`inputFormat:"png"`) byte-compare
    only this cycle (PNG-decoded pixel diff is a follow-up); a warning
    surfaces so callers know to recapture as `2d-imagedata` for bbox
    math. Capability `read` (pure math; no canvas-pixel touch of its
    own).
  - **`gesture_chain({ steps, session? })`** — multi-step pointer
    program (`down` / `move` / `up` / `wait` / `wheel`). Custom paint
    strokes, lasso paths, signature widgets, hand-drawn gestures the
    canned `drag` / `gesture_swipe` family doesn't cover. Bounded:
    200 steps max, `move` floored at 5 ms per step, `wait` clamped at
    5000 ms per step. `pointerId` accepted on input but routes through
    Playwright's single-mouse pipeline (multi-pointer fan-out is a
    future extension — for multi-touch today use `touch_*` /
    `gesture_pinch`). Capability `canvas` (+ `action`).
  - **`canvas_world_to_screen({ worldX, worldY, ref?, selector?, transform?, session? })`** +
    inverse **`canvas_screen_to_world({ screenX, screenY, … })`** —
    affine coord-space translation, two modes: **explicit** (caller
    passes `transform: {scale, panX, panY, originX?, originY?}` — pure
    math `screenX = (worldX + panX) * scale + originX`); **discovery**
    (omit `transform` — page-side probe walks common app-side globals:
    `app.viewport.zoom`+`app.viewport.center` (Figma/Excalidraw shape),
    `app.scale`+`app.offset` (Tldraw shape), `app.transform.matrix`
    (generic 6-element affine)). Discovery success surfaces
    `transformDiscovered` + `adapterHint` + a HEURISTIC warning;
    discovery failure returns `{ ok:false, error:"no transform
    discoverable — pass \`transform\` explicitly OR use a canvas-app
    adapter plugin", code:"no-transform" }`. Round-trips with the
    inverse to within fp precision under the same explicit transform.
    Capability `canvas` (+ `read`).
  - **`canvas_query({ adapter, op, args?, session? })`** — dispatcher
    routing to a canvas-app adapter plugin's handler. Looks up
    `<adapter>.<op>` in the live plugin tool registry and forwards
    `args` (with `session` passed through). When no plugin matches:
    `{ ok:false, error:"no canvas adapter registered for <adapter>;
    install @kalebtec/browxai-plugin-<adapter> or pass a registered
    adapter namespace", code:"no-adapter", requestedAdapter,
    requestedOp }`. The inner plugin tool's own capability is enforced
    via the plugin call-graph gate. This release ships the dispatcher
    only — the first canvas-app adapter plugins ship as the companion
    canvas-adapter family below. Capability `canvas` (+ the inner
    tool's own capability).
  - **BYO-vision pattern** — `docs/tool-reference.md` documents the
    composition loop: `canvas_capture({format:"png"})` → host-agent's
    own multimodal vision call → `gesture_chain` / `mouse_*`. browxai
    does NOT bundle OCR or a hosted vision API by design (owner
    direction 2026-05-30); the BYO posture preserves browxai's
    substrate-pure / RC-independent property and keeps the modality
    dimension the host agent's choice.

### Added — Perf optimization module

Promotes browxai's perf surface from *measurement* (the v0.2.0 `perf_start`
/ `perf_stop` / `perf_insights` trio that produces raw chromium traces) to
*actionable* — an agent can run a structured audit and receive remediation
recommendations, not just trace blobs. Five new MCP tools (the companion
`overflow_detect` perf-surface tool shipped in v0.6.0).

- **`perf_audit({categories?, durationMs?, format?, session?})`** — the
  headline tool. Records a CDP trace + JS/CSS precise coverage + network
  response metadata for `durationMs` (default 5000, max 30000), then runs
  8 pluggable category analysers against the assembled context and
  composes a report. Categories (default = all): `render-blocking`
  (resources blocking first paint), `unused-code` (scripts/stylesheets
  with <30% usage), `oversize-images` (>500KB), `layout-thrashing` (>5
  forced sync layouts in window), `long-tasks` (>50ms main-thread
  blockers), `leak-suspects` (>10% retainer growth — consumes
  `memory_diff` data when passed on the context), `cache-opportunities`
  (static assets with missing/short Cache-Control), `font-loading` (fonts
  loaded >200ms after document start). Output: `{summary:{score,
  topIssues}, byCategory:{[cat]:{issues[], remediations[]}},
  evidence:{tracePath, coveragePath?}, durationMs, categoriesRun,
  warnings}`. `format:"summary"` (default) caps each category to 3 issues
  + 3 remediations AND enforces a 2000-token body budget — over-budget
  low/medium severity entries are dropped + a `warnings[]` entry surfaces
  it. `format:"full"` is unbounded. Score = `100 − sum(severity-weight ×
  issue-count)` floored at 0 (high=10, medium=4, low=1). Evidence files
  (workspace-rooted): trace under `<workspace>/perf/<sessionId>-audit-<ts>.json`
  + coverage JSON alongside; both load in DevTools' Performance / Coverage
  panels. Category set is internally pluggable — adding a category =
  adding a registry entry in `src/page/perf-audit.ts`; the public surface
  doesn't change. Capability `read` (non-mutating observation).
- **`coverage_start({session?})` / `coverage_stop({session?})`** —
  precise JS + CSS coverage tracking. Wraps CDP
  `Profiler.startPreciseCoverage` (per-script byte-level use counts) +
  `CSS.startRuleUsageTracking` (per-stylesheet rule-level use counts) in
  lockstep. `coverage_stop` returns `{jsCoverage:[{url, totalBytes,
  usedBytes, usagePercent, deadRanges?}], cssCoverage:[{url, totalBytes,
  usedBytes, usedRules, totalRules, usagePercent, deadRules?}],
  durationMs}`. JS coverage follows DevTools' Coverage panel semantics: a
  function with a `count:0` root range is fully dead; `count:1` root with
  `count:0` sub-blocks = dead conditional branches. `usagePercent < 30`
  is the audit's `unused-code` floor. Idempotent restart on
  `coverage_start`; `coverage_stop` is safe to call when no tracker is
  running (`notRunning:true`). `coverage_start` is `action` (mutates
  target state); `coverage_stop` is `read` (pure parse + compose past the
  CDP fetch). `perf_audit` calls both internally — use directly for raw
  reports or longer windows than the audit's 5s default.
- **`layout_thrash_trace({durationMs?, session?})`** — focused CDP trace
  just for forced synchronous layouts + LayoutShift + Recalc Style
  events, aggregated by originating call-stack. Returns
  `{forcedLayoutsCount, layoutShiftsCount, eventsByOrigin:[{originatingStack,
  count, totalDurationMs}], tracePath, durationMs}`. `originatingStack`
  reads from the trace's `stackTrace` field on each event (chromium
  populates it when DevTools is attached); `"<anonymous>"` when no stack
  is available. `tracePath` is workspace-rooted under
  `<workspace>/perf/<sessionId>-layout-thrash-<ts>.json` — loadable in
  DevTools' Performance panel. Capped at top 50 origins. `durationMs`
  default 5000, max 30000. Capability `read`.
- **`memory_diff({beforePath, afterPath, session?})`** — pure-function
  consumer of two `.heapsnapshot` files (the format `heap_snapshot` writes
  / DevTools exports). No browser interaction. Groups nodes by
  `${type}:${name}`, sums `self_size` per group, reports per-group
  deltas. Returns `{retainerGrowth:[{node, type, sizeBefore, sizeAfter,
  deltaBytes, deltaPercent}], summary:{totalGrowth,
  top3Growers:[...]}}`. Groups whose `|deltaBytes| < 1024` are dropped
  (sub-KB noise filter). `deltaPercent` is a number or the string
  `"+inf"` when `sizeBefore:0`. Sorted by `deltaBytes` desc, capped at
  100 rows. Both paths are workspace-rooted; rejected on escape.
  Capability `read`. Pairs with `heap_snapshot` (snapshot before suspect
  interaction → drive the action → snapshot after → `memory_diff`).

## v0.6.0 — 2026-06-08 — Plugin runtime + overflow_detect + click auto-recovery

### Fixed

- **`click` auto-recovers via `force:true` when actionability check times out.**
  The v0.5.1 `force:true` opt-in still required adopters to know about + opt
  into the option. Adopter retest 2026-06-08 confirmed the busy-SPA click
  was still timing out at the deadline even though the click event was
  firing each time. The actionability check (visibility / stability /
  receives-events / hit-test) thrashes forever on perpetually-busy SPAs
  (rAF loops + WS keepalives + frequent re-renders) even though the element
  IS clickable. Fix: when the standard click rejects with an
  actionability-shaped error, automatically retry once with `force:true`
  and surface a `warnings[]` entry naming the recovery. Budgeting: the
  first attempt gets ~70% of the deadline, the recovery gets ~30% (floored
  at 500ms each). Explicit `force:true` from the caller still skips the
  strategy entirely. New `ElementProbe.warnings` field carries body-side
  warnings through to the result envelope.

### Added

- **`overflow_detect` — page-layout overflow diagnosis primitive.**
  The silent UI-breakage tool: clipped buttons, ellipsis-truncated labels,
  horizontal-scrollbar-on-mobile bugs. Walks the DOM and reports one
  finding per offending element across four detector types — `layout`
  (`overflow:auto|scroll` with content overrun: scrollbar present but
  content overflows), `clipped` (`overflow:hidden|clip` with content
  overrun: invisible content with no scrollbar to recover, the high-value
  finding), `text-ellipsis` (`text-overflow:ellipsis` with content overrun:
  evidence carries `visibleText` heuristic + `fullText` truth), and a
  singleton `viewport-horizontal` (`documentElement.scrollWidth >
  clientWidth`: the body horizontal-scrollbar mobile bug, evidence carries
  overrun amount + the widest overrunning descendant when cheaply
  identifiable). `scope:"document"` (default) walks every element;
  `scope:"viewport"` skips elements fully off-screen. `types:[...]`
  filters detectors. `limit` caps findings (default 50, max 500). Walk
  bounded at 10000 elements; a cap-hit surfaces a `warnings[]` entry
  suggesting `scope:viewport` for a narrower pass. Selector synthesis
  prefers `[data-testid]`, falls through to `[role][aria-label]`,
  nth-of-type CSS path (≤5 levels), then `tag.classes` (≤3); capped at
  200 chars. Typical use: post-render layout sanity sweep, mobile
  responsive checks, "the button I clicked got truncated" diagnosis.
  Read-only (capability `read`).

### Added — Plugin runtime

The v1 plugin runtime foundations: external packages register
namespaced tools on the MCP + SDK surface. In-process JS modules
only (v1); lifecycle resolved-once-at-server-start; tool
registration globally namespaced (`<namespace>.<tool>` — plugins
cannot override or wrap core tools).

- **Manifest contract** — `package.json#browxai` field carrying
  `{apiVersion, namespace, register, capabilities, dependsOn, trust, browxaiVersion}`.
  Zod-validated; reserved-namespace enforcement; semver-compatible
  apiVersion gating against the host runtime version
  (`RUNTIME_API_VERSION = 1.0.0`).
- **Runtime core** (`src/plugin/runtime.ts`) — manifest resolver,
  dep-graph builder with Tarjan-SCC cycle detection (cycles abort
  startup loudly, naming every plugin in every cycle), topo-sort
  load order, namespace uniqueness check, capability-subset check,
  per-plugin `register(api)` invocation, runtime call-graph
  enforcement via `api.callTool` (a plugin may call core tools +
  its own tools + tools owned by plugins in its transitively-
  declared `dependsOn` set — anything else returns the structured
  `{ok:false, code:"plugin-call-graph-violation"}` error).
- **`browxai plugin` CLI** — `install <pkg>` / `remove <pkg>` /
  `list` / `info <pkg>` / `upgrade [<pkg>]` / `sync`. Shells out to
  `pnpm` against `<workspace>/plugins/`; writes the
  declarative `plugins.json` + the reproducibility pin
  `plugins-lock.json` (version + content sha256). Every command
  emits a "Server restart required" notice.
- **MCP tools** — `plugins_list` (every declared plugin's load
  status) and `plugins_info` (full manifest + tool registry dump).
  Both `read`-gated.
- **Config integration** — `set_config({plugins})` persists a
  plugin set into `config.json` (unioned with `plugins.json` at
  load time); `get_config({scope:"resolved"}).plugins` reports the
  LIVE enabled set plus the `pluginsPendingRestart` flag (same
  posture as `capabilitiesPendingRestart`).
- **SDK type-gen seam** — `client.plugins.<namespace>.<tool>(args)`
  proxy-based caller; `BrowxaiClientWithPlugins<Schema>` type
  helper composes plugin-shipped `schema.d.ts` overlays into the
  consumer's typed client.
- **Reference plugin** — `@kalebtec/browxai-plugin-example` at
  `packages/plugins/example/`. Three trivial tools (`example.echo`,
  `example.add`, `example.now`) exercising every primitive of the
  v1 contract; vitest unit suite; ships a typed `schema.d.ts` for
  SDK consumers. Used as the plugin-runtime keystone fodder.
- **Author guide** — `docs/plugin-authoring.md` (manifest fields,
  capability rules, dep declarations, call-graph enforcement, trust
  tiers, local-dev workflow, npm publishing, typed SDK seam) and
  `docs/plugins.md` (operator-facing marketplace index).
- **pnpm workspaces** — `pnpm-workspace.yaml` declares
  `packages/*` + `packages/plugins/*` so the reference plugin
  builds in the same `pnpm install` cycle as the host.

Plugin lifecycle mirrors capability lifecycle: changes take effect
on next server restart, never mid-session. The v0.7.0 canvas plugins
and the diagnostics-report plugin follow-up are the first real
consumers of this foundation.

## v0.5.1 — 2026-06-08 — Adopter-report fixes

### Fixed

- **`sessionWedged` false positive on perpetually-busy SPAs.**
  Adopter report 2026-06-08: 3 consecutive `click` timeouts against a heavy
  Vite SPA (SignalR keepalive WS + rAF loops + library-search re-renders)
  latched `sessionWedged: true` and forced a session discard — but
  `eval_js` immediately after proved the page was fully responsive. The
  wedge tracker was conflating "action-shaped timeouts" (Playwright
  actionability + probe stuck on a busy SPA) with "the session itself is
  wedged". Fix: before stamping `sessionWedged: true`, run a 1-second
  `page.evaluate(() => 1)` liveness probe; if the page answers, clear the
  streak rather than declaring the session dead. Real wedges (CDP frozen)
  still trip — only the false-positive shape is filtered.

- **Post-action probe could consume the whole click deadline on busy SPAs.**
  Same adopter report. The post-action `probe()` runs multiple
  `loc.evaluate()` calls — each defaults to Playwright's 30s timeout. On
  SPAs where re-renders constantly re-attach the element handle, a probe
  evaluate can hang far longer than makes sense for a read-only check,
  consuming the whole action deadline and surfacing as a "click timeout"
  even though the click already fired. Fix: bound every probe-side
  `loc.evaluate()` (and the matching `preProbe` call + `inputValue`) to
  1500 ms each; on timeout the `.catch()` returns the fallback so the
  probe degrades to partial data instead of failing the whole action.

- **Diagnostics JSONL is now KEPT across `close_session` / `close_sessions`.**
  Same adopter report. The v0.5.1 diagnostics builder wired per-session
  removal of the diagnostics directory on close. But `close_session` IS the
  wedge-recovery path — notes filed right before a (real OR falsely-flagged)
  wedge were exactly the most valuable feedback the curator gets, and they
  were being deleted at the worst possible moment. Fix: stop deleting on
  close; retention sweep (default 30 days, configurable via
  `BROWX_DIAGNOSTICS_RETENTION_DAYS`) handles long-term cleanup. Per-session
  removal was the wrong scope.

- **`idb_put` now surfaces a structured warning when `value` arrives as a JSON-encoded string.**
  Adopter saw `idb_put({value:{hello:'world',…}})` write a JSON STRING to
  IDB rather than the structured object. Through the curated handler path
  (keystone-tested), objects round-trip as objects. The observed shape
  happens when an MCP client double-encodes complex args — `value` reaches
  the server as `'{"hello":"world"}'` (a string). The page-side code
  faithfully stores a string. Fix: at the handler, detect when `value` is
  a string that JSON-parses to an object/array and surface a
  `warnings[]` entry pointing at the double-encoding gotcha. The value is
  still stored verbatim (some apps legitimately store JSON strings);
  the warning lets the agent diagnose the case.

- **`dom_export` — `PAGE_WALK_FN` ran as an expression, not a function.**
  Same root cause as the `element_export` fix below: the page-side walk
  function was authored as `(args) => {...}` and passed to
  `Page.evaluate(stringExpr, arg)`. Playwright evaluated the string in
  page context, which returns the function value uncalled, and CDP
  can't serialize a function across the boundary — so the result
  crossed back as `undefined` and the server-side `walked.nodeCount`
  access threw `Cannot read properties of undefined (reading 'nodeCount')`
  in both `html` and `jsonl` modes. Fix: pass the walk function as a
  real TypeScript function literal so Playwright serializes the source
  and invokes in-page with the arg. `DomExportPage.evaluate` now takes a
  function rather than a string, removing the type-confusion surface.
  A new keystone test (`test/keystone/dom-export.keystone.test.ts`)
  exercises both formats + default-path + workspace-escape against real
  headless Chromium.

- **`element_export` — `SUBTREE_DISCOVERY_FN` ran as an expression, not a function.**
  The page-side discovery function was authored as a stringified arrow
  expression and passed to `Locator.evaluate(stringExpr)`. Playwright
  evaluated the string in page context — which returns the function value
  uncalled — and CDP can't serialize a function across the boundary, so
  the return crossed back as `undefined`. The server-side code then threw
  `Cannot read properties of undefined (reading 'unreadableStylesheets')`
  in both `directory` and `single-file` modes. Fix: pass the discovery
  function as a real TypeScript function literal (`(el: Element) => {...}`)
  so Playwright serializes the source and invokes in-page with the
  resolved element — the canonical pattern. A new end-to-end keystone
  test (`test/keystone/element-export.keystone.test.ts`) exercises both
  formats against real headless Chromium plus default-path / workspace-
  escape / ref-not-found — the regression class can't reappear silently.
  The `ElementExportLocator` adapter interface now takes a real function
  rather than a string, removing the type-confusion surface.

### Added

- **Structured usage diagnostics + agent self-feedback (`diagnostics` capability + recorder hook + 3 tools).**
  Promotes agent friction from anecdote to data — so the curator can answer
  "what primitive is missing?" with evidence instead of guesses. Off-by-default
  capability; loud-warned at boot. Same posture class as `eval` /
  `network-body` / `secrets` / `extensions` / `stealth` / `captcha` /
  `device-emulation`.
  - **Recorder hook at the MCP-handler dispatch boundary.** When the capability
    is OFF, the hook is a single boolean gate check — zero allocations beyond
    that, zero file IO. When ON, every dispatched tool call lands as a JSONL
    line under `$BROWX_WORKSPACE/diagnostics/<sessionId>/<server-start-ISO>.jsonl`
    with `{ts, tool, sessionId, argsRedacted, resultMeta:{ok, sizeBytes,
    warningsCount, failureKind}, durationMs, capabilityDenials}`. Args are
    structurally redacted (keys + types + sizes preserved; large payload fields
    rewritten to sha256 + byteLength). The recorder runs DOWNSTREAM of the URL
    sanitiser + secrets-masking egress chokepoint so registered secret values
    never reach the store raw. Retention is config-driven via
    `BROWX_DIAGNOSTICS_RETENTION_DAYS` (default 30); expired session directories
    are removed on server start AND on session close.
  - **`eval_js` deep-capture.** For `eval_js` / `poll_eval` specifically, each
    record additionally carries `{exprSha, exprHead<80chars, returnType,
    returnSizeBytes, taxonomy}`. The taxonomy bucket is a heuristic substring
    classifier — one of `dom-query`, `storage-access`, `computed-style`,
    `callback-trigger`, `feature-detect`, `custom`. High-recurrence buckets
    feed the report's `missingPrimitiveHypotheses`.
  - **`diagnostics_note({ insight, category?, severity?, ref?, session? })`** —
    agent self-feedback. Files a `kind:"note"` record (categories
    `missing-primitive` / `workaround` / `perf-concern` / `ergonomic-friction`
    / `other`; severities `info` / `warn` / `blocker`). Capability:
    `diagnostics`. Paired with **`diagnostics_search`** (read-side query;
    filters by `since` / `tool` / `category` / `sessionId`; capped at 1000
    records; capability `read`).
  - **`diagnostics_report({ format?, since?, sessionId? })`** — analysis
    primitive. `summary` (default) returns per-tool counts + p50/p95
    durations, the top 10 `eval_js` patterns by count + taxonomy,
    capability-denial counts, note counts by category, and a
    `missingPrimitiveHypotheses` list (heuristic: non-`custom` taxonomy with
    count ≥ 3 OR `custom` pattern with count ≥ 5). `full` additionally streams
    the per-record list capped at 500 (`truncated:true` when exceeded).
    Capability: `read`.

## v0.5.0 — 2026-05-30 — Automation completeness

### Added

- **Web Workers + Service Workers visibility (`workers_list` / `worker_message_send` / `worker_messages_read` / `sw_intercept_fetch` / `sw_unintercept_fetch`).**
  Workers were previously off-grid: `network_read` shows page fetches but
  never the SW that responds from cache, and the `postMessage` IPC between
  page and workers was invisible to the surface. This family makes both
  observable and mutable.
  - **`workers_list({ type?, session? })`** — enumerate live workers; `type ∈
    "web" | "service" | "all"` (default `"all"`). Returns `[{workerId, type,
    url, state?}]`. Web Worker ids are `ww-N`; SW ids are `sw-N` (stable per
    session). Capability: `read`.
  - **`worker_message_send({ workerId, message, session? })`** — `postMessage`
    to a worker. For Web Workers, calls the real (unwrapped)
    `Worker.prototype.postMessage` so the worker's `onmessage` sees a real
    event. For Service Workers, dispatches a `MessageEvent` into the SW
    global via CDP `Runtime.evaluate` on the SW's attached session. Strings
    only; `MessagePort` transfer not in MVP. Capability: `action`.
  - **`worker_messages_read({ workerId?, session? })`** — drain buffered
    messages FROM workers since the last read. Page-side ring capped at 500
    entries with a 4 KiB payload cap. Capability: `read`.
  - **`sw_intercept_fetch({ pattern, response, session? })`** — register a
    fetch interceptor for SW-handled requests. Same glob shape as `route` /
    `ws_intercept`. Fires only when the SW's `fetch` handler runs, cleanly
    separating SW-mediated traffic from page-direct traffic. Capability:
    `action`. Paired with **`sw_unintercept_fetch({ pattern?, session? })`**.
  - Web Worker discovery uses a page-side `Worker` constructor wrapper
    installed eagerly at session creation (`addInitScript` — same posture as
    the WS family) so workers constructed during initial document parse are
    captured. SW discovery uses CDP `ServiceWorker.enable` +
    `Target.setAutoAttach({autoAttach:true, waitForDebuggerOnStart:false,
    flatten:true})` on the top-level CDP. Per-session by construction; lost
    on session close or BYOB rebuild (a fresh wrapper installs on the new
    context).
- **Cache API + IndexedDB CRUD — siblings of cookie / web-storage CRUD.**
  Completes the storage-state surface so adopters can checkpoint and replay
  Service-Worker offline caches and app-level IDB stores the same way they
  already drive cookies and localStorage. Origin-scoped (same posture as
  `localStorage_*` — navigate first; about:blank rejects with a hint). Zero
  synthetic IDs — each entry keyed by its native `(cacheName, url)` /
  `(dbName, storeName, key)`. Capability split: reads under `read`, writes
  under `action`; no new capability gate.
  - **Cache API (7 tools).** `caches_list_storages` (`caches.keys()`),
    `caches_list({cacheName, urlPattern?})` (substring filter on entry URL),
    `caches_get({cacheName, url})` → text-like content-types arrive as
    `{kind:"text", text}`, everything else as `{kind:"binary", contentBase64,
    byteLength}`; `caches_put({cacheName, url, response:{status?, headers?,
    body? | contentBase64?}})` (auto-creates the cache storage; body XOR
    contentBase64); `caches_delete`, `caches_clear`, `caches_delete_storage`.
  - **IndexedDB (6 tools).** `idb_list_databases` (`indexedDB.databases()`;
    `supported:false` on engines without it), `idb_list_stores({dbName})`
    (read-only — does not trigger an upgrade), `idb_get({dbName, storeName,
    key})`, `idb_put`, `idb_delete`, `idb_clear`. Keys round-trip as string /
    number / array-of-strings-or-numbers. Values cross MCP's JSON-only
    transport — non-JSON-serialisable IDB values (Blob / ArrayBuffer / Map /
    Set / Date cycles) surface as a structured error rather than a silent
    drop; the platform value is preserved IN the store and only the
    over-the-wire return path is bounded. Store creation requires an upgrade
    transaction so `idb_put` against a missing store rejects with the schema
    hint instead of silently creating it. → standard envelopes with
    `tokensEstimate`.
- **Web Bluetooth / WebUSB / WebHID device emulation
  (`emulate_bluetooth` / `emulate_usb` / `emulate_hid` / `device_requests`).**
  Per-session synthetic-device catalogs for the three Web platform
  device-picker APIs. The page-side init-script wrappers around
  `navigator.bluetooth.requestDevice` / `navigator.usb.requestDevice` /
  `navigator.hid.requestDevice` resolve with synthetic device objects matching
  W3C shapes, so an agent can drive a page that gates a flow behind a device
  picker without owning the hardware. **Gated behind the off-by-default,
  loud-warned `device-emulation` capability** — same posture class as `eval`
  / `network-body` / `secrets` / `extensions` / `stealth` / `captcha`. The
  capability is posture-broadening (every other policy says "the page CAN'T
  do X"; this one says "the page CAN do X and we lie about what it found"),
  so it is gated as its own slot rather than folded into `action`.
  - **`emulate_bluetooth({devices?, session?})`** — stage a Bluetooth
    catalog. `{devices: [{name, id, services?, …}]}` installs; `{}` /
    `{devices: []}` clears (next `requestDevice` rejects with
    `NotFoundError` — the user-dismissed shape). The synthetic
    `BluetoothDevice` carries `{id, name, uuids, gatt}`; `gatt.connect()`
    resolves with a stub server whose `getPrimaryService()` rejects (no
    GATT emulation in v1 — see below).
  - **`emulate_usb({devices?, session?})`** — stage a USB catalog. The
    synthetic `USBDevice` carries vendor/product/class/manufacturer/serial
    + `usbVersionMajor` etc.; `open()` / `selectConfiguration()` /
    `claimInterface()` resolve; `transferIn` / `transferOut` /
    `controlTransfer*` resolve with zero-byte payloads (no synthetic data
    flow).
  - **`emulate_hid({devices?, session?})`** — stage a HID catalog. The
    HID API is multi-result by construction: `requestDevice` resolves with
    an Array<HIDDevice>; an empty catalog resolves with `[]` (the HID
    user-dismissed shape), NOT a rejection. The synthetic `HIDDevice`
    carries vendor/product/productName/collections; `open()` /
    `sendReport()` / `sendFeatureReport()` resolve; `oninputreport` is
    never fired (no synthetic device traffic).
  - **`device_requests({since?, session?})`** — read-side companion.
    Returns the buffered page-side `requestDevice` calls with
    `{api, handledAs, returned, filters?, ts}`. `handledAs` is one of
    `"resolved"` (catalog non-empty), `"rejected"` (Bluetooth/USB +
    catalog empty), `"empty"` (HID + catalog empty), or `"refused"`
    (capability was off at call time — the wrapper short-circuited but
    the buffer records the attempt so the read surfaces "the page asked
    for hardware and you didn't have the capability on").
  - Page-side wrapper installs eagerly at session creation
    (`addInitScript`) so sockets constructed during initial document parse
    hit the wrapped surface — a lazy install would miss them. Re-injected
    on every navigation via the existing `addInitScript` flow.
    Idempotent guard (`window.__browx_device_emu_installed`). BYOB
    sessions surface a warning that the wrapper outlives browxai's
    detach (`BYOB_DEVICE_EMU_WARNING`). See `src/session/device-emu.ts`
    and `docs/threat-model.md`.
  - v1 scope is deliberately narrow — enough to clear a picker-gated
    onboarding flow, not enough to drive a real device protocol over the
    synthetic surface. Deferred follow-ups: GATT service emulation for
    Bluetooth (synthetic characteristics + read/write/notify);
    `transferIn` / `transferOut` synthetic data streams for WebUSB;
    `oninputreport` synthetic input streams for WebHID.

- **`drop_files` — drag-drop files from disk onto a page element.**
  Sibling to `upload_file` for drop-zone uploaders (modern SaaS file pickers
  that listen for `dragenter` / `dragover` / `drop` with a populated
  `DataTransfer.files` and never expose an `<input type=file>` for
  `setInputFiles` to drive). Synthesises the standard HTML5 drop sequence
  with `File` objects built in-page from caller-supplied bytes, then
  dispatches the event triple on the target with realistic
  `clientX` / `clientY`. Same target shapes as the rest of the action
  surface (`ref` / `selector` / `named` / `coords`); `files[]` accepts a
  mix of `{path}` (workspace-rooted, escape-rejected — same posture as
  `upload_file`'s `path` mode) and `{contents, name}` (base64 inline).
  Multi-file drops land in a single sequence the way every real multi-file
  drop behaves. → `{ ok, target, files, totalBytes, fileCount, eventsFired,
  dropDispatched, tokensEstimate }`. Gated by the off-by-default
  **`file-io`** capability — same posture as `upload_file`. No agent JS.

- **Interactive WebSocket primitives (`ws_send` / `ws_intercept` / `ws_unintercept`).**
  The read-only WS view (`ws_read` + `ActionResult.network.wsFrames`) gets a
  mutation half. Sibling of the HTTP `route` family on the realtime channel —
  all three under capability `action`; no new capability gate.
  - **`ws_send({ wsId, message, session? })`** — push a payload onto a live
    page-side socket the agent identified via `eval_js
    JSON.stringify(window.__browxWs.list())`. Calls the real (unwrapped)
    `WebSocket.prototype.send` so app-level `message` listeners don't see a
    fake event — only the server sees the outbound frame.
  - **`ws_intercept({ pattern, response, session? })`** — route-handler-style
    pattern matching for INBOUND frames. `pattern` is a glob matched against
    `socket.url`. Three response modes: `"drop"` discards the frame before
    app handlers run; `"echo"` mirrors it back to the server; `{data:"…"}`
    replaces the inbound payload before delivery.
  - **`ws_unintercept({ pattern?, session? })`** — remove one by pattern, or
    every interceptor when `pattern` is omitted.
  - Page-side wrapper installs eagerly at session creation (`addInitScript`)
    so sockets constructed during initial document parse hit the wrapped
    constructor — a lazy install would miss them. Each socket is assigned a
    stable per-session `wsId` (`ws-1`, `ws-2`, …) the agent can discover
    via the page-side `__browxWs.list()` registry. Per-context by
    construction; lost on session close or BYOB rebuild.
- **File System Access policy (`showOpenFilePicker` / `showSaveFilePicker` / `showDirectoryPicker`).**
  Modern web editors (VSCode for the web, Figma, anything with a "save to
  disk" button) deadlock under a headless session — the picker dialog
  blocks every subsequent browser event until the human clicks a real OS
  file chooser that doesn't exist in headless. The same posture as the
  dialog and permission policies now governs the three File System Access
  entry points. Three additions, all back-compat:
  - **`fs_picker_policy` argument on `open_session`** plus **`set_fs_picker_policy({mode, perAPI?, session?})`** runtime mutator. Modes: `allow` / `deny` / `raise` (DEFAULT — anti-deadlock) / `ask-human`. Per-API overrides win over the top-level `mode`. Persists across navigation; re-applied on every new document. Capability `action`.
  - **`fs_picker_respond({api, files: [{path | contents, name?, mimeType?}], session?})`** — agent-side response queue, per-API. For `showSaveFilePicker`: the supplied workspace-rooted `path` is the destination for `createWritable()`-driven writes (page-side `write()`/`truncate()`/`close()` routed through a server binding that persists the bytes; back-pressure preserved). For `showOpenFilePicker`: inline `{contents}` or workspace-rooted `{path}` (server reads at respond-time and inlines bytes the page reads via `getFile()`). For `showDirectoryPicker`: a minimal handle whose `.name` is the basename and `entries()`/`values()`/`keys()` iterate empty (MVP scope — most editors fall back to per-file pickers). Capability `file-io`. Workspace-escape on `path` rejected at the tool layer.
  - **`ActionResult.fsPickerRequests[]`** — every picker call that fired during the action window is sliced off the per-session buffer and surfaced as `[{api, suggestedName?, handledAs: "allowed"|"denied"|"raised"|"asked-human"}]`. Independent of `ok`; `raise` mode additionally flips `ok` to false with `failure:{source:"app", hint:"unhandled File System Access picker — set fsPickerPolicy …"}`.

- **Frame-scoped observation (iframes + cross-origin frames).**
  Iframes are everywhere on real pages; pre-v0.5.0 `find` / `snapshot` saw
  only the top frame. Three additions, all back-compat:
  - **`frames_list({ session? })`** — returns the page's full frame tree
    with a stable per-session ID per frame (`fN`; `f0` is always the main
    frame). Each entry carries `{frameId, parentFrameId?, url, name,
    isMainFrame, origin}`. Capability `read`.
  - **`snapshot` / `find` gain an optional `frame: <fN>`** argument. When
    set, the tool scopes to that child iframe; refs minted there are bound
    to the frame on the registry so subsequent `click` / `fill` / etc. fire
    inside the iframe transparently. Same-origin and cross-origin (OOPIF)
    both work through Playwright's frame API. Omitting `frame` (or passing
    `f0`) is byte-identical to the pre-v0.5.0 main-frame path.
  - **Frame-scoped action targets**: `locatorFor` consults the registry's
    new per-ref frame binding; refs minted in a child frame route through
    `frame.locator(...)` rather than `page.locator(...)`. No new action
    capability — extends the existing `action` surface.
  - **Cross-origin caveat (documented)**: the CDP accessibility-tree path
    used by main-frame snapshots is not run for child frames (rooted at the
    top target, doesn't reach into OOPIFs). Frame-scoped snapshots are
    DOM-walk-sourced only and surface a warning so the agent isn't
    surprised by `[from-dom]` markers. Read + action still work for both
    same-origin and cross-origin iframes.
- **Shadow DOM deep piercing** — three pieces:
  - `find({ …, pierce? })` — optional `pierce: "open" | "closed" | false`.
    Omitting `pierce` preserves pre-v0.5.0 behaviour byte-for-byte
    (Playwright's a11y tree already auto-pierces open shadow; the DOM-walk
    fallback didn't recurse into shadow content). `"open"` extends the
    DOM-walk into every reachable open shadow root. `"closed"` additionally
    invokes CDP `DOM.getDocument({pierce:true})` and surfaces interactive
    / test-attr-bearing elements behind CLOSED shadow boundaries — those
    candidates are **inspect-only** (Playwright's locator engine cannot
    reach them; the result envelope carries the warning). `false`
    disables shadow recursion entirely.
  - `snapshot({ …, includeShadow? })` — the symmetric knob for the
    snapshot tree. Same semantics as `pierce`. Closed-shadow entries flow
    through the same merge layer as DOM-walk entries (`[from-dom]`-marked,
    stable refs via the registry); the header surfaces a
    `closedShadowEntries` stat when present.
  - `shadow_trees({ ref?, maxHosts?, session? })` — read-only introspection
    of Shadow DOM hosts. Returns `{ trees: [{hostRef, hostTag, mode,
    children, descendantCount}], closedShadowAvailable, warnings,
    tokensEstimate }`. Pass `ref` to limit the walk to one host's
    subtree; omit it to walk every shadow root in the document. Falls
    back to a page-side open-only walk when CDP refuses `pierce:true`.
    Capability `read` (no new gate).

  Closed-shadow piercing is best-effort by construction — `DOM.getDocument
  ({pierce:true})` is a Chromium DevTools facility, not a web-platform
  guarantee. When CDP refuses the call (older Chromium, attached-mode
  quirks), the result envelope carries the `closed-shadow piercing
  unavailable on this browser/page` warning and the open-shadow data is
  still returned.

- **Touch + multi-touch gestures** — a separate dispatch pipeline from the
  `mouse_*` family, for mobile-default apps and canvas / map / drawing
  widgets that wire `touchstart` / `touchmove` / `touchend` handlers the
  mouse pipeline does not reach. Dispatched via CDP
  `Input.dispatchTouchEvent` (the touch sibling of `dispatchMouseEvent`).
  - **`touch_start({coords, identifier?, session?})`** /
    **`touch_move({coords, identifier?, session?})`** /
    **`touch_end({coords?, identifier?, session?})`** — single-touch
    primitives. `identifier` (default `1`) maps to DOM
    `TouchEvent.changedTouches[].identifier`; use distinct values per
    finger when fanning out multi-touch by hand. `touch_end`'s `coords`
    is optional — omit for the "all fingers up" form, supply for a
    targeted lift.
  - **`gesture_pinch({coords, scale, steps?, startOffset?, session?})`** —
    two-finger pinch in/out centred on `coords`. Touch points start at
    `coords ± startOffset` (default 40 CSS px) and converge or diverge
    linearly so the final separation is `startOffset × scale`.
    `scale < 1` is pinch-in (zoom out); `scale > 1` is pinch-out (zoom
    in). Linear interpolation by design — pinch handlers read inter-
    frame deltas and velocity-detecting curves misfire fling heuristics
    on libraries like Hammer.js.
  - **`gesture_swipe({from, to, durationMs?, steps?, identifier?, session?})`** —
    single-finger swipe; distinct from `drag` which uses the mouse
    pipeline. `durationMs` (default 200) split across `steps` (default
    16) `touchMove` dispatches, smoothed via an ease-out curve
    (`1 - (1 - t)²`) to match the natural deceleration most fling-
    detect heuristics expect.
  - Touch does NOT auto-fire mouse events (browsers MAY synthesize
    mouse events from touchend, but it is app-policy via `touch-action`
    / `preventDefault`); agents that need both pipelines must dispatch
    both explicitly. Capability `action` (extends the existing gesture
    surface — no new capability).
- **`element_export({ ref, format?, intoDir?, maxSizeMb?, session? })`** —
  save the subtree under one ref as a self-contained snippet (outerHTML +
  page-wide stylesheets + linked resources). Two formats: `directory`
  (default) writes `<intoDir>/element.html` + `<intoDir>/assets/` sidecar
  with `[src]` / `[href]` / `background-image: url(...)` references
  rewritten to relative `assets/<kind>/<file>` paths; `single-file` writes
  one HTML with resources inlined as `data:` URIs and CSS inlined in a
  `<style>` block. Sibling to `page_archive`, scoped to one element subtree
  instead of the whole document. Cross-origin stylesheets the page can't
  read are surfaced in `warnings[]` (the snippet may render differently
  than the source page). `intoDir` resolves inside `$BROWX_WORKSPACE`
  (escape rejected); ref-not-found is a structured error. Default
  `maxSizeMb:50`. UNMASKED output — same secrets caveat as `page_archive`.
  Capability `file-io`.
- **`dom_export({ format?, includeShadow?, path?, session? })`** — full
  DOM dump. `html` (default) writes `document.documentElement.outerHTML`
  (note: the platform serializer does NOT include shadow-DOM content,
  open OR closed); `jsonl` writes one JSON object per line
  (`{tag, role?, attrs, text?, ref?, depth}`) via a depth-first walk that
  descends into open shadow roots when `includeShadow:true` (default).
  Closed shadow roots are inaccessible by web-platform design; surfaced
  in `warnings[]` when custom elements are detected. `path` resolves
  inside `$BROWX_WORKSPACE` (escape rejected); default
  `dom-dumps/<sessionId>-<ISO>.{html|jsonl}`. UNMASKED output — same
  secrets caveat as `page_archive`. Capability `file-io`.
- **`screenshot_schedule({ everyMs, count? | durationMs?, intoDir?, format?, session? })`** —
  periodic screenshot capture at a fixed interval into a workspace-rooted
  directory. `everyMs` cadence in `[100, 60000]` ms; exactly one of `count`
  (1..1000) or `durationMs` (`>= everyMs`) is required — unbounded schedules
  are refused at validation time. `intoDir` defaults to
  `screenshots/<sessionId>-<isoTs>/`; path-traversal is rejected. Files are
  named `<seq>-<offsetMs>.<png|jpg>`. A belt-and-braces ceiling of 1000
  captures per call applies on top of count/duration. A single failed snap is
  logged as a warning and the schedule continues. Returns
  `{ ok, intoDir, count, capturedAt: [ms…], paths: […], warnings: […], tokensEstimate }`.
  Capability: `file-io`.
- **`screenshot_on({ trigger, durationMs, intoDir?, format?, session? })`** —
  event-driven screenshot capture. Arms a trigger for the observation window
  and snaps on every fire. Triggers (fixed enum): `navigation` (main-frame
  `framenavigated`), `console-error` (console.type==='error' OR `pageerror`),
  `network-mutation` (write-shaped 2xx — POST/PUT/PATCH/DELETE), `dialog`
  (alert/confirm/prompt/beforeunload). `durationMs` range `[1, 600000]` ms
  (10 min ceiling). Per-window cap of 50 captures prevents event-storm
  runaway (warning emitted if hit; window closes early). Overlapping fires
  during an in-flight snap are dropped (single screenshot per visible state
  is the useful unit). Returns
  `{ ok, intoDir, trigger, capturedAt: [ms…], paths: […], warnings: […], tokensEstimate }`.
  Capability: `file-io`.
- **`set_notification_policy({ mode, session? })`** — per-session policy for
  the `new Notification(title, opts)` *constructor*. Sibling of
  `set_permission_policy` (which gates `Notification.requestPermission` / the
  permission check); the two policies compose — `permissionPolicy.notifications`
  controls whether the page MAY notify, `notificationPolicy` controls what
  happens when it actually constructs one. Four modes: `allow` (DEFAULT —
  browser default; constructor proceeds, OS displays per its settings) /
  `deny` (constructor throws `NotAllowedError`) / `raise` (constructor throws
  AND flips next action's `ok:false` with the unhandled-notification hint) /
  `ask-human` (server blocks on `__browx.confirm(true|false)` via the
  `await_human({kind:"confirm"})` mechanism). Captured calls surface on
  `ActionResult.notifications[] = [{title, body?, icon?, tag?, timestamp,
  origin?, handledAs}]` — `body`/`icon`/`tag` are the documented subset of
  `NotificationOptions` captured; the rest are dropped to bound the result.
  Persists across navigation. Init-script wraps the constructor with a fresh
  prototype so platform accessor-only properties don't shadow our writes —
  `instanceof Notification` returns false for the wrapped stub (rare in
  practice). Capability: `action`.
- **`open_session({ notificationPolicy })`** — additive schema extension. Accepts
  either the compact string form (`"allow"`/`"deny"`/`"raise"`/`"ask-human"`)
  or `{mode}`. Mutable at runtime via `set_notification_policy`.
- **`set_permission_policy({ mode, perPermission?, session? })`** — per-session
  permission policy mirroring `set_dialog_policy`. Governs page-side
  permission requests (`getUserMedia`, `navigator.geolocation.
  getCurrentPosition` / `watchPosition`, `Notification.requestPermission`,
  `navigator.clipboard.read` / `write`, and the long-tail sensor permissions)
  with four modes — `allow` / `deny` / `raise` (DEFAULT — deterministic
  anti-deadlock) / `ask-human`. Per-permission overrides
  (`perPermission: { camera: "allow", notifications: "deny", … }`) win over
  the top-level `mode`. Persists across navigation: an init-script is
  re-injected on every new document. Returns the resolved policy. Capability:
  `action`. Sibling of `grant_permissions` — that tool remains as the
  bulk-grant shortcut for the `mode:"allow"` case.
- **`open_session({ permissionPolicy })`** — additive schema extension. Accepts
  the string form (top-level mode) or the object form
  (`{ mode, perPermission? }`). Default `raise`. Mutable at runtime with
  `set_permission_policy`.
- **`permission_state({ permissions[], origin?, session? })`** — read-only
  companion. Returns `{ [permission]: "granted" | "denied" | "prompt" |
  "unknown" }` per requested name via the W3C Permissions API. Defaults
  `origin` to the current page's origin. Capability: `read`.
- **`ActionResult.permissionRequests[]`** — page-side permission requests that
  fired during the action window. Each entry carries
  `{ permission, origin?, handledAs: "allowed" | "denied" | "raised" |
  "asked-human" }`. Mirrors the `ActionResult.dialogs[]` precedent.
  Independent of `ok`; `raise`-mode requests additionally flip `ok` to false
  with a stable `unhandled permission request` hint pointing at
  `set_permission_policy`.
- Supported permission names (v1, 13 total): `camera`, `microphone`,
  `geolocation`, `notifications`, `clipboard-read`, `clipboard-write`, `midi`,
  `midi-sysex`, `payment-handler`, `background-sync`, `accelerometer`,
  `gyroscope`, `magnetometer`. USB / Bluetooth / HID are out of scope for v1
  (slated for a future `device-emulation` capability).

## v0.4.0 — 2026-05-30 — image-to-path + page archive + asset export + session video

Patch release on the path to v1.0. Four small additive primitives added as part of the v0.x roadmap ahead of v1.0. v0.3.x stable surface is **unchanged** — every addition is net-additive. Default capability set unchanged; new disk-writing primitives all ride the existing off-by-default `file-io` capability (no new capability gates).

### Added

- **`screenshot({ path?, format?, fullPage? })`** — three optional params extend
  the existing `screenshot` tool without breaking the v0.3.x shape:
  - `path` (workspace-rooted) writes the bytes to disk and returns a JSON
    envelope `{ ok, path, bytes, format, fullPage, caption?, tokensEstimate }`
    instead of the inline `image` content part. Path-traversal is rejected
    (must resolve under `$BROWX_WORKSPACE`); parent directories auto-created.
    Requires the `file-io` capability in addition to the tool's own `read`
    gate — the default (no `path`) mode is unchanged and needs no extra
    capability.
  - `format` (`"png" | "jpeg"`) — already present; called out here as part of
    the extended surface. Default `"png"`.
  - `fullPage` (boolean) — when `true`, captures the whole document via
    Playwright's `page.screenshot({fullPage:true})`. Mutually exclusive with
    `ref`/`selector`/`named` (element-scoped captures are already bounded by
    the element's box) — combining returns a structured rejection.

  When `path` is omitted, the result is **byte-identical to v0.3.x** — no
  breaking change to existing callers.
- **`asset_export({filter, intoDir?, maxCount?, maxBytes?})`** — new MCP tool
  that filters the session's always-on network ring (`NetworkBuffer`) and
  persists matching responses to a workspace-rooted directory. Filter shape:
  `mime[]` substring on `Content-Type`, `urlPattern` (case-insensitive
  RegExp), `minBytes` / `maxBytes` size bounds, `status[]` allow-list
  (default 2xx). Filenames are derived from URL path basenames, sanitised
  (no separators / NULs / leading dots / control bytes; length-capped) and
  collision-resolved with `-N` suffix. `intoDir` defaults to
  `$BROWX_WORKSPACE/assets/<sessionId>-<ISO>/` and is rejected if it escapes
  the workspace. Per-call caps (default 10000 files / 500 MiB, hard ceilings
  50000 / 2 GiB) bound runaway exports. Returns `{intoDir, totalCount,
  matchedCount, persistedCount, droppedCount, manifest, warnings,
  tokensEstimate}` and writes `<intoDir>/_manifest.json`. When a response
  body has aged out of the renderer cache the tool falls back to an in-page
  `fetch()` against the original URL; cross-origin URLs without permissive
  CORS headers land in `droppedCount`, never a crash. Gated by the
  off-by-default **`file-io`** capability — same posture as `download_get`.

### Changed

- **`src/page/network.ts`** — `NetworkEntry` gains optional `mimeType` and
  `bytes` fields, populated from CDP `Network.responseReceived.response.mimeType`
  and `Network.loadingFinished.encodedDataLength` respectively. The
  `network_read` egress shape is unchanged (those fields stay off the
  bucketed `recent()` output). `NetworkBuffer` gains a read-only `iter()`
  method that exposes the raw ring for `asset_export`'s filter loop.
- **`page_archive` MCP tool** — save the current page as a self-contained
  archive. Two formats: `directory` (default) writes `<path>/index.html`
  plus a `<path>/assets/` sidecar with every linked resource (images,
  fonts, scripts, stylesheets, CSS background-images surfaced via
  `getComputedStyle`); HTML refs rewritten to relative `assets/...`
  paths. `single-file` writes one HTML at `<path>` with every resource
  inlined as a `data:` URI (browsers struggle past ~150 MB — large pages
  should prefer `directory`). Workspace-rooted by construction
  (`resolveWorkspacePath` rejects escape — same posture as `pdf_save` /
  `dump_storage_state`); omit `path` for a default
  `archives/<sessionId>-<ISO>[.html]`. `maxSizeMb` caps the total archive
  (default 200) — resources past the budget land in `droppedCount` with
  a warning. Result: `{ ok, format, path, sizeBytes, resourceCount,
  droppedCount, warnings[] }`. Gated by the off-by-default **`file-io`**
  capability (same posture as `upload_file` / `downloads_capture`).
  Resource fetching runs `await fetch(url, { credentials:'include' })`
  in page context — cookies / auth headers travel correctly; CSP
  `connect-src` blocks are caught, dropped, and surfaced in
  `droppedCount` + `warnings[]`. **Secrets-masking deliberate gap**: the
  archive output is intentionally UNMASKED — masking is literal-
  substring substitution and would corrupt inline JSON / CSS / binary
  bytes. The `warnings[]` array always carries the caveat as its first
  entry; treat the archive as sensitive material, same posture as
  `dump_storage_state`. The caller must navigate + settle the page
  BEFORE calling — the tool does not inject its own wait.
  See `src/page/archive.ts`, `docs/tool-reference.md` "Page archive".
- **Session video recording** — Playwright's native `recordVideo` context
  option, surfaced as the symmetric stop + read pair around an
  `open_session` extension (Playwright doesn't expose a runtime start, so
  the shape mirrors the native HAR path rather than `start_har` /
  `stop_har`).
  - `open_session({ recordVideo: { path?, size? } })` — wire video at
    context creation. `path` is workspace-rooted (default
    `<workspace>/videos/<session-id>-<ISO>.webm`); path traversal outside
    `$BROWX_WORKSPACE` is rejected. `size` maps to Playwright's
    `recordVideo.size`. Honoured on `persistent` + `incognito`; **refused
    on `attached`** with a hard error (consumer's Chrome is not-owned —
    we don't wire context-creation primitives on it). Returns a
    `video: { path, size?, finalizesOn:"close_session" }` field on the
    `open_session` result.
  - `stop_video({ session? })` — signal that the recording should be
    finalized. The .webm is written to disk only when the session closes
    (Playwright constraint — same shape as the native HAR path). Returns
    `{ pendingFinalize:true, finalized:false, finalizesOn:"close_session",
    path, hint, tokensEstimate }`. Returns a structured error on
    `attached` sessions or when no recorder is active. Capability
    `file-io`.
  - `get_video({ format?, session? })` — read the finalized video off
    disk. `format:"path"` (default) returns the absolute path + on-disk
    size; `format:"bytes"` additionally inlines as base64 when the file
    is under ~1 MiB. Returns a structured error when the file isn't yet
    on disk (the get-before-`close_session` case), on `attached`
    sessions, or when no recorder was wired. Capability `file-io`.

### Changed

- **`src/page/video.ts`** — new module mirroring `src/page/har.ts` for the
  native-record axis: workspace-rooted target path resolution, per-session
  staging directory (under `videos/.staging/<sessionId>-<ISO>/` so
  Playwright's auto-named file doesn't pollute the user-facing
  `videos/` dir), state machine, BYOB refusal, and `finalizeVideoOnClose`
  (calls `page.video().saveAs(targetPath)` for a deterministic output
  filename on session teardown).
- **`src/session/types.ts`** — `SessionOptions.recordVideo` added
  (Playwright-shaped `{dir, size?}` — the upstream `buildRecordVideoOption`
  resolves the user-facing target path + staging dir).
- **`src/session/managed.ts` + `src/session/incognito.ts`** — pass
  `recordVideo` through to `chromium.launchPersistentContext` /
  `browser.newContext` when set.
- **`src/session/registry.ts`** — `SessionEntry.video` (per-session
  `VideoRecorderState`) + `OpenSpec.recordVideo` added.
- **`src/server.ts`** — open_session factory resolves `recordVideo` at
  creation, refuses cleanly on `attached`, and finalizes the recording on
  teardown via `finalizeVideoOnClose` (called after `context.close()`
  triggers the .webm flush). New `stop_video` + `get_video` MCP tools
  registered; `open_session` schema extended with `recordVideo`.
- **`src/util/capabilities.ts`** — `stop_video` + `get_video` mapped to
  the existing `file-io` capability (sibling of `upload_file` /
  `download_get` — no new capability gate to enable).
- **`docs/tool-reference.md`** — Video recording section under "Advanced
  tools" documenting the lifecycle, BYOB refusal, and inline cap.

### Unchanged

- The native HAR path, the storage / artifact / download primitives, the
  capability set, and every other adopter-visible surface are byte-
  identical for sessions that don't pass `recordVideo`. Strictly additive.


## v0.3.3 — 2026-05-30 — `x-browx-source.query` retired

Reconciliation round (R-5) follow-up from adopter bench adoption: a
smoke trial saw an LLM-authoring SDK consumer author
`x-browx-source: { query: "the number of comments on this story…" }` for
a per-row numeric field on Hacker News. The resolver returned `null` for
every one of the 30 rows (the tree-scan ranker picked one a11y node and
re-used it across all per-row scopes — no `partialMiss` was surfaced
because the scan still "matched" something). The judge correctly
rejected the result and the agent burned 14 revisions / 45,746 tokens
before giving up. Same shape of defect as R-1's `mode:"llm-assisted"`:
advertised in the SDK surface, unreliable at runtime, no actionable
diagnostic on the first failure.

### Retired

- **`x-browx-source.query` (per-field)** — the explicit prose-style
  natural-language query on a leaf property is retired at the typed SDK
  boundary. The MCP `extract` tool's zod schema is unchanged (graceful
  deprecation per the "never hard-break config-input APIs" policy — the
  wire schema still accepts the key), but the typed `ExtractSourceHint`
  marks `query` as RETIRED in JSDoc, and the MCP tool description /
  `schema` parameter description no longer advertise the key to
  authoring agents. Use `x-browx-source.selector` (raw CSS) for explicit
  per-field targeting; the implicit "property name = query" lowering is
  unchanged for testid-rich pages.

### Changed

- **`src/page/extract.ts`** — `resolveLeaf` now distinguishes the
  implicit lowering (set by `resolveObject` from the property name) from
  an explicit user-authored `x-browx-source.query` via a module-private
  Symbol marker. When an explicit `query:` is encountered it emits a
  one-shot `console.warn` and records a per-field `partialMisses` entry
  naming the field and pointing the caller at `selector`, then proceeds
  with the existing tree-scan resolution (so any adopter whose page
  happens to satisfy the scan still gets a value alongside the
  diagnostic — graceful, never hard-break).
- **`src/server.ts`** — the `extract` MCP tool description and `schema`
  parameter description drop `query` from the listed `x-browx-source`
  keys and flag the retirement + runtime tolerance behaviour.
- **`docs/tool-reference.md`** — explicit-escape-hatch section updated
  to drop `query` from the list and flag the retirement.

### Unchanged

- The implicit "property-name = query" lowering path is unaffected — the
  module-private Symbol marker isolates the retirement behaviour to
  user-authored explicit `query:` hints only.
- All other `extract` semantics (schema lowering, `selector`/`attr`/
  `prop`/`text`/`value`/`collection` hints, `BROWX_EXTRACT_STRICT`,
  failure-kind taxonomy) are untouched.
- Array `x-browx-source.collection` still accepts a CSS selector OR a
  tree-scan query (the array-level NL fallback was not the failure mode
  R-5 traced — the adopter smoke trial's `collection` was the
  reliable `"tr.athing"` CSS).

## v0.3.2 — 2026-05-29 — `extract.mode` retired

Reconciliation round (R-1) follow-up from adopter bench adoption: the
LLM-authoring SDK consumer saw `mode` in the typed `ExtractArgs`
signature, tried `"llm-assisted"` as a fallback when deterministic
returned partial results, and burned multiple LLM turns on the resulting
`kind:"llm-assisted-not-implemented"` rejection. Removing the mode from
the typed surface (so the LLM stops seeing it) while tolerating it at
runtime (so existing adopters don't break) is the graceful-deprecation
fix.

### Retired

- **`ExtractArgs.mode`** — the SDK type no longer carries the field.
  Deterministic was always the only working path; the `"llm-assisted"`
  literal was a typed-but-unimplemented seam that confused authoring
  agents into trying it. The MCP `extract` tool's zod schema still
  accepts the field at the wire layer (graceful-deprecation, per the
  "never hard-break config-input APIs" policy), but the typed SDK no
  longer surfaces it — new code should drop the arg.

### Changed

- **`src/page/extract.ts`** — `extract({ mode: "llm-assisted" })` no
  longer returns a structured `kind:"llm-assisted-not-implemented"`
  failure. Instead it emits a one-shot `console.warn` and falls through
  to the deterministic path, returning whatever deterministic mode would
  have returned. The `"llm-assisted-not-implemented"` failure kind
  remains in the `ExtractFailure["kind"]` union as a retired-but-defined
  label for back-compat narrowing; v0.3.2 stops emitting it.
- **`docs/tool-reference.md`** — `extract.mode` section updated to flag
  the retirement + tolerance behaviour.

### Unchanged

- All other `extract` semantics (schema lowering, `x-browx-source`
  hints, `BROWX_EXTRACT_STRICT`, the failure-kind taxonomy beyond the
  retired entry) are untouched.

## v0.3.1 — 2026-05-29 — typed SDK surface (additive)

Patch on top of v0.3.0's SDK Stage A. Pure type-layer change — no runtime
behaviour change. The `BrowxaiClient` interface now carries per-tool
argument and result-data types instead of the Stage-A
`(args: BrowxaiArgs) => Promise<BrowxaiResult>` uniform shape, because the
emitted `.d.ts` is the canonical reference for LLM-authoring consumers
(the adopter's lowering step generates TypeScript that imports from this surface).

### Added

- **`src/sdk/tool-types.ts`** — per-tool argument interfaces
  (`NavigateArgs`, `FindArgs`, `VerifyTextArgs`, `ClickArgs`, …) and
  result-data interfaces (`FindResultData`, `VerifyResultData`,
  `ActionResultData`, …) covering every stable tool in the curated
  `SDK_TOOLS` registry. Capability-gated tools (`eval_js`, `network_body`,
  `upload_file`, `register_secret`) also get typed arg interfaces for
  consumers calling them through `callTool`.
- **`Target` / `RefTarget` unions** — exact-one-of `ref|selector|named|coords`
  shape. The type layer now rejects malformed calls like
  `client.verify_text({ text: "…" })` (missing target) at compile time.
- **`exports`** in `package.json` routes the `types` condition to
  `dist/index.d.ts` so bundlers/IDEs that don't fall back to the legacy
  top-level `"types"` field pick up the typed surface.
- **`test/sdk/types.test.ts`** — vitest `expectTypeOf` probes pinning the
  per-tool method signatures + result-data shapes.

### Changed

- `BrowxaiClient` method signatures are now specialised per tool. The
  Stage-A `(args: BrowxaiArgs) => Promise<BrowxaiResult>` shape is gone
  from the typed surface — `callTool(name, args)` remains as the
  open-ended escape hatch.
- `buildClient`'s runtime walker is unchanged. The dispatch path still
  forwards `(args?) => transport.dispatch(name, args)`; per-method TS
  signatures only narrow at the type layer.

### Unchanged (carry-overs from Stage A)

- Capability gate at the SDK boundary.
- Per-session isolation, egress sanitisation, `<SECRET_NAME>` substitution.
- All 954 existing unit tests + 8 keystone tests pass.
- No new tool registrations; no new capability.

## v0.2.3 — 2026-05-28 — extract() schema-dialect relaxations + strict opt-in

Patch release, layering on v0.2.2's diagnostic improvements. Ships the
three contract-affecting proposals deferred in v0.2.2's
`docs/extract-ergonomics-proposal.md` (since removed; Proposals A / B / D),
explicitly authorized for v0.2.3. **Two of the three (A, B) loosen
the contract** — previously-rejected schema shapes now succeed; flagged
explicitly. The third (D) is opt-in only and tightens unknown-key
diagnostics into hard rejections when enabled.

### Schema-dialect relaxations (additive — previously-failing now succeeds)

- **`type:"integer"` is auto-coerced to `type:"number"`** (Proposal A).
  v0.2.2 rejected `integer` with `invalid-schema` + a "did you mean
  number?" hint; v0.2.3 silently coerces and records an educational
  note in `evidence.partialMisses`:
  `"<path>: schema 'integer' coerced to 'number' for forward-compat;
  use 'number' explicitly in future schemas"`. The validator still
  rejects `integer` at the lower-level `validateSchema()` API — the
  coerce runs as a preprocessing pass inside `extract()` before
  validation. Adopters relying on the rejection for typo-detection
  should opt into Proposal D below.
- **`x-browx-source.selector` on array schemas is now an alias for
  `x-browx-source.collection`** (Proposal B). `selector` on an array
  was silently dropped under v0.2.2 (the resolver only reads
  `collection` for arrays); v0.2.3 promotes it. When both are present,
  `collection` wins (the canonical name) and the redundant `selector`
  is stripped from the merged hint. No partialMisses note for this
  case by design — the alias is idiomatic, not typo-like.

### Strict mode (opt-in — tightens unknown-key diagnostics)

- **`BROWX_EXTRACT_STRICT=1` env opt-in** (Proposal D). When the env
  var is set at server boot (or `strictUnknownHintKeys:true` is passed
  per-call), v0.2.2's `unknown \`x-browx-source\` key` diagnostics are
  PROMOTED from soft `evidence.partialMisses` entries to hard
  `ok:false` `{kind:"invalid-schema"}` rejections. The integer-coerce
  note (A) and the array-`selector`-alias (B) are NOT promoted —
  those are educational signals, not typo-like errors. Boot emits a
  loud warn: `"browxai: BROWX_EXTRACT_STRICT=1 — extract()
  unknown-\`x-browx-source\`-key warnings are PROMOTED to hard ok:false
  invalid-schema rejections"`. Default off — preserves v0.2.2 behavior
  out of the box.

### Tool description (MCP-side)

- The `extract` tool description (`server.ts`) now reflects the new
  semantics: (a) `integer` accepted as a schema-dialect alias (with
  the `partialMisses` note), (b) `selector` on arrays accepted as an
  alias for `collection` (with `collection` winning on conflict), and
  (c) the `BROWX_EXTRACT_STRICT=1` opt-in for first-class typo
  rejection.

### Tests

- 14 new regression tests in `src/page/extract.test.ts` pin the new
  behavior, including the exact the adopter trial-1 turn-2 schema shape
  (`integer` for rank/points/comments_count). One existing test
  (`returns invalid-schema when type is unsupported`) updated to use
  `type:"null"` since `type:"integer"` no longer rejects. Suite total:
  920 → 934.

### Contract notes (for adopters)

- An adopter test asserting `{type:"integer"} → ok:false` would flip —
  it now succeeds with `data:<number>` + an `evidence.partialMisses`
  note. If you relied on the rejection as a typo gate, set
  `BROWX_EXTRACT_STRICT=1` (which catches typo-like unknown keys but
  NOT the integer-coerce — those are different problem classes).
- An adopter using `selector` on an array expecting it to do nothing
  would see the array now resolve as a collection. If `selector` was
  emitted intending leaf-`selector` semantics (which never applied to
  arrays), the data shape change is exactly the previously-intended
  outcome — i.e. the schema is no longer silently broken.

### Closing the open question

The v0.2.2 close-out flagged the `evidence.partialMisses` growth as a
strict-sense contract change. v0.2.3 extends the same posture: the
relaxation notes are additive entries on the previously-succeeding
path, and the strict-mode rejection is opt-in only. The
`docs/extract-ergonomics-proposal.md` file (since removed) was updated to mark all
three proposals shipped.

## v0.2.2 — 2026-05-28 — extract() schema-discovery ergonomics

Patch release. Public-API contract is **unchanged** — `extract()` args, return
shape, and `{ok, data, evidence, tokensEstimate}` / `{ok:false, failure}`
semantics are byte-identical to v0.2.1. Validator error messages and
`evidence.partialMisses` diagnostics improve; nothing previously-succeeding
now fails, and nothing previously-failing now succeeds. Trigger: the adopter
early-trial schema-discovery burned ~3-5k output tokens across three turns
learning the schema convention from scratch (rejected `integer`, learned
arrays need `x-browx-source.collection`, silently mis-spelled `attr` as
`attribute` causing wrong leaf values).

### Diagnostics

- **Unknown `x-browx-source` keys now surface as `evidence.partialMisses`
  entries** — schemas that use, e.g., `{selector:"a", attribute:"href"}`
  (instead of `attr`) or `{selector:"...", transform:"int"}` (which is
  wholly unsupported) previously had the unknown key silently dropped,
  letting the resolver fall back to innerText for the leaf — producing
  silently-wrong values like `url: <title-text>`. The resolver still
  silently drops them at the read-leaf path (contract preserved) but a
  diagnostic now lands in `evidence.partialMisses` on the same
  observation: `"url: unknown \`x-browx-source\` key \`attribute\`;
  did you mean \`attr\`?"`. Common typos get suggestions
  (`attribute` → `attr`, `property` → `prop`, `css` → `selector`,
  `label`/`name` → `query`, `container`/`list` → `collection`); others
  list the known-key set.

### Validator errors

- **Unsupported `type` values now suggest the closest valid alias.**
  `{type:"integer"}` is still rejected with `invalid-schema` (contract
  preserved), but the message now reads `"unsupported \`type\` \"integer\"
  (supported: object, array, string, number, boolean) — did you mean
  \"number\"?"`. Same hints for `bool` → `boolean`, `str`/`text` →
  `string`, `list`/`tuple` → `array`, `dict`/`map`/`record` → `object`,
  `int`/`float`/`double`/`long` → `number`.
- **`array` partial-miss now describes what `collection` is.** Was:
  `"items: array needs \`x-browx-source.collection\`"`. Now: `"items:
  array needs \`x-browx-source.collection\` (a CSS selector or NL query
  for the row container; each match becomes a per-row scope for
  \`items\`)"`. Same `ok` outcome, same `partialMiss` semantics — just
  carries the fix on the same observation.

### Tool description (MCP-side)

- The `extract` tool description now (a) enumerates the closed type set
  up-front, (b) explicitly calls out `integer` as NOT supported (with the
  "use `number`" guidance), (c) lists the full `x-browx-source` key set
  with `NOT attribute` / `NOT property` callouts, (d) flags that
  `transform`/`format`/`regex` are not supported (the leaf coercer handles
  `"$1,234.50" → 1234.5` for `type:"number"` automatically), and (e)
  states that `collection` is REQUIRED on every array.

### Tests

- 9 new regression tests in `src/page/extract.test.ts` pin the new
  diagnostic behavior + validator suggestions, including the exact
  schema shape the adopter trial-1 agent emitted on turn 6
  (`attribute` + `transform` typos). Suite total: 912 → 920 (8 net new
  after one existing test gained a stricter assertion).

### Deferred — owner sign-off needed

- Three contract-affecting follow-ups are documented in
  `docs/extract-ergonomics-proposal.md` (since removed): (A) auto-coerce
  `type:"integer"` → `type:"number"` with a warning, (B) treat
  `x-browx-source.selector` on arrays as an alias for `collection`,
  (C) `BROWX_EXTRACT_STRICT=1` that turns unknown-key diagnostics into
  hard rejections. (D) a simpler `dialect:"plain"` is sketched for
  v0.3.x scope, not patch.

## v0.2.1 — 2026-05-27 — find() probe-loop wall-clock fix

Patch release. Public-API contract is **unchanged** — `find()` args, return
shape, and ranked-candidates + evidence + actionable semantics are byte-identical
to v0.2.0. Internal-only fix to the per-candidate probe loop.

### Performance

- **`find()` per-candidate probe loop** — the candidate-evaluation step now
  caps each Playwright probe call (`locator.boundingBox`, `locator.isEnabled`)
  at a tight `PROBE_TIMEOUT_MS` (500 ms) and runs the top-N candidate pool in
  parallel via `Promise.all`. Previously the loop probed candidates serially
  and each probe call inherited Playwright's `actionTimeout`. When a
  DOM-walk-sourced candidate's selector hint didn't resolve to a real
  Playwright locator (e.g. `role=a[name="..."]` — DOM-walk emits the bare tag
  as `role`, which isn't a valid ARIA role token), the probe would auto-wait
  the full action-timeout window before returning. In default operation
  `find()` was already capped by the outer 5 s `actionTimeoutMs` anti-wedge
  but consumed it in full on pages with fall-through-role candidates; without
  the cap, each probe would auto-wait the action timeout (5 s default) and
  the 60 s W-M1 anti-wedge deadline would clip in pathological cases.
  Observed local benchmarks (headless Chromium, incognito session, default
  capability set):

  | target                                                   | before (5 s actionTimeoutMs) | after   | factor |
  | -------------------------------------------------------- | ---------------------------- | ------- | ------ |
  | `https://example.com`                                    | ~5000 ms                     | ~520 ms | ~10×   |
  | `https://en.wikipedia.org/wiki/Main_Page`                | ~5000 ms (deadline-clipped)  | ~560 ms | ~9×    |

  No contract change: `find()` still returns the same `{ candidates, warnings }`
  shape with the same per-candidate fields. A candidate whose probe times out
  is treated identically to one whose probe returned `null` (best-effort —
  the call site already swallowed errors). Internal `locatorBoundingBox` gains
  an optional `timeoutMs` argument with a backward-compatible default of 500 ms.

### Tests

- Added a regression-style perf assertion to the headless-CI keystone:
  `find() against a fall-through-role candidate completes well under the
  anti-wedge deadline` bounds the call at 3 s (observed post-fix: well
  inside 1 s; bound chosen for CI headroom). The assertion targets a fixture
  node (`<a>More info link</a>`, no testid) whose DOM-walked role-locator is not a
  valid ARIA role, so its probe path is exactly the one the cap protects — a
  regression in `PROBE_TIMEOUT_MS` would surface as a keystone failure rather
  than a silent wall-clock degradation.
### Fixed

- **`screenshot_marks` bare-ref fallback no longer wedges 30 s per unresolved
  ref.** Same wedge class the `find()` perf fix above addresses, surfaced on a
  different call site. The CDP `visibleRect` path can return null for synthetic
  a11y refs whose accessible-tree node has no real DOM backing (e.g. the
  document root `RootWebArea`). The Playwright `locatorBoundingBox` fallback
  was then invoked with a hint like `role=RootWebArea[name="…"]`, which matches
  no element — and Playwright's `boundingBox()` auto-waits 30 s (default
  action timeout) before returning null on a non-matching selector. So each
  unresolvable bare-ref candidate added 30 s of dead time to the
  `screenshot_marks` call. Public-target probe before fix: `example.com` →
  60 s per call, `wiki` → 60 s, `mdn` → handler timeout. After (with the
  unified `locatorBoundingBox({ timeoutMs })` cap above): 2 s / 2 s / 3 s on
  the same targets. `screenshot_marks`'s bare-ref fallback passes
  `timeoutMs: 1000` explicitly (a touch looser than the unified 500 ms default
  because the fallback runs at most once per unresolved ref, not in a hot
  per-candidate loop). Public contract unchanged — same `{marks, mapping,
  warnings, imageBase64}` shape, same namespace-sharing semantics. The
  fast-path (caller-supplied bbox via a prior `find()` row) was never
  affected and remains the recommended call pattern for hot loops.

## v0.2.0 — 2026-05-26 — Agentic-browser substrate baseline parity

Baseline-parity release. Adds 24 primitives across observation,
network/CPU emulation, device emulation, persistence, eval, security, and
agent-ergonomics — closing the gap against Stagehand / browser-use / Skyvern /
Browserbase / @playwright/mcp / chrome-devtools-mcp / Vercel `agent-browser`.
v0.1.0 stable surface is **unchanged** — every addition is net-additive; no
hard-break. Default capability set is unchanged (`read`/`navigation`/`action`/
`human`); new posture-broadening capabilities (`stealth`, `captcha`, `extensions`,
`credentials`) are off-by-default and loud-warned.

### Added

- **`mouse_wheel`** — coordinate-space wheel event sibling of `mouse_down` /
  `mouse_move` / `mouse_up`. Dispatched via CDP
  `Input.dispatchMouseEvent` (`type: "mouseWheel"`) at the caller-supplied
  `coords` (viewport CSS px) regardless of the current pointer position, with
  `deltaX` / `deltaY` in CSS px following the DOM `WheelEvent` convention
  (positive `deltaY` scrolls content up); at least one delta must be non-zero.
  Closes the gap for canvas, virtualised lists, and map tiles that listen for
  `wheel` and ignore the element-level `scroll` path. Net-additive — one new
  tool under capability `action`. See
  [docs/tool-reference.md § Pointer gestures](docs/tool-reference.md#pointer-gestures-drag--double_click--mouse_down--mouse_move--mouse_up--mouse_wheel).
- **`pdf_save`** — print the current page to a workspace-rooted PDF via
  Playwright `page.pdf()` (CDP `Page.printToPDF` under the hood). The mirror
  of `upload_file`: file-io OUT instead of IN — the first-class alternative
  to screenshot-and-OCR or driving the browser's print-to-file dialog through
  `shortcut`. Defaults match what an agent reaching for "save the page as a
  PDF" expects without reading the docs: `format:"A4"`, `scale:1`,
  `printBackground:false` (matches browser-print's default; opt in when
  background colour / imagery matters). `path` is resolved **inside
  `$BROWX_WORKSPACE` only** (escape rejected, same resolver as `start_har` /
  `dump_storage_state`); omit it for a default `pdfs/<sessionId>-<ts>.pdf`.
  `format` accepts every Playwright paper preset (`Letter` / `Legal` /
  `Tabloid` / `Ledger` / `A0`–`A6`); `scale` is bounded `[0.1, 2.0]`
  (Playwright's CDP-layer clamp; out-of-band values rejected up-front with a
  clearer error). Net-additive — one new tool under capability `action`,
  no new capability gate. **Chromium constraint:** `page.pdf()` is
  Chromium-only (every browxai session is Chromium so that's fine), and the
  tool layer refuses cleanly on `attached` / BYOB sessions before any
  Playwright call is made — driving PrintToPDF on a human's own Chrome would
  surface a print dialog / mutate window state. Open a managed
  (`persistent` / `incognito`) session and re-run there. See
  [docs/tool-reference.md § `pdf_save`](docs/tool-reference.md#pdf_save-path-format-scale-printbackground-session-).
- **`heap_snapshot` / `heap_retainers`** — V8 heap snapshots + retainer queries.
  `heap_snapshot` wraps CDP `HeapProfiler.takeHeapSnapshot` and writes a
  workspace-rooted `.heapsnapshot` JSON (the format `chrome://inspect`'s Memory
  panel consumes on drag-and-drop); `heap_retainers` parses a written snapshot
  in-process and reports top retainers (sorted by retainer self-size desc,
  capped at 50) of nodes matching a `{ name?, type?, nameMatch? }` query —
  directly answers "who's still holding these objects alive?" without paging
  through DevTools' Memory panel. One-shot, not a start/stop pair (a heap
  snapshot is a point-in-time capture). At least one of `query.name` / `type`
  is required — match-everything is never the right answer. Workspace-rooted
  paths only; explicit `path` rejected if it escapes `$BROWX_WORKSPACE`. Both
  under capability `action` (kept under the same capability so a memory-leak
  diagnosis batch — trigger interaction → `heap_snapshot` → `heap_retainers`
  — doesn't have to juggle two grants); both batch-allowed. Bring-your-own
  snapshot works: any `.heapsnapshot` exported from DevTools or saved by CI
  parses through the same retainer query. See
  [docs/tool-reference.md § V8 heap snapshots](docs/tool-reference.md#v8-heap-snapshots-heap_snapshot--heap_retainers).
- **`fill_form`** — multi-field form-fill primitive. Fills N field/value pairs
  atomically in one action window, with an optional final `submit` click —
  replaces the fill / fill / fill / click round-trip pattern with a single
  dispatch and covers roughly 80% of real form work in one tool call. The
  action-window envelope (navigation / structure / console / network /
  snapshotDelta) is identical to a single `fill`; per-field probes accumulate
  on a new `elements: ElementProbe[]` slot in dispatch order. **Atomic
  pre-resolution**: every field's target — and the submit target, if supplied
  — is resolved BEFORE any DOM write lands; if any target misses, the call
  returns `ok:false` with a structured `fieldResolution: [{ index,
  targetSummary, ok, error? }]` block and **no partial fills happen**. The
  same atomic posture extends to secrets materialisation: a rejection on
  field 3 doesn't leave fields 0..2 typed. Mid-loop fill failures surface a
  `fillFailure: { atIndex, skipped: number[] }` slot so the agent can see how
  far the dispatch got and that the submit was correctly skipped. Composes
  with the existing secrets registry (a field value like `<SECRET_NAME>`
  substitutes at dispatch; the recorded descriptor + probe carry the alias,
  never the real value). Field targets accept `ref`/`selector`/`named` (no
  `coords` — fill needs a real input element). Capability `action`. Also in
  the `batch` whitelist. See [docs/tool-reference.md §
  `fill_form`](docs/tool-reference.md#fill_form-fields-submitopts-).
- **`seed_random`** — per-session deterministic `Math.random` override. Injects
  a Mulberry32 PRNG via Playwright `context.addInitScript`, seeded by the
  caller-supplied integer in `[0, 2^32 - 1]`. The current page's main realm is
  re-seeded immediately so the effect is visible without navigating; every
  subsequent document in the session bootstraps the same override. Per-session;
  persists across navigation (re-applied on main-frame `framenavigated` for
  symmetry with `network_emulate` / `clock`). Net-additive — one new tool under
  capability `action`. **MVP scope:** only `Math.random` is touched —
  `crypto.randomUUID` / `crypto.getRandomValues` are left alone (web-crypto is
  a much bigger deterministic-stub surface for a future tool). Workers are out
  of scope. In BYOB / `attached` session mode the override is installed on the
  attached Chrome's context for as long as the context lives — surfaced as a
  `warning` on the result. Also in the batch whitelist so agents can compose
  `seed_random → action → …` in a single batch. See
  [docs/tool-reference.md § Deterministic `Math.random`](docs/tool-reference.md#deterministic-mathrandom-seed_random).
- **`screenshot_marks`** — composed PNG with numbered bounding boxes painted
  over caller-supplied candidates: the set-of-marks primitive multimodal
  agents reach for when they want to ground a vision read against a small
  palette of stable refs ("click 2" instead of estimating a coordinate).
  Each candidate is either a bare `{ref}` (looked up against the current
  snapshot for its bbox) or a full `find()` candidate row passed through
  (fast path). `label:"index"` (default) paints 1..N array positions paired
  with an `{index→ref}` mapping in the result; `label:"ref"` paints the
  existing `eN` directly; `label:"role"` paints the role for visual
  grounding. **The numbering scheme shares the existing `name_ref` / `eN`
  namespace** — no parallel ID space — so `mapping["2"] === "e7"` and an
  agent can address either way. Painted bboxes match `find().evidence.bbox`
  (so visible-rect intersection applies — see `src/page/bbox.ts`). Pure
  compose on top of `find()` / `snapshot()`; the only browser interaction
  is a transient in-page overlay installed for the duration of the
  screenshot and removed before return. Net-additive — one new tool under
  capability `read`; also in the batch whitelist. See
  [docs/tool-reference.md § Visual regions](docs/tool-reference.md#visual-regions--cross-session--session-report).
- **`flake_check`** — run the same call sequence N times and report what
  shifted between runs, for diagnosing intermittent CI flakes BEFORE chasing
  them through logs. Composes existing primitives — `batch`'s dispatch loop
  is the inner runner; the cached-selector artifact reuses the
  `ActionDescriptor` shape from `plan`/`execute`. Each repetition runs with
  `stopOnError:false` internally so a mid-sequence failure does NOT hide the
  variance picture for later steps. Returns per-step success-rate, distinct
  errors, distinct resolution signatures, the earliest `firstDivergence`
  step where `ok` differed across runs, and a `cachedResolvers[]`
  self-heal artifact — `{step → resolved ref/selectorHint}` for steps
  where every reaching-this-step run agreed AND succeeded, with `plan` steps
  carrying the full descriptor projection so a follow-up `execute()` can
  consume the cache after re-snapshotting. `stopOnAllGreen: K` short-circuits
  when K consecutive runs are all-green. `n` is bounded `[3, 20]`. Capability
  `action` (the inner whitelist mirrors `batch`; nested `batch` / `flake_check`
  rejected; each inner tool's own gateCheck still fires through the batch
  handler map). See [docs/tool-reference.md §
  `flake_check`](docs/tool-reference.md#flake_check-calls-n-stoponallgreen-).
- **`session_metrics`** — per-session cumulative tool-call rollup. One read-only
  tool, capability `read`. Returns `{callsByTool, durationMsByTool,
  errorsByTool, tokensEstimateSum, capabilityDenials, sessionStartedAt,
  sessionDurationMs}`. Accumulated server-side in the existing dispatch
  wrapper — no new instrumentation in tool handlers, no per-call disk writes;
  piggybacks on the per-call `tokensEstimate` envelope field and the dispatch
  latency the wrapper already measures. Pairs with `export_session_report`:
  that one bundles the session's **QA evidence** (url, console errors, recent
  network summary, named regions, live sessions); this one rolls up the
  session's **dispatch evidence** (what the agent ran, how token-expensive it
  got, what got refused at the capability gate, which tools kept erroring).
  `capabilityDenials` is intentionally a session-wide scalar, not per-tool —
  the denial shape is a property of the capability config, not the tool, so
  the count alone is the actionable signal. `errorsByTool` counts `ok:false`
  results that were NOT capability denials. Available in the `batch`
  whitelist for compose-and-measure flows. Replay-artifact pairing: an
  **rrweb / video session replay** primitive (a la Browserbase) is not
  shipped in this cycle — `session_metrics + export_session_report` covers
  the JSON/numeric audit half; recording the visual stream is a bigger lift
  tracked separately. See
  [docs/tool-reference.md § Visual regions + cross-session + session report](docs/tool-reference.md#visual-regions--cross-session--session-report).

- **`stealth` capability + `captcha` capability + `solve_captcha`** —
  two new off-by-default capabilities, same posture class as `eval` /
  `network-body` / `secrets` / `extensions`. Both loud-warned at server
  boot, both name the legal/ToS exposure explicitly.
  - **`stealth`** is a *behaviour gate* (no new tool): when enabled,
    every browser context loads a per-context init script that
    overrides the well-known Playwright fingerprint surface
    (`navigator.webdriver`, `navigator.plugins`, `navigator.languages`,
    `window.chrome`) BEFORE any page script runs. Patches use
    `configurable:true` so legitimate code can still inspect/replace
    them; idempotent via a `window.__browx_stealth` sentinel. browxai
    does NOT bundle a general-purpose anti-fingerprinting library
    (e.g. puppeteer-extra-stealth) — only the four well-known patches
    above. The init script is also re-applied on the `extensions_*`
    rebuild path so stealth survives a context rebuild. See
    [docs/tool-reference.md § Stealth fingerprint patches](docs/tool-reference.md#stealth-fingerprint-patches-capability-stealth).
  - **`captcha`** gates ONE new tool, `solve_captcha({type, selector?,
    siteKey?, imageBase64?})`, which **delegates** the challenge to an
    **external provider configured per-deployment via environment
    variables** (`BROWX_CAPTCHA_PROVIDER` ∈ {`2captcha`, `capmonster`}
    + `BROWX_CAPTCHA_API_KEY`; optional `BROWX_CAPTCHA_API_BASE` /
    `BROWX_CAPTCHA_TIMEOUT_MS` / `BROWX_CAPTCHA_POLL_MS`). The protocol
    target for v0.2.0 is the **2Captcha-compatible REST API**
    (`/in.php` submit + `/res.php` poll) which CapMonster Cloud
    mirrors drop-in; other providers (AntiCaptcha's
    `/createTask`/`/getTaskResult`, etc.) are extensible — add a
    branch in `src/page/solve-captcha.ts`. browxai **does NOT bundle a
    solver** and **does NOT auto-purchase credits** — when the
    capability is on but no provider is configured, the tool returns a
    structured `{ok:false, error:"no captcha provider configured",
    hint:…}` rather than guessing. Supported challenge types:
    `recaptcha2`, `recaptcha3`, `hcaptcha`, `turnstile`, `image`. The
    agent is responsible for wiring the returned `solution` back into
    the page; we do NOT auto-submit. Solutions pass through the
    per-session secrets registry mask on egress. See
    [docs/tool-reference.md § Captcha solver delegation](docs/tool-reference.md#captcha-solver-delegation-capability-captcha)
    and [docs/threat-model.md](docs/threat-model.md).
- **`get_totp` / `get_credential` (capability `credentials`)** — pluggable
  hook into an operator-configured credentials / TOTP vault. Without this,
  agents driving real auth flows block on 2FA; baking seeds into the prompt
  defeats secrets-masking by leaking them into transcripts.
  Off-by-default; loud-warned at server boot. Provider matrix selected via
  `BROWX_CREDENTIALS_PROVIDER`: `oathtool` (default — self-managed seeds
  via `BROWX_OATHTOOL_SEEDS`, no paid dependency), `1password` (shells out
  to `op`), `bitwarden` (shells out to `bw`), `lastpass` (shells out to
  `lpass`), `none` (explicit no-op for testing the surface). Provider is
  **per-deployment, never bundled, never auto-installed** — a missing CLI
  surfaces a structured `{ok:false, error, hint}` with the install
  instruction per call (no startup crash). All shell invocations use fixed
  argv (no shell interpolation, account passed as a discrete argv
  element). 5-second per-call wall-clock so a hung CLI can't block
  dispatch. `get_credential` ADDITIONALLY requires the `secrets`
  capability — the looked-up password is auto-registered into the secrets
  registry under `<PASSWORD_<account>>` and masked across every egress
  sink; the return value carries `aliasName`, NEVER the cleartext
  password. Without `secrets`, the lookup refuses rather than leak. Same
  posture class as `eval` / `network-body` / `secrets`. See
  [docs/tool-reference.md § Credentials hook](docs/tool-reference.md#credentials-hook-capability-credentials)
  and [docs/threat-model.md](docs/threat-model.md).
- **Per-session artifact KV** — three new tools (`artifact_save`,
  `artifact_get`, `artifact_list`) for first-class save/get/list of
  session-scoped string or binary payloads (the "build your own library
  over time" loop). Before this lane, agents round-tripped scripts/files/
  blobs through `name_ref`/`name_region` — both ref-typed and a poor fit
  for raw bytes. Workspace-rooted at
  `$BROWX_WORKSPACE/.artifacts/<sessionId>/<name>`; name restricted to
  letters/digits/`._-` (no separators, no `..`, no leading dot —
  workspace-escape rejected). `encoding:"base64"` round-trips binary
  payloads faithfully. Capacity-bounded per session — **200 entries**
  AND **50 MiB total**; past either cap the oldest-write entry is evicted
  so a runaway loop can't exhaust the disk. Cleared on `close_session`
  (wiped subdir; sessions that never wrote an artifact leave no trace).
  Capability split: `artifact_save` → `action`; `artifact_get` /
  `artifact_list` → `read`. No new capability gate.
  See [docs/tool-reference.md § Per-session artifacts](docs/tool-reference.md#per-session-artifacts-artifact_save--artifact_get--artifact_list).
- **`clock`** — per-session virtual-clock control via CDP
  `Emulation.setVirtualTimePolicy`. Three modes: `freeze` pauses virtual time
  at `atIso` (or wall-clock now if omitted) so date-sensitive flows
  (renewal dates, "today" filters, scheduling, expiry edges) read a known
  instant; `advance` jumps the clock by `byMs` (relative, max 1 year) or to
  absolute `atIso` and re-pins; `release` resumes real time. Net-additive —
  one new tool under capability `action`. Persists across navigation
  (re-applied on main-frame `framenavigated` in case CDP drops it after a
  renderer swap). Independent of `network_emulate` / `cpu_emulate` — compose
  freely. In BYOB / `attached` session mode the policy stays in effect on the
  attached Chrome until released, reloaded, or the page is closed — surfaced
  as a `warning` on the result (a frozen wall-clock-looking page is a
  debugging trap). Also in the batch whitelist so agents can compose
  freeze → action → release in a single batch. See
  [docs/tool-reference.md § Clock control](docs/tool-reference.md#clock-control-clock).
- **HAR record / replay** — full-session reproducibility. Two new MCP tools
  + an additive `open_session` schema extension; all under capability `action`.
  - `start_har({path?, mode?, content?, urlFilter?})` — begin HAR recording on
    a live session via `context.routeFromHAR(path, {update:true})`. Default
    path `<workspace>/har/<session-id>-<ISO>.har`; workspace-escape rejected.
    Re-calling on an already-active recorder transparently flushes the prior
    one and swaps targets (`replacedPrior:true` on the result).
  - `stop_har()` — remove the recording route. Returns the reserved path; if
    the .har is already on disk and ≤ ~256 KB it's also inlined on the result.
  - `open_session({har:{path?, mode?, content?, urlFilter?}})` — wire HAR at
    context creation via Playwright's native `recordHar` (the blessed path
    when the agent knows up-front it wants a HAR for the whole session).
    Honoured on `persistent` + `incognito`; ignored on `attached` (consumer's
    Chrome is not-owned — `start_har` is the BYOB runtime path). Once wired
    this way, `start_har` refuses + `stop_har` reports `nativeRecord:true` —
    the native primitive can't be toggled off mid-session.
  - `open_session({hars:["a.har", …]})` — REPLAY HAR(s) against the new
    session. Each file is wired with `routeFromHAR(notFound:"fallback")`
    post-create — requests in the archive are served from it, anything
    missing falls through to live network. Workspace-rooted; a missing file
    errors (no silent fallback on a typo).
  - **Finalize timing** — Playwright writes the .har on `context.close()`,
    so the canonical flow is `start_har → drive → stop_har → close_session`
    → read the .har. Every result carries `finalizesOn:"close_session"` so
    the constraint is visible rather than implicit.
  - Both recording tools are in the batch whitelist so agents can compose
    `start_har → navigate → … → stop_har` in one call. See
    [docs/tool-reference.md § HAR record / replay](docs/tool-reference.md#har-record--replay-start_har--stop_har--open_sessionhar--open_sessionhars).
- **`perf_start` / `perf_stop` / `perf_insights`** — per-session performance
  tracing on top of CDP `Tracing.start` / `Tracing.end`. Closes the "this
  click took 4s — why?" diagnostic gap that the read-only tools (snapshot /
  screenshot / network slice) leave open: they show *what* happened, not
  *why* it was slow. Net-additive — three new tools under capability
  `action` (no new capability gate). `perf_start({categories?})` arms the
  trace (default categories mirror DevTools' Performance panel:
  `devtools.timeline`, `loading`, `blink.user_timing`, frame, latency);
  `perf_stop({path?})` flushes a chromium-format JSON file under
  `<workspace>/perf-traces/<sessionId>-<ts>.json` (or an explicit
  workspace-rooted `path`, escape-rejected) plus a one-glance inline
  summary; `perf_insights({tracePath})` reads the file and extracts
  structured long-tasks (≥50 ms blocking, top-50), layout-shifts (per-shift
  score), render-blocking resources (CSS / sync-JS critical-path with
  duration), LCP candidates, and navigation milestones (FP / FCP / DCL /
  load) relative to `navigationStart`. The file format is exactly what
  DevTools' Performance panel and `chrome://tracing` consume — round-trips
  with the broader chromium ecosystem. **Idempotent by design:**
  `perf_start` while a trace is already running cleanly restarts (in-flight
  events discarded); `perf_stop` without a matching start returns
  `notRunning:true` rather than erroring. All three are also in the batch
  whitelist so an agent can express `perf_start` → action → `perf_stop` →
  `perf_insights` as a single batch. BYOB / `attached` mode: `perf_stop`
  releases the trace buffer on the human's Chrome (also cleaned up by
  `close_session` on the way out). See
  [docs/tool-reference.md § Performance tracing](docs/tool-reference.md#performance-tracing-perf_start--perf_stop--perf_insights).
- **`extensions_*` + `extensions` capability** — per-session unpacked-
  Chromium-extension management. Five tools, all under the off-by-default
  `extensions` capability (same posture class as `eval` / `network-body` /
  `secrets`): `extensions_install({path})` loads an unpacked extension
  directory into the session's managed-profile launch (`--load-extension`
  + `--disable-extensions-except`), `extensions_list()` returns the loaded
  set (`[{id,name,version,path,enabled}]`), `extensions_reload({id})`
  re-parses the manifest and restarts the context, `extensions_trigger(
  {id,command?})` opens the extension's default popup in the active page
  (the keyboard-command branch returns a structured "not supported" with
  workaround hint — Chromium does not expose extension keyboard-command
  dispatch via CDP), `extensions_uninstall({id})` removes it. Workspace-
  rooted path safety (traversal / absolute-outside / files / missing
  `manifest.json` all reject). Headed + persistent sessions only —
  `incognito` (Chromium does not load unpacked extensions in incognito)
  and `attached`/BYOB (the human's Chrome is not-owned) refuse with
  structured errors and operator-facing hints. install / reload /
  uninstall **rebuild the underlying browser context** (Chromium does
  not support adding or removing extensions on a live context): refs and
  console / network / ws buffers reset; profile state on disk survives.
  Loud one-time warning at server boot when the capability is on,
  naming the trust posture (extensions can read every page and make
  arbitrary network requests — trust-equivalent to the agent's own
  action surface). See
  [docs/tool-reference.md](docs/tool-reference.md#extensions-registry-capability-extensions)
  and [docs/threat-model.md](docs/threat-model.md).
- **`generate_locator`** — bridge a session-internal `eN` ref (from
  `snapshot()` / `find()` / `plan()`) into a **Playwright-string locator
  expression** an adopter can paste verbatim into a `.spec.ts`. Returns
  `{ ok, playwright, stability, components }` (or a structured
  `{ ok:false, failure:{ kind:"ref-not-found" } }` — no throw). The emitted
  string is real Playwright: `page.getByTestId('save-btn')`,
  `page.getByRole('button', { name: 'Save' })`,
  `page.locator('main > table > tbody > tr:nth-child(4)')`. `stability` uses
  the same five-tier vocabulary `find()` already emits (high = testid OR
  role+name; medium = stable structural / text on stable role; low =
  positional / role-only). `components` is the structured breakdown of the
  parts the string is built from (`testid` / `role` / `text` / `css`) — for
  adopters who want to compose their own locator. Quote-escaping is paste-safe;
  emitted strings + component values pass through the secrets-registry mask on
  egress (same posture as `find().selectorHint`). Read-only — reuses
  capability `read`, no new gate. Also in the `batch` whitelist. See
  [docs/tool-reference.md § generate_locator](docs/tool-reference.md#generate_locator).
- **Download capture — `downloads_capture` / `download_get`** — the reverse
  direction of `upload_file`. Off-by-default per session; toggled on with
  `downloads_capture({on:true})`. While on, every page-initiated download
  fired during a subsequent action is persisted to
  `$BROWX_WORKSPACE/.downloads/<sessionId>/<prefix>-<sanitised-name>` and
  surfaced on the new additive field `ActionResult.downloads[{id,
  suggestedFilename, mimeType, sizeBytes, path}]`. Read the bytes back
  (base64) via `download_get({id})`, or pass `pathOnly:true` for just the
  metadata. Page-supplied filenames are sanitised before composing the on-disk
  name (separators / NULs / leading dots / control bytes stripped, length
  capped, all-stripped → `"download"`); the raw value is preserved on the
  entry as `rawSuggestedFilename` when sanitisation diverged. Workspace-escape
  rejected — same posture as `upload_file`. Net-additive: two new MCP tools
  under the existing **`file-io`** capability (no new capability) plus one
  additive `ActionResult` field that's absent unless capture is on and a
  download actually fired. When capture is off the listener cancels the
  Playwright temp artefact so a session that never opts in leaves no on-disk
  trace. Per-session state isn't persisted across `close_session` /
  `open_session`. Internally: `acceptDownloads:true` is now set on the
  Playwright context at creation for both managed and incognito sessions —
  prerequisite for the `download` event to fire; the off-by-default registry
  governs whether anything is persisted.
- **`export_playwright_script`** — trace-export sibling to `export_session_report`:
  lowers the session's recorded action trace into a runnable
  `@playwright/test` spec file (`.spec.ts` source). Each recorded step lowers
  to ONE Playwright call using the BEST stable `selectorHint` captured at the
  time of the call — tier-1 attribute → `page.locator(...)`, tier-2 role+name
  → `getByRole({ name })`, role-only / tier-5 → `getByRole()` with a
  `// TODO: fragile selector` comment above the line so the consumer SEES the
  brittle spots in-source. Coords-mode actions are not recorded by the action
  window, so the export never has to lower a non-replayable target. Requires
  an active recording (`start_recording` first); inspect-style — does NOT end
  the recording. With `path`, ALSO writes the source to a workspace-rooted
  `.spec.ts` file (path-traversal rejected — must resolve under
  `$BROWX_WORKSPACE`). Capability `read` (exports recorded state — dispatches
  no new action). Returns `{ ok, name, source, stats: { steps, handled,
  unhandled, fragile }, path?, bytes?, tokensEstimate }`. Tool reference:
  [docs/tool-reference.md § export_playwright_script](docs/tool-reference.md#export_playwright_script-path-session-).
- **`network_emulate` / `cpu_emulate`** — per-session network + CPU throttling
  via CDP (`Network.emulateNetworkConditions` / `Emulation.setCPUThrottlingRate`).
  Net-additive — two new tools under capability `action`.
  `network_emulate({offline?, latencyMs?, downloadBps?, uploadBps?, packetLoss?})`
  drives flaky-mobile / offline / 429-storm repros against a real backend;
  `cpu_emulate({throttleRate})` simulates a low-end device (rate 1 = none,
  4–6 = low-end mobile). Both reset on empty input (or `{offline:false}` /
  `{throttleRate:1}`), both persist across navigation (re-applied on
  main-frame `framenavigated`), both **compose** with `route_queue` — a
  route's `delayMs` stacks ON TOP of `network_emulate`'s `latencyMs`. In
  BYOB / `attached` session mode the override stays in effect on the attached
  Chrome until the operator resets DevTools or closes the page — surfaced as
  a `warning` on the result. Both tools are also in the batch whitelist so
  agents can compose throttle → action → reset in a single batch.
- **Per-primitive device emulation** — 7 sibling MCP tools, each setting ONE
  Playwright/CDP emulation knob on the live session (deliberately not bundled
  as `emulate({...})`): `set_locale`, `set_timezone`, `set_geolocation`,
  `set_color_scheme`, `set_reduced_motion`, `set_user_agent`, `grant_permissions`.
  All under capability `action`, all sit alongside the unchanged `set_viewport`.
  Per-session state lives on the `SessionEntry` and is re-applied to new tabs
  in the same context via `BrowserContext.on("page")`. Locale / timezone / UA
  use CDP (`Emulation.setLocaleOverride`, `Emulation.setTimezoneOverride`,
  `Network.setUserAgentOverride`) because Playwright's matching context options
  are creation-time-only; the CDP equivalents DO take effect mid-session. The
  other four use Playwright's stable mid-session mutators. BYOB / attached
  sessions surface a warning that CDP overrides persist on the human's Chrome
  after detach. See
  [docs/tool-reference.md § Device emulation](docs/tool-reference.md#device-emulation-set_locale--set_timezone--set_geolocation--set_color_scheme--set_reduced_motion--set_user_agent--grant_permissions).
- **Three-layer storage-state** — the previously deferred bulk-state ask,
  shipped as three layers so adopters don't have to round-trip a full blob to
  read one cookie. Capability split (no new gate): reads under `read`, writes
  under `action`.
  - **Layer 1 — bulk**: `dump_storage_state({path?})` wraps
    `BrowserContext.storageState()` and (optionally) writes the JSON to a
    workspace-rooted path (escape-rejected); `inject_storage_state({state, mode?})`
    applies a blob OR a workspace-rooted JSON path — `mode:"replace"`
    (default, via `setStorageState`, clears existing state) or
    `mode:"merge"` (cookies-only via `addCookies`, plus localStorage merge for
    the currently-loaded origin only — others are skipped + reported).
  - **Layer 2 — granular CRUD (15 tools)**: cookies `cookies_{get,set,list,delete,clear}`,
    localStorage `localstorage_{get,set,list,delete,clear}`, sessionStorage
    `sessionstorage_{get,set,list,delete,clear}`. Cookie writes require either
    `url` (recommended — derives domain/path/secure) OR both `domain`+`path`.
    localStorage/sessionStorage are origin-scoped + page-bound — the session
    must be navigated to the target origin first; calls on `about:blank` or a
    different origin reject with an explicit "navigate first" hint.
  - **Layer 3 — named auth-states (4 tools)**: `auth_save({name})`,
    `auth_load({name})`, `auth_list()`, `auth_delete({name})` — wraps layer 1
    with workspace-rooted JSON files at `$BROWX_WORKSPACE/.auth-states/<name>.json`.
    No parallel implementation; names restricted to letters / digits / `._-`
    (no separators, no `..`).
  - **`open_session` extension (additive)**: optional `storageState`
    (inline blob OR workspace-rooted JSON path) and `authState` (slot name)
    seed the new context's storage state at creation. Native primitive on
    incognito; on persistent it post-seeds AND clears the profile (loud-warned);
    ignored on attached/BYOB. Mutually exclusive.
  - **Security gap documented** — cookie *values* may carry credentials. The
    future secrets-masking pass will mask them on egress; this cycle
    ships unmasked. Treat dumps + saved named-states as sensitive.
- **`extract`** — structured, schema-driven data extraction. Closes a
  highest-leverage gap: every adopter currently rebuilds the
  same "parse this table into rows" loop on top of `snapshot()`. JSON-schema
  input (wire-compatible over MCP); deterministic mode lowers each property to
  a `find()`-style query (implicit: property name = query) or an explicit
  selector / attribute / DOM-property via the `x-browx-source` annotation;
  lists scope a per-row sub-schema to each match of an
  `x-browx-source.collection`. Returns `{ok, data, evidence:{refsUsed,
  selectorsUsed, partialMisses}, tokensEstimate}` — the schema is the contract,
  partial / required misses surface in `evidence.partialMisses` /
  `failure.partialMisses` rather than silently coercing into a malformed
  object. `mode:"llm-assisted"` is a typed-but-unimplemented seam reserved for
  a v0.2.x follow-up; the deterministic path is the model-agnostic ship. Under
  the `read` capability — no new capability. See
  [docs/tool-reference.md](docs/tool-reference.md#extract).
- **`register_secret` + `secrets` capability** — per-session sensitive-data
  registry with dispatch-side materialisation and global egress masking. The
  agent registers a secret with an uppercase alias (`PASSWORD`, `OTP`,
  `SESSION_TOKEN`); subsequent `fill({value:"<NAME>"})` / `press({key:"<NAME>"})`
  substitute the real value at Playwright dispatch, while every egress sink
  (`ActionResult.network`, `network_read`, `network_body`, `ws_read`,
  `console_read`, `snapshot`, `find`, `text_search`, `plan().evidence`,
  `inspect().styles`, `point_probe`, `verify_*` failure.actual,
  `act_and_diff().diff`, `watch`) rewrites occurrences of the real value
  back to `<NAME>` before returning to the agent. Required
  for safely automating auth flows when transcripts are shareable. Composes
  with the existing URL sanitiser at the same boundary — both layers
  apply (URL-shape regex first, then literal real-value substring scan).
  Off by default; loud one-time warning at server boot + at first
  registration. `screenshot` is a partial sink: when the page's visible
  text contains a registered value, the result prepends a warning naming
  the affected aliases; pixel-level region-blur is a typed seam for v0.2.x.
  Base64 response bodies in `network_body` pass through unchanged
  (literal-substring scan can't match an encoded form). Capacity 32 secrets
  per session; optional `scope` URL-substring narrows dispatch-side
  substitution to prevent cross-origin leak. See
  [docs/tool-reference.md](docs/tool-reference.md#secrets-registry-capability-secrets)
  for the per-sink masking matrix and limitations,
  [docs/threat-model.md](docs/threat-model.md) for the threat-model entry.
- **`plan` / `execute`** — separate intent capture from dispatch. `plan` resolves
  a natural-language query + verb to a serialisable `ActionDescriptor` (bound
  `ref`, verb args, evidence, expiry) without dispatching; `execute` re-resolves
  the ref via the existing stable-key scheme and runs the verb's action.
  Refuses with structured `reason: "expired" | "ref-gone" | "invalid"` so caches
  / self-healing flows can re-plan deterministically. Supported verbs: `click`,
  `fill`, `hover`, `press`, `select`. `plan` is `read`; `execute` is `action`
  AND enforces the underlying verb's capability. See
  [docs/tool-reference.md](docs/tool-reference.md#plan-query-verb-verbargs-contextref-confidencefloor-ttlms-session---execute-descriptoropts-).
- **`verify_*` family** — assertive read primitives that fail-emit (`ok:false`
  + `failure:{source,kind,expected,actual,evidence?}`) when an assertion
  doesn't hold, so agent loops terminate deterministically instead of relying
  on the LLM eyeballing a snapshot. The fail-emitting sibling of permissive
  `wait_for`. Six tools, all under capability `read`:
  - `verify_visible` — element is currently visible (with a one-word reason
    on failure: `display:none` / `visibility:hidden` / `opacity:0` / zero-
    sized / off-screen / missing).
  - `verify_text` — element's visible text matches (default substring + case-
    insensitive; `exact:true` flips to case-sensitive equality).
  - `verify_value` — form-control's current DOM value matches.
  - `verify_count` — exactly `n` elements match a `selector` or visible
    `text` (grid/list invariants without re-walking the tree).
  - `verify_attribute` — element's HTML attribute matches (or, with `value`
    omitted, asserts presence) — `aria-*` / `data-*` / `disabled` / role
    state that doesn't surface as visible text.
  - `verify_predicate` — composed-predicate check over a caller-supplied
    `data` bag. **Fixed vocabulary, NOT arbitrary JS**: predicate `kind` is a
    fixed enum (`equals`, `notEquals`, `contains`, `notContains`, `gt`, `lt`,
    `gte`, `lte`, `between`, `matches`, `exists`, `and`, `or`, `not`) and
    `key` is a dotted accessor restricted to an allow-listed root set
    (`actionResult`, `snapshot`, `element`, `value`, `expect`). The agent
    supplies *data*; the *vocabulary* is server-owned. `eval_js` (gated
    behind `eval`) remains the only arbitrary-JS path.
- **Shared predicate vocabulary** (`src/util/predicates.ts`) — single source
  of truth used by both `verify_predicate` and `batch.expect`, so the
  semantic primitives stay aligned across the assertive and per-batch-call
  assertion surfaces.
- **Per-session `dialogPolicy` + `set_dialog_policy`** — first-class handling
  for `alert` / `confirm` / `prompt` / `beforeunload`. Without a policy a
  fired dialog blocks every subsequent browser event (the session deadlocks);
  browxai now installs `page.on('dialog')` on every page across all session
  modes (persistent / incognito / attached) and routes each fire through the
  session policy. Modes: `accept`, `dismiss`, `accept-prompt-with:<text>`,
  and `raise` (DEFAULT — dismisses server-side so the page never deadlocks
  AND fails the next action with `failure:{source:"app", hint:"unhandled
  dialog — set dialogPolicy"}` so a dialog can't silently change app state
  under an unaware caller). Set at `open_session({dialogPolicy})`; mutate
  at runtime with `set_dialog_policy({mode, text?})`. Fired dialogs surface
  on `ActionResult.dialogs[]`. Additive; default keeps pre-existing callers
  safe (no silent auto-accept). Capability: `action`.

## [0.1.0] - 2026-05-20

First public release. The stable tool surface is frozen at this version.

### Added

- **MCP browser-control server** over stdio — Playwright/CDP transport, owned end to end.
- **Read tools** — `snapshot` (accessibility tree + DOM-walk, stable `eN` refs),
  `find` (natural-language → ranked candidates with `stability` / `actionable` / `bbox`),
  `text_search`, `inspect`, `console_read`, `network_read`, `ws_read`, `screenshot`,
  `sample`, `watch`, `point_probe`.
- **Action tools** — `navigate`, `click`, `fill`, `press`, `hover`, `select`,
  `choose_option`, `wait_for`, `scroll`, `go_back`/`go_forward`, `set_viewport`,
  `tab_visibility`, `shortcut`, `batch`, `act_and_sample` — each returning a
  structured `ActionResult`.
- **Sessions & config** — per-session isolated contexts (`persistent` / `incognito` /
  `attached`), `open_session` / `close_session` / `close_sessions` / `list_sessions`,
  and an MCP-driven config store (`get_config` / `set_config` / `reset_config`).
- **Security model** — capability gating (`read,navigation,action,human` by default;
  `eval`, `network-body`, `clipboard`, `file-io`, `byob-attach` opt-in),
  an origin allow/blocklist, confirmation hooks, a hard anti-wedge deadline on every
  call, and default-on redaction of credential-bearing URLs in captured traffic.
- **Anti-wedge recovery** — a per-session wedge detector: after repeated
  anti-wedge timeouts on one session, results carry `sessionWedged: true` plus a
  discard-and-reopen hint so an agent stops retrying a dead session. Tool
  descriptions and error/hint text spell out retry-once vs. discard-the-session
  vs. raise-`timeoutMs`.
- **`file-io`** — `upload_file` (Playwright `setInputFiles`).
- **Gestures, route mocking & compound tools** — `drag` / `double_click` /
  `mouse_*`, network route mocking (`route` / `route_queue` / `unroute`),
  `act_and_diff`, `act_and_wait_for_network`, `poll_eval` (capability `eval`),
  `screenshot_region`, named visual regions, `cross_session_sample`,
  `export_session_report`, `profile_snapshot` / `profile_restore` — part of the
  stable surface under their natural capabilities (`action` / `read` / `human`).
- **Harness adapters** (`harness/`) — ready-to-use setup for Claude Code, Codex,
  and Pi: MCP-server registration per harness plus a portable "driving browxai
  well" Agent Skill.

[0.38.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.38.1
[0.37.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.37.0
[0.36.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.36.0
[0.35.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.35.0
[0.34.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.34.0
[0.33.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.33.1
[0.33.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.33.0
[0.32.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.32.1
[0.32.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.32.0
[0.31.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.31.0
[0.30.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.30.0
[0.29.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.29.1
[0.29.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.29.0
[0.28.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.28.0
[0.27.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.27.0
[0.26.3]: https://github.com/kalebteccom/browxai/releases/tag/v0.26.3
[0.26.2]: https://github.com/kalebteccom/browxai/releases/tag/v0.26.2
[0.26.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.26.1
[0.26.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.26.0
[0.25.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.25.0
[0.24.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.24.0
[0.23.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.23.0
[0.22.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.22.0
[0.21.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.21.0
[0.20.2]: https://github.com/kalebteccom/browxai/releases/tag/v0.20.2
[0.20.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.20.1
[0.20.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.20.0
[0.19.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.19.1
[0.19.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.19.0
[0.18.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.18.0
[0.17.3]: https://github.com/kalebteccom/browxai/releases/tag/v0.17.3
[0.17.2]: https://github.com/kalebteccom/browxai/releases/tag/v0.17.2
[0.17.1]: https://github.com/kalebteccom/browxai/releases/tag/v0.17.1
[0.17.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.17.0
[0.16.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.16.0
[0.15.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.15.0
[0.14.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.14.0
[0.13.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.13.0
[0.12.0]: https://github.com/kalebteccom/browxai/releases/tag/v0.12.0
