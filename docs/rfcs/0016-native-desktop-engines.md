# RFC 0016: Native desktop engines (`macos-app`, `windows-app`, `linux-app`)

**Date:** 2026-11-30
**Status:** Implemented. The shared desktop policy and substrates, the macOS Swift helper, the Linux X11 and AT-SPI2 helper, the Linux Wayland portal backend and the Windows UIA helper are in main. The macOS helper passed a live signed and notarized read, capture and out-of-target refusal run on 2026-12-02 (macOS 26.5.0 arm64), and the Linux X11 helper is verified on Xvfb in CI. Remaining: live macOS frontmost input, a live run of `test/keystone/macos-app.keystone.test.ts` (the file exists and has not run live), the D15 three-app budget table, the Windows runtime on hardware, the Wayland runtime on a real compositor, helper release pins (`HELPER_PINS` is `null` for all three targets), and evidence parity (S5).
**Amended by:** [RFC 0025](0025-desktop-app-permissions.md) (2026-12-07, slices P1 to P8 shipped in 0.29.0): default open-with-prompt, the Permanent Allow and Permaban lists, a built-in non-removable ban list. It replaces the G1 default deny and changes D4 to D6 when `Browxai.app` runs.
**Trigger:** Owner directive, 2026-11-30: browxai's main priority is full computer use. That means desktop apps on macOS, Windows and Linux, phones (iOS and Android) and browsers, so that browxai can control a plain OS app with no CDP, Electron or WebDriver endpoint. Today the README and the roadmap's "Not planned" list say the opposite for desktop apps. This RFC specifies the desktop half and records how it fits the phone and browser halves.

## What this is for

An agent drives a desktop application the way a person does: it reads the window, finds a control by what it is called, clicks it, types into it, and the session becomes evidence a person can check. The app is any app the operator allows: a Cocoa or SwiftUI app on a Mac, a Win32, WPF, WinUI or UWP app on Windows, a GTK or Qt app on Linux.

The design extends what RFC 0008 built for phones. A desktop app has an accessibility tree, so it composes into the same `A11yNode` tree `snapshot` returns, with the same `[ref=eN]` refs, the same re-resolve-before-every-action rule and the same `ActionResult`. An agent skill written for a browser or a phone transfers, and one verifier reads every kind of session.

The reach is larger than any engine browxai has shipped. A desktop session acts on the operator's own machine, signed in as the operator, next to every other app they have open. Most of this RFC is about what the engines refuse to do.

## Measured facts

Read from the tree at the v0.22.0 release commit. Nothing below was run.

- Eight engine kinds are registered through `registerEngine(...)` in `src/engine/register-engines.ts`: `chromium`, `firefox`, `webkit`, `android`, `safari`, `ios-app`, `android-app`, `electron`.
- `EngineEntry` (`src/engine/registry.ts`) carries a kind, a capability row (sub-interfaces, `deep`, optional `refusedTools`), one optional `requiresCapability`, `makeAdapter`, `makeSubstrates` and `postWire`. A new engine is a new adapter module plus one barrel line.
- The engine gate (`src/engine/tool-gate.ts`) has three dimensions: a tool that declares `deep: true` refuses on an engine with `deep: false` (31 registrations in `src/tools` declare `deep: true`), a tool whose sub-interface the engine omits refuses, and a tool named in `refusedTools` refuses. Each returns `{error, hint}`.
- `ios-app` and `android-app` declare `lifecycle`, `navigation`, `snapshot`, `input`, `capture` and `element`, and omit `network`, `storage`, `script`, `emulation` and `page`, with `deep: false`. Both require `native-device` at session creation.
- `NativeDriver` (`src/engine/native-types.ts`) has `hierarchy`, `screenshot`, `findByIdentifier`, `setValue`, `typeText`, `tap`, `swipe`, `pinch`, `pressButton`, `openUrl`, `foregroundApp` and `close`. It has no window, no mouse button, no hover, no key chord and no scroll at a point. `NativePlatform` is `"ios" | "android"`.
- The `app_*` and `device_*` tools declare `native-device`. A tool declares one capability.
- On a native session `ActionResult.structure` is always empty (`nativeResult` in `src/page/native-actions.ts`), `act_and_diff` calls `requirePage` and throws, and a `.browx` recording carries actions and annotations only (`ReplaySession.attachSources` returns early with no `Page`).
- Registered secrets never materialise on a native engine. `nativeScopeUrl` gives a native session an `app://<id>/` scope that `SecretRegistry.materialize` can match.
- The `ios-app` device path (RFC 0014) has a per-session rate limiter (`src/engine/adapters/ios/device-limits.ts`), an app guard behind the `native_device_app` confirm hook, and a foreground fence. It has not run on hardware.
- RFC 0012 records that browxai calls no `CGEvent`, no accessibility API, no `osascript` and no `screencapture`, and holds no Accessibility or Screen Recording grant. The signed app's only entitlement is `allow-jit`, on the bundled `node`.
- CI is Woodpecker on Linux, with `node:22-bookworm` and `node:26-bookworm` images. There is no macOS runner and no Windows runner.
- The `electron` engine is the only desktop engine. It attaches over CDP and needs the app to have been started with a debugging port.

## What exists to build on

| Need                                                        | In the repo                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Pluggable engine with a session-creation capability gate    | `registerEngine`, `EngineEntry.requiresCapability`                             |
| Structural refusals for whole tool families                 | sub-interface omission, `deep: false`, `refusedTools`                          |
| Tree to `A11yNode`, identifier-anchored refs, re-resolution | `src/page/native-hierarchy.ts`, `src/page/refs.ts`, `src/page/native-query.ts` |
| Region crop of a PNG frame                                  | `src/page/native-png-crop.ts`                                                  |
| An app policy that asks a person                            | `NativeAppGuard`, the `native_device_app` hook in `src/policy/confirm.ts`      |
| Per-session rate limits                                     | `src/engine/adapters/ios/device-limits.ts`                                     |
| A foreground fence                                          | the `ios-app` device driver                                                    |
| Doctor rows over an injectable runner                       | `CommandRunner` in `src/cli/doctor-macos-app.ts`                               |
| A signed macOS identity                                     | `Browxai.app` from RFC 0012                                                    |
| A stdio client reaching that identity                       | `browxai bridge` from RFC 0013                                                 |

## Scope

In scope:

- Three engine kinds, one per OS, sharing one driver port and one policy layer.
- macOS first (Phase 1), Windows second (Phase 2), Linux third (Phase 3).
- Reading the accessibility tree of an allowed app, acting on its elements, pointer and keyboard input into its windows, window screenshots, launching and attaching, and the guard rails around all of it.

Out of scope:

- Defeating bot detection, anti-automation checks or CAPTCHAs in any app. Desktop input is sent as synthetic input where the OS marks it so, and browxai never hides that.
- Driving OS permission prompts, login windows, password dialogs, elevation prompts or privacy settings.
- Running anything as root or Administrator, or asking for elevation.
- Full-screen recording of the desktop by default.
- Changing the `electron` engine. Electron apps stay on it (D18).
- Mobile and browser engines. Section 13 records their gaps and which plans own them.

## 1. Engine shape

### 1.1 Three kinds

`EngineKind` gains `macos-app`, `windows-app` and `linux-app`, with `ENGINE_KINDS` and the `eslint.config.js` mirror. Each kind registers on every OS, and a session on the wrong OS refuses with `<kind>-os-unsupported`, naming the host OS. A server can hold a desktop session next to browser and phone sessions, as it already holds several engines.

The capability row is the same for all three:

| Sub-interface                                       | Declared | Why                                                                                                                          |
| --------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `lifecycle`                                         | yes      | launch, attach, close                                                                                                        |
| `navigation`                                        | yes      | mandatory; every navigation tool refuses by name (section 4)                                                                 |
| `snapshot`                                          | yes      | the OS accessibility tree                                                                                                    |
| `input`                                             | yes      | element actions, pointer, keyboard                                                                                           |
| `capture`                                           | yes      | window screenshots                                                                                                           |
| `element`                                           | yes      | resolve a ref against a fresh tree; runs `verify_*`                                                                          |
| `network`, `storage`, `script`, `emulation`, `page` | no       | a desktop app has no protocol tap, no web storage, no scriptable context browxai may enter, no emulation, no Playwright page |

`deep: false`. `refusedTools` names `navigate`, `go_back`, `go_forward`, `set_viewport` and `act_and_diff` (section 4).

### 1.2 The desktop driver port

A new leaf, `src/engine/desktop-types.ts`, beside `native-types.ts`, with no vendor types:

- `DesktopPlatform = "macos" | "windows" | "linux"`.
- `DesktopNode`: the `NativeNode` fields plus `role` (the platform's raw role or control type), `subrole`, `secure` (a password field), `windowId` and `pid`. The snapshot substrate maps it to `A11yNode` in one place, as `native-hierarchy.ts` does for phones.
- `DesktopWindow`: `windowId`, `pid`, `title`, `frame`, `onScreen`, `focused`, `minimized`.
- `DesktopApp`: the platform identity (section 2.1), `pid`, `name`, `frontmost`.
- `DesktopDriver`: `hello()`, `apps()`, `launch(id)`, `quit(id)`, `windows(pid)`, `focusWindow(windowId)`, `tree(pid, windowId, budget)`, `find(query)`, `act(elementPath, action)`, `setValue(elementPath, text)`, `pointer(event)`, `keys(chord)`, `text(string)`, `scroll(at, dx, dy)`, `frontmost()`, `hitTest(point)`, `captureWindow(windowId)`, `humanIdleMs()`, `close()`.

Desktop gets its own handle, `desktop?(): DesktopSessionHandle` on the session, with a `requireDesktop` assertion that mirrors `requireNative`. Reusing `native?()` would put window and pointer members on a phone handle that has neither. The two handles share `NativeNode`, `NativeRect` and the ref rules.

### 1.3 Where the OS work runs

The OS calls run in a small native **helper** per OS, outside Node, reached over a local socket or pipe with one protocol: newline-delimited JSON-RPC 2.0, one method per `DesktopDriver` member, plus `hello` for the protocol version and the permission state. The daemon owns policy and the tool surface. The helper owns the OS calls and the last-moment checks (the foreground fence and the hit test, section 8), because a check made in the same process, immediately before the event is posted, leaves the shortest window for focus to move.

A fake helper that speaks the same protocol over an in-memory stream is the unit-test seam on every OS. Section 5.4 explains why a helper and not an addon on macOS, and D19 covers the Windows and Linux helper.

## 2. Target model

### 2.1 Identity per OS

| OS      | App identity the allowlist matches                                                                                                 | Read from                                                 |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| macOS   | bundle identifier, exact, compared without regard to case                                                                          | `NSRunningApplication.bundleIdentifier`                   |
| Windows | `aumid:<AppUserModelID>` for packaged apps, `path:<full image path>` for desktop apps, exact, both compared without regard to case | `GetApplicationUserModelId`, `QueryFullProcessImageNameW` |
| Linux   | `exe:<absolute path of /proc/<pid>/exe>`, or `desktop:<desktop file id>` when the app was launched from one                        | `/proc`, the launch record                                |

A pid alone is never an identity. `open_session` may name a pid only to choose between running instances of an allowed app: the engine resolves the pid to its identity first and checks the allowlist against that. A window title is never an identity, because the app's content sets it.

### 2.2 Choosing the target

- **The operator sets the ceiling.** `BROWX_DESKTOP_APPS` is a comma-separated allowlist of identities in the forms above. Unset or empty refuses every desktop session with `desktop-app-not-allowlisted`. `BROWX_DESKTOP_APP` names a default target from the list.
- **The agent selects within it.** `open_session` gains one optional field, `app: { id?, pid?, window?: { title?, index? }, launch? }`. `id` must be on the list (an off-list id goes to the confirm hook, D5). `window.title` matches a window title exactly and `index` picks by order, both only among the target app's own windows. `launch: true` starts the app if no instance runs.
- **No config-store key.** None of these variables becomes a `set_config` key, as RFC 0014 section 1 rules for the phone settings. If one is added later, `src/util/config-ceiling.ts` bounds it so a saved layer can only narrow it.
- **No agent-supplied arguments.** A launch never takes command-line arguments, environment or a working directory from a tool call. An operator who needs them sets them per app in `BROWX_DESKTOP_LAUNCH_<n>` entries (S3 decides the exact form).

### 2.3 Window scoping, default deny

A session is bound to one app process. By default it reads and acts on that process's windows only: `snapshot` walks the target window (or every window of the app with `scope: "app"`), `screenshot` captures the target window, and input is refused anywhere outside the target app's windows. Another app's window, the desktop, the menu bar or task bar outside the app's own menus, the Dock, notification banners and system dialogs are out of reach. The app's own sheets, menus and dialogs are in reach because they belong to its process; the hit test (section 8) checks the pid, not the window.

### 2.4 Attach and launch

| Case                                          | Default                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Attach to a running app on the list           | allowed                                                                                                              |
| Launch an app on the list                     | allowed, counted against the launch limit                                                                            |
| Attach to or launch an app off the list       | the `native_desktop_app` confirm hook, every time. No human channel means refused. `approve_actions` cannot grant it |
| An app on the high-reach list (section 8, G4) | refused unless listed exactly, then confirmed at every session open                                                  |
| Quit                                          | polite quit only (the app may ask to save). Never a forced kill in v1                                                |

Closing a session leaves the app running unless the session launched it and the operator set `BROWX_DESKTOP_QUIT_ON_CLOSE=1`.

## 3. Snapshot, refs and budgets

### 3.1 Mapping

Each helper reports the platform's raw role. The substrate maps it to an ARIA-style role in one table per OS and keeps the raw role on the node's `tag`, as the `ios-app` mapping does.

| A11yNode role            | macOS (AX role)                                | Windows (UIA control type)              | Linux (AT-SPI role)                  |
| ------------------------ | ---------------------------------------------- | --------------------------------------- | ------------------------------------ |
| `button`                 | `AXButton`                                     | `Button`                                | `push button`                        |
| `checkbox`               | `AXCheckBox`                                   | `CheckBox`                              | `check box`                          |
| `radio`                  | `AXRadioButton`                                | `RadioButton`                           | `radio button`                       |
| `textbox`                | `AXTextField`, `AXTextArea`                    | `Edit`, `Document`                      | `text`, `entry`                      |
| `textbox` with `secure`  | subrole `AXSecureTextField`                    | `Edit` with `IsPassword`                | `password text`                      |
| `text`                   | `AXStaticText`                                 | `Text`                                  | `label`, `static`                    |
| `combobox`               | `AXPopUpButton`, `AXComboBox`                  | `ComboBox`                              | `combo box`                          |
| `menuitem`               | `AXMenuItem`, `AXMenuBarItem`                  | `MenuItem`                              | `menu item`                          |
| `list` / `listitem`      | `AXList` / its children                        | `List` / `ListItem`                     | `list` / `list item`                 |
| `table` / `row` / `cell` | `AXTable`, `AXOutline` / `AXRow` / `AXCell`    | `DataGrid`, `Table` / `DataItem` / cell | `table` / `table row` / `table cell` |
| `tab` / `tablist`        | `AXRadioButton` in `AXTabGroup` / `AXTabGroup` | `TabItem` / `Tab`                       | `page tab` / `page tab list`         |
| `link`                   | `AXLink`                                       | `Hyperlink`                             | `link`                               |
| `slider`                 | `AXSlider`                                     | `Slider`                                | `slider`                             |
| `dialog`                 | `AXSheet`, `AXWindow` with dialog subrole      | `Window` with `IsDialog`                | `dialog`                             |
| `window`                 | `AXWindow`                                     | `Window`                                | `frame`, `window`                    |
| `generic`                | `AXGroup`, `AXScrollArea`, unknown             | `Pane`, `Group`, `Custom`               | `panel`, `filler`, unknown           |

`name` comes from the title, label or description in that order (`AXTitle`, `AXDescription`; UIA `Name`; AT-SPI `Name`). `value` from `AXValue`, UIA `ValuePattern.Value`, AT-SPI `Text` or `Value`, and never from a `secure` node (section 9).

### 3.2 Refs

The tier-1 selector is the developer-set identifier: `AXIdentifier` on macOS (SwiftUI `accessibilityIdentifier`, AppKit `NSAccessibility` identifier), `AutomationId` on Windows, the AT-SPI accessible id on Linux (verify which toolkits set it). With an identifier the path is left out of `elementKey`, so a ref survives a layout move. Without one the path key applies and the ref is snapshot-local. Every action re-resolves the ref against a fresh tree of the target window immediately before it dispatches. Zero matches refuses with `stale-element`. More than one match refuses and names the count. These are RFC 0008 section 3's rules, unchanged. `find` emits `[identifier="…"]` as its tier-1 hint and `role=button[name="Save"]` below it.

Many desktop apps set few identifiers. `snapshot` reports the share of interactive nodes that carry one, as `android-app` already warns when an app is thin on testIDs.

### 3.3 Budgets

A desktop tree can be large: an IDE window holds thousands of nodes, and each attribute read on macOS and Windows is a cross-process call. No number below is measured. They are starting points for review (D15), and S2 measures them on three apps.

- One window by default. `scope: "app"` walks every window of the app.
- At most 1,500 nodes, depth 40, 2,000 ms. Whichever is hit first stops the walk and the result carries `truncated: { reason, nodes, ms }`.
- Off-screen and zero-size nodes are pruned unless `includeHidden: true`.
- Batched reads: `AXUIElementCopyMultipleAttributeValues` on macOS, a UIA `CacheRequest` with `TreeScope_Subtree` on Windows, AT-SPI `GetChildren` with state and role in one pass on Linux.
- A per-call timeout on every OS call (`AXUIElementSetMessagingTimeout` on macOS), so one hung app does not hang the helper.
- The operator raises the ceiling with `BROWX_DESKTOP_MAX_NODES` and `BROWX_DESKTOP_MAX_SNAPSHOT_MS`. A tool call may lower it and never raise it.

## 4. Tool mapping

The bias is RFC 0008's: a tool whose meaning survives keeps its name, schema and `ActionResult`.

| Tool                                                                                                                                                 | Desktop engines                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`, `find`, `text_search`, `find_feedback`                                                                                                   | run, over the target window's tree                                                                                                                              |
| `click`, `double_click`                                                                                                                              | run. Element action first (press), then a pointer click at the freshly resolved centre (section 5.2)                                                            |
| `hover`, `mouse_move`, `mouse_down`, `mouse_up`, `mouse_wheel`, `drag`                                                                               | run, pointer input inside the target window only                                                                                                                |
| `fill`                                                                                                                                               | runs. Element-scoped set-value first, typed text second. Refuses into a `secure` field unless the value is a registered secret (section 9)                      |
| `press`, `shortcut`                                                                                                                                  | run, with the platform key vocabulary. `shortcut` copy, cut and paste also need `clipboard`, as today                                                           |
| `select`, `choose_option`                                                                                                                            | run on a `combobox` through its own menu, S3                                                                                                                    |
| `scroll`                                                                                                                                             | runs: scroll-into-view by element action where the platform has one, wheel at a point otherwise                                                                 |
| `wait_for`                                                                                                                                           | runs, polling the tree within the snapshot budget                                                                                                               |
| `verify_visible`, `verify_text`, `verify_value`, `verify_attribute`, `verify_count`, `verify_predicate`                                              | run through the element port                                                                                                                                    |
| `screenshot`, `screenshot_region`                                                                                                                    | run, window-scoped PNG. Region crops the window frame. `jpeg` refuses, as on phones                                                                             |
| `screenshot_marks`                                                                                                                                   | refuses in v1 (drawing needs a PNG encoder browxai does not bundle), S5                                                                                         |
| `name_ref`, `list_named_refs`, `record_annotate`, `start_recording`, `end_recording`                                                                 | run                                                                                                                                                             |
| `navigate`, `go_back`, `go_forward`                                                                                                                  | refused by name. A desktop app has no address and no history browxai may drive. A deep link into another app is a launch, and launches go through the allowlist |
| `set_viewport`                                                                                                                                       | refused by name. Resizing the operator's window is a later decision                                                                                             |
| `act_and_diff`                                                                                                                                       | refused by name: it diffs a DOM. Section 10 adds the tree diff to every action result                                                                           |
| `eval_js`, `poll_eval`                                                                                                                               | refused (`script` omitted)                                                                                                                                      |
| `network_read`, `network_body`, `network_emulate`, `route`, `route_queue`, `unroute`, `start_har`, `ws_*`, `sw_*`, `workers_*`                       | refused (`network` omitted or `deep: false`)                                                                                                                    |
| `cookies_*`, `localstorage_*`, `sessionstorage_*`, `idb_*`, `caches_*`, `dump_storage_state`, `inject_storage_state`, `auth_*`                       | refused (`storage` omitted)                                                                                                                                     |
| `set_locale`, `set_timezone`, `set_geolocation`, `set_color_scheme`, `set_reduced_motion`, `set_user_agent`, `grant_permissions`, the policy setters | refused (`emulation` omitted). These are OS settings that outlive the session                                                                                   |
| `touch_*`, `gesture_swipe`, `gesture_pinch`                                                                                                          | refused: no touch pipeline. Trackpad gestures have no public injection API on macOS                                                                             |
| `pdf_save`, `frames_list`, `shadow_trees`, `dom_export`, `element_export`, `page_archive`, the CDP-deep family                                       | refused (`page` omitted, `deep: false`)                                                                                                                         |

Every refusal is the standard engine envelope from the gate, `{error, hint}`, naming the engine and the missing sub-interface or the reason. No handler gains an engine branch.

**New tools**, gated on `native-desktop` (D3), because the `app_*` family is gated on `native-device` and one tool has one capability:

- `desktop_app_list`: running apps on the allowlist, with pid and frontmost flag, and a count of running apps off the list with no names.
- `desktop_app_launch({ id })`, `desktop_app_quit({ id })`: under the allowlist, the confirm hook and the limits.
- `desktop_window_list({ session? })`: the target app's windows.
- `desktop_window_focus({ window?, session? })`: raise and focus one of the target app's windows, and grant it to the session's window lock (G5). This is the only tool that moves focus on purpose (G6). It answers `ok: true` only once the window has the key focus, else `desktop-window-focus-failed`.

## 5. `macos-app` (Phase 1)

### 5.1 Reading

`AXUIElementCreateApplication(pid)`, then `kAXWindowsAttribute`, `kAXChildrenAttribute`, `kAXRoleAttribute`, `kAXSubroleAttribute`, `kAXTitleAttribute`, `kAXDescriptionAttribute`, `kAXValueAttribute`, `kAXIdentifierAttribute`, `kAXEnabledAttribute`, `kAXFocusedAttribute`, `kAXPositionAttribute` and `kAXSizeAttribute`, batched. Windows are matched to capture targets through `SCShareableContent`: an `SCWindow` with the same owning pid, title and frame. The private call that maps an AX window to a window id is not used.

Apps built on Chromium (Electron, Chrome) expose a tree only after a client sets `AXManualAccessibility` or `AXEnhancedUserInterface` on them. The engine does not set either (D18): it changes the app's own behaviour and speed. The hint names the `electron` engine.

### 5.2 Acting

In this order, for every element-scoped action:

1. **Accessibility action.** `AXUIElementPerformAction` with `kAXPressAction`, `kAXShowMenuAction`, `kAXConfirmAction`, `kAXIncrementAction`, `kAXDecrementAction` or `AXScrollToVisible`. Set `kAXValueAttribute` for text and `kAXFocusedAttribute` for focus. These reach the element directly, move no cursor and need no focus change.
2. **Pointer or keyboard event at the element.** When the element has no usable action, `CGEventCreateMouseEvent` at the centre of the element's frame as just read, or `CGEventCreateKeyboardEvent` with `CGEventKeyboardSetUnicodeString` for text. Keyboard events go through `CGEventPostToPid` to the target pid. Whether pointer events through `CGEventPostToPid` reach a window reliably is unknown, so pointer events go through `CGEventPost` at the session event tap, after the fence and the hit test (section 8). Verify on a Mac.
3. **Coordinates** (`click({coords})`), always relative to the target window and refused outside it.

Text is sent in chunks of at most 32 characters. Before each chunk the helper runs the full G5 and G8 checks again, and stops with `desktop-focus-moved` if one fails after the first chunk, reporting how many characters were sent.

Launch: `NSWorkspace.urlForApplication(withBundleIdentifier:)` then `openApplication(at:configuration:)` with no arguments. Attach: `NSRunningApplication.runningApplications(withBundleIdentifier:)`. Quit: `NSRunningApplication.terminate()`, never `forceTerminate()`. Focus, only from `desktop_window_focus`: `kAXRaiseAction` on the window, `AXMain` and `AXFocused` on it, the app's `AXFocusedWindow` and `AXFrontmost`, then `NSRunningApplication.activate`. Activating first would bring the app's current key window forward, which on a multi-window app is the window the person was using. The helper then waits, bounded at 1.5 s over two attempts, for the window to become the frontmost app's key window, and refuses with `desktop-window-focus-failed` when it does not. The daemon confirms the move with a fresh `frontmost` read before it answers `ok: true`.

### 5.3 Capturing

`SCScreenshotManager.captureImage` with an `SCContentFilter(desktopIndependentWindow:)` for the target window, which needs macOS 14. `CGWindowListCreateImage` is deprecated from macOS 14 and is not used. The helper's minimum is macOS 14 (D26). Video, S5: `SCStream` for the one window into `AVAssetWriter`, `.mp4`, segmented per RFC 0008 section 5.

### 5.4 How the server reaches the OS: four options

| Option                                                                           | Which process macOS asks about and records the grant for                                                                                                                                | Signing and notarization                                                                                                                                                                                                                                                                                                                   | Verdict                                                                                                                   |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| **A. A signed helper app inside `Browxai.app`, run by launchd as its own agent** | The helper (its own bundle id). The prompt and the System Settings entry name it. A person switches it off in one place                                                                 | Signed with the same Developer ID team, hardened runtime, secure timestamp, no entitlements (verify that AX and ScreenCaptureKit need none outside the App Sandbox). Notarized in the same submission as the app. Its designated requirement names its bundle id and the team, so grants survive updates (RFC 0012, "The identity design") | **Recommended**                                                                                                           |
| B. A Node native addon loaded by the daemon                                      | Whichever program started Node: Terminal, an MCP client app, or `Browxai.app`. With an npm install the grant goes to Terminal or the client, and every program run from there shares it | Under the app's hardened runtime, an addon signed by the same team loads. RFC 0012 keeps `disable-library-validation` off, so a third-party prebuilt addon would not load. Per-Node-ABI and per-arch prebuilds                                                                                                                             | Rejected                                                                                                                  |
| C. `osascript` with System Events, `cliclick`, `screencapture`                   | The caller (Terminal or the client), plus an Automation grant for System Events                                                                                                         | Nothing to sign, and `cliclick` is a third-party binary browxai would ask the operator to install                                                                                                                                                                                                                                          | Rejected for the engine: hundreds of ms per call, no batched tree read, no stable identity. Fine for a one-off diagnostic |
| D. A small signed CLI spawned per call                                           | Same as B: the responsible process is the parent unless the child is started through launchd or Launch Services                                                                         | Same as A                                                                                                                                                                                                                                                                                                                                  | Rejected: the identity problem of B with process start cost per call                                                      |

Option A, in detail:

- **Bundle.** `Browxai.app/Contents/Library/LoginItems/Browxai Desktop Helper.app`, bundle id `com.kalebtec.browxai.desktop-helper`, `LSUIElement` true. A small Swift program built with plain `swiftc`, like the launcher.
- **Start.** An agent plist in `Contents/Library/LaunchAgents`, registered with `SMAppService.agent(plistName:)`, with a `Sockets` entry so launchd starts the helper when the daemon connects and the helper exits after 5 minutes idle. A helper started by launchd is its own responsible process, so the Accessibility and Screen Recording grants name it. Verify on a Mac. This is the same open question as RFC 0012 items 1 and 19, for a second binary.
- **Socket.** `~/Library/Application Support/Browxai/run/desktop-helper.sock`, mode 0600 in a 0700 directory.
- **Peer check.** The helper accepts a connection only from a process of the same user whose code signature satisfies the requirement of the app's bundled `node` (`identifier "com.kalebtec.browxai.node"` and the team). A development override, `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1`, read by the helper from its own environment, accepts an unsigned peer with a warning in the helper log (D9). It exists only in a helper compiled with `-D BROWXAI_DEV_UNSIGNED_PEER` that has no Team ID. The release build never passes that flag.
- **The npm install.** It has no helper. A `macos-app` session refuses with `macos-app-helper-missing` and says to install the app. RFC 0015's runtime does not carry the helper.
- **An MCP client.** A stdio client (a desktop chat app, an editor) starts `browxai bridge`, which relays to the app's daemon (RFC 0013). The daemon talks to the helper. The client app never holds Accessibility or Screen Recording.
- **A terminal.** `browxai call` from Terminal goes to the same daemon. Terminal holds no grant.
- **Development builds.** An ad hoc or Apple Development signed helper has a different requirement from the Developer ID build. Its grants are lost on every rebuild and are not shared with the release build (RFC 0012). Contributors grant a development helper by hand and expect to do it again.

### 5.5 Permissions preflight

- `hello` reports `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()` from inside the helper, which is the process that holds the grants.
- `browxai doctor` gains a `macos-desktop` group: helper present, signed, same team, version, Accessibility, Screen Recording, macOS version.
- The engine never triggers a permission prompt during a session. A session without Accessibility refuses with `macos-app-not-trusted`, and without Screen Recording `screenshot` refuses with `macos-app-no-screen-recording`. Both name the fix.
- `browxai desktop permissions`, a command the operator runs, asks the helper to call `AXIsProcessTrustedWithOptions` with the prompt option and `CGRequestScreenCaptureAccess()`. macOS shows its own prompt and the person answers it in System Settings. browxai never reads or writes the TCC database, never runs `tccutil`, and never drives System Settings (G9).
- Recent macOS releases ask again from time to time to confirm an app that captures the screen. The engine treats a lapsed grant like a missing one. Verify the current behaviour on macOS 26.

### 5.6 Build and test

- There is no macOS runner in CI, and none is planned here. The Swift helper is built and signed on the owner's Mac with the app, by `scripts/macos/build-app.sh` and `release-app.sh`, extended to sign the nested helper app inside out and `verify-app.sh` extended to check it carries no entitlement and the same team.
- CI runs everything above the helper on Linux: the policy layer, the protocol client against the fake helper, the role mapping from recorded helper output, every guard rail, every refusal, and the capability keystone (section 12).
- The real lane is manual, on the owner's Mac, with a fixture app built from `test/fixtures/desktop/macos/` (a small AppKit program with known identifiers) and one system app.

## 6. `windows-app` (Phase 2)

### 6.1 Reading and acting

- UI Automation through COM (`CUIAutomation8`): `ElementFromHandle` on the target top-level window, a `CacheRequest` for `ControlType`, `Name`, `AutomationId`, `BoundingRectangle`, `IsEnabled`, `IsOffscreen`, `HasKeyboardFocus`, `IsPassword`, `ProcessId`, `ClassName` and `FrameworkId`, walked in the control view.
- Element actions through patterns: `Invoke`, `Toggle`, `SelectionItem`, `ExpandCollapse`, `Value.SetValue`, `ScrollItem.ScrollIntoView`, `Scroll`. Pointer and keyboard input through `SendInput` (absolute virtual-desk coordinates, `KEYEVENTF_UNICODE` for text, scan codes for chords), after the fence and hit test. Windows marks `SendInput` events as injected, and browxai leaves that mark.
- Foreground: `GetForegroundWindow` and `GetWindowThreadProcessId`. Hit test: `WindowFromPoint` to the root window, then its pid, and UIA `ElementFromPoint`.
- Windows limits which process may take the foreground. `desktop_window_focus` uses `SetForegroundWindow` and UIA focus, and reports `windows-app-focus-denied` when the OS refuses. It does not work around the foreground lock.
- Launch: `IApplicationActivationManager::ActivateApplication` for an AUMID, `CreateProcessW` for an image path, with no arguments from the agent. Quit: `WM_CLOSE` to the app's top-level windows. Never `TerminateProcess` in v1.

### 6.2 Elevation and protected surfaces

- A helper at medium integrity cannot send input to, and cannot read some properties of, a window of a process at high integrity (UIPI). `SendInput` is then blocked without an error. The helper reads the target's integrity level (`GetTokenInformation` with `TokenIntegrityLevel`) at attach and refuses with `windows-app-elevated-target`.
- The helper never runs elevated and never declares `uiAccess`, which would need a signed binary in a protected folder and grants input into elevated windows.
- The UAC consent prompt, the sign-in screen and the Ctrl+Alt+Del screen are on the secure desktop, which a user-session process cannot reach. The engine also denies the credential prompt broker, Windows Security and the privacy pages of Settings (G9).

### 6.3 Capturing

`Windows.Graphics.Capture` with `IGraphicsCaptureItemInterop::CreateForWindow` for the target window (Windows 10 version 1903 and later). Windows draws a border around a captured window, and the engine keeps it on as a visible signal (D22). No border-less capture is requested.

### 6.4 The helper

- Written in Rust with the MIT and Apache-2.0 `windows` crate, one executable, D19. Named pipe `\\.\pipe\browxai-desktop-<user>` with a DACL that grants the current user's SID only and `PIPE_REJECT_REMOTE_CLIENTS`. RFC 0013 notes the daemon's own pipe has no access control today; the helper's pipe does not repeat that.
- Signed with Authenticode so SmartScreen and managed-device policies accept it. Windows asks for no permission for UI Automation or `SendInput`, so there is no grant to keep across updates.
- Distributed as a release artifact whose SHA-256 is pinned inside the npm package, installed by `browxai desktop helper install`, which checks the digest before it writes the file (D20).

### 6.5 The verification host

The owner has one Windows machine with documented SSH access, called the Windows verification host here.

- An SSH logon does not own the interactive desktop. UI Automation and `SendInput` need the console session of a signed-in, unlocked user. So the keystone runs as a scheduled task created with "run only when the user is logged on", started over SSH with `schtasks /run`, writing its results under the workspace, which SSH then reads.
- The screen stays unlocked for the run. A disconnected remote desktop session stops rendering and input. Verify on the host.
- Nothing about the host (name, address, user) goes into the repository or an evidence row.

## 7. `linux-app` (Phase 3)

### 7.1 Reading and acting

- AT-SPI2 over D-Bus: the accessibility bus address from `org.a11y.Bus.GetAddress`, applications under the registry root, `org.a11y.atspi.Accessible` for children, role, state, name and attributes, `Component` for extents, `GetAccessibleAtPoint` and `GrabFocus`, `Action.DoAction` for presses, `EditableText.SetTextContents` for values, `Text` and `Value` for reads. App pid from the bus name's credentials.
- Toolkits: GTK 4 exports AT-SPI itself, GTK 3 through the ATK bridge, Qt when accessibility is on (`QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1`), Chromium-based apps only with renderer accessibility forced on (and those go to `electron`). An app that exports no tree refuses `snapshot` with `linux-app-no-accessibility` and a hint naming its toolkit.
- Element actions work the same on X11 and Wayland, because they go over D-Bus.

### 7.2 Input and capture: X11 and Wayland

|                  | X11 (and Xwayland apps)                                                      | Wayland                                                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pointer and keys | XTest (`XTestFakeMotionEvent`, `ButtonEvent`, `KeyEvent`) from the helper    | the RemoteDesktop portal, with `ConnectToEIS` and libei where the portal offers it, after the person approves the portal's own dialog for that session |
| Foreground       | `_NET_ACTIVE_WINDOW` and `_NET_WM_PID`                                       | AT-SPI focus and active state                                                                                                                          |
| Hit test         | top-level window at the point, its `_NET_WM_PID`, and `GetAccessibleAtPoint` | `GetAccessibleAtPoint` only                                                                                                                            |
| Window capture   | `xcb_get_image` on the window, or its composite pixmap                       | the ScreenCast portal over PipeWire, after the person approves                                                                                         |
| Phase            | 3                                                                            | 3b                                                                                                                                                     |

The engine never uses `uinput` or tools built on it. They need root or the `input` group, and they reach every app below the compositor's own checks.

### 7.3 CI keystones: the first desktop engine CI can prove

The Woodpecker image (`node:26-bookworm`) can run a real desktop: an X server in memory, a session bus and the accessibility bus. A `linux-app` keystone step:

- installs `xvfb`, `dbus`, `at-spi2-core`, the GTK 3 ATK bridge and a fixture toolkit (package names to verify on bookworm), the way the browser steps install Playwright's OS libraries;
- builds the Rust helper in a `rust:bookworm` step with a cargo cache volume;
- runs `dbus-run-session -- xvfb-run -a pnpm test:keystone test/keystone/linux-app.keystone.test.ts`;
- drives a fixture app from `test/fixtures/desktop/linux/` with known accessible names and ids.

It proves, against a real tree and real XTest input: the capability gate, the allowlist refusal, attach and launch, `snapshot` with `[ref=eN]`, `find`, a `click` by element action and by pointer, `fill`, `press`, `verify_text`, a stale-ref refusal, an ambiguous-match refusal, the fence refusing input when another fixture window is in front, the hit-test refusal for an overlapping window, the rate limit, a window `screenshot` with the right size, and every structural refusal in section 4.

Wayland stays manual on a GNOME desktop, because the portal dialog needs a person. The CI box is held at the time of writing, so the step lands when it is released.

## 8. Security posture and guard rails

### 8.1 The capability

A new capability, **`native-desktop`, off by default, loud-warn**, in `Capability` and `ALL_CAPABILITIES`, with a `CAPABILITY_WARNINGS` row: "native-desktop is on: macos-app, windows-app and linux-app sessions read and act on the desktop apps you allow, with OS-level input. Remove native-desktop from BROWX_CAPABILITIES to turn it off." All three engines declare `requiresCapability: "native-desktop"`, so `open_session` refuses before anything connects to a helper. The five `desktop_*` tools declare it too. A `docs/threat-model.md` row and the AGENTS.md posture table row land in S1 with the keystone that proves the refusal.

`native-device` is not reused: its warning and threat-model row are written for phones, and an operator who allows a simulator should not have allowed their desktop. One capability covers all three OSes because a server runs on one OS (D2).

The capability alone opens nothing. A desktop session also needs `BROWX_DESKTOP_APPS` with the target on it, and the OS permissions granted to the helper.

### 8.2 Guard rails

Numbered for this RFC. All apply on every desktop engine.

**G1. App allowlist.** `BROWX_DESKTOP_APPS`, exact identities (section 2.1), no wildcard, no prefix. Unset refuses.

**G2. Window scoping, default deny.** Section 2.3. Reads, captures and input stay inside the target app's process.

**G3. Confirm hook.** A new `ConfirmHook`, `native_desktop_app`, in the default `BROWX_CONFIRM_REQUIRED` set and in `STRICTER_WHEN_ABSENT`. It holds a launch or attach of an app off the list and every session open on a high-reach app (G4). It asks a person through the existing confirm path. With no human channel it refuses. `approve_actions` cannot grant it, the same rule `native_device_app` has: the agent whose action the hook holds must not be the one that approves it.

**G4. High-reach apps.** A built-in list the operator cannot shorten, only override per app by listing it exactly, after which G3 confirms every session open: terminals and shells, script editors, browsers (they have their own engines and their own `byob_action` hold), password managers and keychain tools, system settings, installers and package managers, remote-access tools, and the OS's own security and account apps. A desktop session on a terminal is shell access, which no capability in this design grants.

**G5. Foreground fence and window lock.** Each session holds a window lock: one granted window of the target app, taken on the session's first window read and moved only by `desktop_window_focus`. The session never follows the focus to another window of the app, and every input request names the granted window (`target.windowId`, or `path.windowId` for element actions). Before every input event the daemon and the helper check that the frontmost app is the target pid, else `desktop-target-not-frontmost`, naming the frontmost app's identity only when it is on the list. They then check that the granted window is the app's key window, else `desktop-target-window-not-frontmost`; a helper that cannot name the key window refuses the same way. On macOS the key window is the app's `AXFocusedWindow` only (`AXMain` does not count), the frontmost app is read live from the accessibility server, and the granted window must also be the app's topmost on-screen normal-layer window in the window server list, skipping windows inside its own frame (its popups). The helper assigns a window server number to an AX window only when exactly one window server window matches it and no other AX window of the app shares that candidate; otherwise the window gets a synthetic `ax-<pid>-<index>` id, which is never granted to a session and which input refuses. The frontmost pid comes only from the accessibility server's focused application; a failed read refuses, and the workspace value is used only to recognize a protected system surface. The pointer hit test also refuses another full window of the same app over the point; a window inside the target's frame counts as the target's popup, so a small same-app window over the target is not caught. The topmost-window check may refuse safe input with Displays Have Separate Spaces or with an app's normal-layer auxiliary windows; it fails closed until measured on a Mac. The helper runs these checks, with the operator Stop and the human-first pause, immediately before every posted event or down/up pair, and before each typed-text chunk. Every engine's input target carries a window id, and every helper reports the key window, so the lock applies on all three platforms. The same check runs before `snapshot` and `screenshot` when they read a window that is not on screen.

**G6. No implicit focus change.** An action never raises a window or activates an app to make itself work. The agent calls `desktop_window_focus` and the fence then passes. A person working in another app is never pulled out of it by an agent's `click`.

**G7. Hit test.** Before every pointer event the helper asks the OS which window and element are at the point. If it belongs to another process (a notification, another app's window, a system dialog), the event is not sent and the call refuses with `desktop-point-not-in-target`.

**G8. Human first.** If the operator moved the mouse or typed within the last 1,500 ms (`CGEventSourceSecondsSinceLastEventType` on the HID state on macOS, asked per input event type and the smallest age kept, `GetLastInputInfo` on Windows, the X server's idle time on X11), input refuses with `desktop-human-active`. The person always wins. Whether macOS counts the helper's own posted events in the HID idle time is unknown. Verify on a Mac, and tag posted events with an event source of the helper's own if it does.

**G9. System surfaces.** Never acted on, never captured, not overridable: permission and privacy prompts, the login and lock screens, password and authentication dialogs (macOS `SecurityAgent`, the Windows credential broker, Linux polkit and portal dialogs), elevation prompts, the privacy pages of system settings. browxai never reads or writes a TCC database, never resets a grant, and never answers a prompt for a person.

**G10. Secure input.** Section 9.

**G11. Rate limits.** In-memory counters on the session, the `device-limits.ts` shape. Proposed defaults (D13): 10 input events per second, 5,000 input events per session, 20 launches and quits per session, 60 window focus calls per session. Over a limit refuses with `desktop-rate-limit` and names the variable (`BROWX_DESKTOP_MAX_INPUTS_PER_SECOND`, `_MAX_INPUTS`, `_MAX_LAUNCHES`, `_MAX_FOCUS`). They bound a runaway loop. They do not stop one wrong click.

**G12. One session per app instance.** A lease keyed on the pid, from the `android-app` lease table. A second session refuses with `desktop-app-leased` and names the holder.

**G13. A visible signal and a stop.** While a session holds input, the macOS helper shows a menu bar item with a Stop entry, and registers a stop shortcut (Control Option Command period, D22). The Windows helper shows a notification-area icon with Stop and keeps the capture border. Stop ends the helper's input for every session at once and the sessions refuse with `desktop-stopped-by-operator` until the operator restarts the helper. In the Windows app the Stop ends the running helpers and does not last: a session opened later starts one again. Linux has a log line only in v1.

**G14. Logging.** Every launch, attach, quit and focus is logged with the app identity. No log line carries typed text, a field value or window content.

**G15. No unattended start.** The macOS helper starts only when the daemon connects, and exits when idle. It is never a login item that drives anything on its own.

### 8.3 Typing into the wrong app

G5, G6, G7 and the chunked text with a focus check between chunks (section 5.2) are the protections, together with element-scoped set-value, which writes to one element and cannot land elsewhere. The remaining window is the time between the helper's last check and the OS delivering the event. It is a few milliseconds, and it is not zero.

### 8.4 What the guard rails do not cover

- An allowed app can itself send mail, post, pay or delete. The guard rails bound which app; they do not bound what the agent does inside it.
- Any process running as the same user can connect to the daemon's socket, and on macOS can run the app's bundled `node`, which the helper's peer check accepts. browxai bounds the agent. Other code the user runs is outside that boundary.
- Screenshots and video hold whatever the window shows, including text on screen that the hierarchy masks.
- Notification banners drawn over the target window can appear in a window capture on some OS versions.
- The check-then-post race in 8.3.

## 9. Secrets

- A `secure` node's value is never read: the helper does not request `AXValue` on an `AXSecureTextField`, `ValuePattern` on an `IsPassword` element, or `Text` on a `password text` node. The tree carries `value: "<secure>"`.
- `fill` into a `secure` node refuses with `desktop-secure-field` unless the value is a registered secret (`secrets` capability on). A registered secret materialises only when its scope matches `app://<identity>` (for example `app://com.example.mail`), through `nativeScopeUrl` and `SecretRegistry.materialize`, and is sent by element-scoped set-value, never as synthesised key events and never logged. This is new code: secrets do not materialise on any native engine today, and the phone engines keep that behaviour.
- When macOS reports secure event input on (`IsSecureEventInputEnabled`), typed text refuses with `macos-app-secure-input`.
- Hierarchy keyframes written to a `.browx` pass through `applyMaskDeep`, as RFC 0008 section 6 requires for phones.
- Pixels are not masked. The `secrets` warning already says screenshots are not masked, and the desktop threat-model row repeats it.

## 10. Evidence parity

| Evidence    | Desktop engines                                                                                                                                                                                                                             | Slice  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Screenshot  | window PNG                                                                                                                                                                                                                                  | S2     |
| Region      | crop of the window frame with `native-png-crop.ts`                                                                                                                                                                                          | S2     |
| Marks       | refused in v1                                                                                                                                                                                                                               | S5     |
| Action diff | `ActionResult.structure.appeared` and `removed` computed from the target window's tree before and after the action, within the snapshot budget. The same code fills `structure` for `ios-app` and `android-app`, which leave it empty today | S3     |
| Replay      | actions, annotations, `app/lifecycle` events and `native/hierarchy` keyframes, the event types RFC 0008 section 4 defines. Depends on RFC 0008 P3, which is not built                                                                       | S5     |
| Video       | one window: `SCStream` on macOS, Windows.Graphics.Capture with a Media Foundation writer on Windows, none on Linux in v1 (browxai bundles no media binaries). Segments and `capture/segment` events per RFC 0008 section 5                  | S5, W3 |
| Console     | none. A desktop app's log is the OS log, out of scope                                                                                                                                                                                       |        |

## 11. `doctor`

A `desktop` group appears when `native-desktop` is on or the engine is a desktop kind. Every row is a warning or information, never a failure.

| Row          | macOS                                                 | Windows                                   | Linux                          |
| ------------ | ----------------------------------------------------- | ----------------------------------------- | ------------------------------ |
| Helper       | present, version, protocol                            | present, digest matches the pinned one    | present, digest                |
| Signature    | Developer ID, team, hardened runtime, no entitlements | Authenticode signer                       | none                           |
| Permissions  | Accessibility, Screen Recording, held by the helper   | not applicable                            | accessibility bus reachable    |
| Session type |                                                       | interactive console session, not elevated | X11 or Wayland, portal present |
| Allowlist    | set, entries parse                                    | set                                       | set                            |
| OS           | macOS 14 or later                                     | build supports Windows.Graphics.Capture   | AT-SPI version                 |

It prints identities, never window titles or app content.

## 12. Tests and verification

### 12.1 In CI (Linux, once the box is released)

- Unit tests: the policy layer (allowlist parsing per OS form, high-reach list, confirm decisions, rate limits, fence and hit-test decisions from fake helper answers), the protocol client against the fake helper, role mapping from recorded helper output for all three OSes, the refusal table in section 4 for all three kinds, the secret rules, budgets and truncation.
- The capability keystone: `open_session` on each desktop kind refuses without `native-desktop`, each `desktop_*` tool refuses without it, and a session with the capability and no allowlist refuses. Needs no desktop.
- The `linux-app` keystone of section 7.3 on Xvfb and AT-SPI2.

### 12.2 Verification matrix

| What                                                               | CI (Linux) | Owner's Mac        | Windows verification host                | Linux desktop (Wayland) |
| ------------------------------------------------------------------ | ---------- | ------------------ | ---------------------------------------- | ----------------------- |
| Gate, policy, refusals, protocol                                   | proves     |                    |                                          |                         |
| `linux-app` on X11 with a real tree and XTest                      | proves     |                    |                                          |                         |
| `macos-app` tree, actions, input, capture                          | cannot     | manual keystone    |                                          |                         |
| TCC identity of the helper, prompts, grant survival across updates | cannot     | manual, two builds |                                          |                         |
| Stop shortcut, menu bar signal, human-first pause                  | cannot     | manual             | manual                                   |                         |
| `windows-app` tree, patterns, `SendInput`, capture                 | cannot     |                    | manual keystone through a scheduled task |                         |
| UIPI refusal on an elevated app                                    | cannot     |                    | manual                                   |                         |
| Wayland portal input and capture                                   | cannot     |                    |                                          | manual                  |
| Video (S5)                                                         | cannot     | manual             | manual                                   |                         |

Every manual run records a block like RFC 0008 section 10.7 (OS version, helper version, browxai commit, what ran, result, snapshot time) and fills a new row per engine in the tool reference's engine evidence table, by hand, with a date. A row with no recorded run says `not run`. No hostname, user name, serial or window content goes into a row.

### 12.3 Manual keystones

`test/keystone/macos-app.keystone.test.ts` and `windows-app.keystone.test.ts` run only when `BROWX_KEYSTONE_DESKTOP_HELPER` names a reachable helper, and skip otherwise, following the three outcomes of `test/keystone/android-device-gate.ts`. They never run in CI.

## 13. How the three pillars fit

The three pillars share one tool vocabulary, one `A11yNode` snapshot, one ref model, one `ActionResult` and one `.browx` archive. What differs is the driver under the substrate and the guard rails around it. The audit behind this RFC found these gaps.

| Pillar  | Gap                                                                                                                                                                  | Planned where                                                                                                                |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Browser | Keystone evidence for Chromium, Firefox and WebKit is dated 0.19.0, and the CI box is held                                                                           | release checklist, when the box is released                                                                                  |
| Browser | Safari evidence is from 0.10.0 with no version, and `verify_*` refuse on Safari (no `element` substrate)                                                             | evidence run; an element substrate for Safari needs a ticket                                                                 |
| Browser | The `android` (Chrome on a phone) keystone has no recorded run                                                                                                       | evidence run on a phone, new ticket                                                                                          |
| Browser | No browser engine has a recorded run on Windows                                                                                                                      | new ticket, on the Windows verification host                                                                                 |
| Browser | Firefox and WebKit cannot attach                                                                                                                                     | RFC 0002 (BiDi), not scheduled                                                                                               |
| Phone   | The `ios-app` device path shipped in 0.22.0 and has not run on hardware                                                                                              | RFC 0014 S4 and its tracker ticket: the Mac checklist, a masked `devicectl` sample, the manual keystone and the evidence row |
| Phone   | The `ios-app` simulator keystone has no recorded run                                                                                                                 | RFC 0008 section 10.1 runbook                                                                                                |
| Phone   | `android-app` evidence is stale, and real Android devices are out of scope by policy while the code reaches a handset unchanged, with none of RFC 0014's guard rails | new RFC for an `android-app` real-device lane, modelled on RFC 0014                                                          |
| Phone   | No video, hierarchy keyframes or device log in a native archive                                                                                                      | RFC 0008 P3 and P5, not built; this RFC's S5 depends on P3                                                                   |
| Phone   | Action results carry no tree diff, and `act_and_diff` throws on a native session                                                                                     | this RFC's S3 (tree diff for every native engine) and a declared refusal                                                     |
| Phone   | Secrets do not materialise on native engines                                                                                                                         | this RFC's section 9 for desktop; phones keep today's behaviour until a ticket says otherwise                                |
| Desktop | No engine for plain OS apps on any OS                                                                                                                                | this RFC                                                                                                                     |
| Desktop | `electron` evidence is one app on one machine, stale                                                                                                                 | evidence run                                                                                                                 |
| All     | README and the roadmap's "Not planned" list say native desktop automation is out of scope, and the README says neither mobile platform has a real-device lane        | docs change at this RFC's acceptance (D25)                                                                                   |

## 14. Decisions for the reviewer

| #   | Decision                                            | Recommended default                                                                                                                                                                                                     |
| --- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Engine kinds                                        | Three kinds, `macos-app`, `windows-app`, `linux-app`, one capability row shape, refusing on the wrong OS                                                                                                                |
| D2  | Capability                                          | One new `native-desktop`, off by default, loud-warn, required at session creation. Not `native-device`, not one per OS                                                                                                  |
| D3  | Lifecycle tools                                     | Five new `desktop_*` tools under `native-desktop`. The `app_*` family stays on phones                                                                                                                                   |
| D4  | Target selection                                    | `BROWX_DESKTOP_APPS` allowlist as the ceiling, `BROWX_DESKTOP_APP` default, optional `open_session({ app })` that selects within the list. No config-store keys                                                         |
| D5  | Off-list apps                                       | `native_desktop_app` confirm hook every time, refused with no human channel, not grantable by `approve_actions`                                                                                                         |
| D6  | High-reach apps                                     | Built-in list; listing one exactly allows it, and every session open on it is still confirmed                                                                                                                           |
| D7  | macOS OS access                                     | A signed helper app inside `Browxai.app`, started by launchd on demand (option A)                                                                                                                                       |
| D8  | macOS without the app                               | `macos-app` refuses with `macos-app-helper-missing`; stdio clients reach the app's daemon through `browxai bridge`                                                                                                      |
| D9  | Helper peer check                                   | Same user, and the code signature of the app's bundled `node`. An unsigned-peer override for development, set in the helper's own environment, logged                                                                   |
| D10 | Input order                                         | Element action, then element-scoped event (keyboard to the pid on macOS), then a pointer event after fence and hit test                                                                                                 |
| D11 | Fence and hit test placement                        | In the helper, immediately before each event, and again in the daemon for the structured refusal                                                                                                                        |
| D12 | Human-first pause                                   | On, 1,500 ms, tunable down to 0 by the operator only                                                                                                                                                                    |
| D13 | Rate limits                                         | 10 inputs per second, 5,000 per session, 20 launches and quits, 60 focus calls                                                                                                                                          |
| D14 | Screenshot scope                                    | Target window only. Full-screen capture refused                                                                                                                                                                         |
| D15 | Snapshot budget                                     | One window, 1,500 nodes, depth 40, 2,000 ms, visible only; operator may raise, a call may only lower                                                                                                                    |
| D16 | Permission prompts                                  | Never triggered by a session; triggered only by the operator's `browxai desktop permissions`                                                                                                                            |
| D17 | Secure fields                                       | Never read; filled only with a registered secret scoped to `app://<identity>`, by set-value                                                                                                                             |
| D18 | Chromium-based apps                                 | Do not set `AXManualAccessibility`; point to the `electron` engine                                                                                                                                                      |
| D19 | Windows and Linux helper                            | One Rust helper with two backends (`windows` crate; `zbus`/`atspi` and `x11rb`), the same protocol as macOS. The alternative is AT-SPI over D-Bus from Node for Linux, which adds a runtime dependency to every install |
| D20 | Helper distribution                                 | macOS: inside `Browxai.app` only. Windows and Linux: release artifacts whose SHA-256 is pinned in the npm package, installed by `browxai desktop helper install`                                                        |
| D21 | Wayland                                             | X11 and Xwayland in Phase 3; Wayland through the RemoteDesktop and ScreenCast portals with the person's approval in Phase 3b; never `uinput`                                                                            |
| D22 | Visible signal and stop                             | Menu bar item and stop shortcut on macOS, notification-area icon and the capture border on Windows, log only on Linux in v1                                                                                             |
| D23 | Video                                               | Deferred to S5 and RFC 0008 P3                                                                                                                                                                                          |
| D24 | `navigate`, `go_back`, `go_forward`, `set_viewport` | Refused by name in v1                                                                                                                                                                                                   |
| D25 | README and roadmap                                  | Move native desktop automation out of "Not planned" and into the ranked list when this RFC is accepted                                                                                                                  |
| D26 | macOS floor for the helper                          | macOS 14 (ScreenCaptureKit screenshots); the app's own floor stays 13                                                                                                                                                   |
| D27 | Quit                                                | Polite quit only in v1; no forced kill                                                                                                                                                                                  |

## 15. Slice plan

Each slice is one PR with its own docs-impact pass. None merges before sign-off.

| Slice    | Scope                                                                                                                                                                                                                                                                                           | Leaves the product                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| S1       | Shared layer: the three `EngineKind`s refusing on every OS, `native-desktop` with its warning, threat-model row and keystone, `native_desktop_app`, `desktop-types.ts`, the policy layer (G1 to G12 decisions), the protocol client, the fake helper, the refusal table, role tables. CI-tested | A gated engine that refuses everywhere, with every guard rail testable |
| S2       | macOS read-only: the Swift helper (hello, apps, windows, tree, capture, permissions), launchd start and peer check, doctor `desktop` rows, `snapshot`, `find`, `text_search`, `verify_*`, `screenshot`, `desktop_app_list`, `desktop_window_list`; budgets measured on three apps               | Read an allowed app's window on a Mac                                  |
| S3       | macOS input: element actions, keyboard to pid, pointer with fence and hit test, chunked text, `desktop_window_focus`, launch and attach with G3 and G4, rate limits, human-first pause, stop control, secure fields and secret scope, tree diff in every native action result                   | Drive an allowed app on a Mac at the posture this RFC describes        |
| S4       | Packaging and evidence: the nested helper signed and notarized with the app, `verify-app.sh` checks, the manual keystone on the owner's Mac, the evidence row, the README, roadmap and tool reference text                                                                                      | Evidenced on one Mac                                                   |
| S5       | Evidence parity: video, `native/hierarchy` keyframes and `app/lifecycle` in `.browx` (with RFC 0008 P3), `screenshot_marks`                                                                                                                                                                     | Same evidence as a browser session, minus the DOM stream               |
| W1 to W3 | Windows: the Rust helper (read, then input, then capture and video), the pipe ACL, UIPI refusal, scheduled-task runbook, the evidence row from the Windows verification host                                                                                                                    | Evidenced on one Windows machine                                       |
| L1 to L3 | Linux X11: the Rust helper's AT-SPI2 and XTest backends, the Woodpecker keystone step, the evidence row from CI                                                                                                                                                                                 | The first desktop engine with CI keystones                             |
| L4       | Wayland portals and libei                                                                                                                                                                                                                                                                       | Manual evidence on one GNOME desktop                                   |

S2 may release alone, because it reads and does not act. S3 ships whole: no release carries input without G3 to G13.

## 16. Semver

Additive. Everything sits behind `native-desktop`, off by default, and the tool reference says surfaces behind an off-by-default capability are experimental.

- New engine kinds, accepted by `open_session({ engine })`, `--engine` and `BROWX_ENGINE`.
- `open_session` gains one optional field, `app`. Existing calls are unchanged.
- Five new tools, listed only when `native-desktop` is on.
- A new capability, a new confirm hook in the default set (`STRICTER_WHEN_ABSENT`, so a custom list that leaves it out makes off-list apps refuse with no prompt), new environment variables.
- The default capability set does not change, and the stable-surface clock does not reset.

## 17. Alternatives considered

- **Screenshots and coordinates only.** A vision model reads pixels and clicks coordinates. No tree, no refs, no re-resolution, nothing to diff, and a click that lands on the wrong control reports success. It stays available as the `coords` target inside the target window.
- **One `desktop-app` kind with an OS switch.** Each OS has its own refusals (Wayland input, UIPI), its own evidence row and its own helper. Three kinds keep each fact on its own capability row.
- **Reuse `native-device` and the `app_*` tools.** The operator who allows a simulator would also allow their desktop, and the phone guard rails do not fit windows. Rejected (D2, D3).
- **A Node addon, `osascript`, or a per-call CLI on macOS.** Section 5.4.
- **Appium's Mac2 and Windows drivers, or WinAppDriver.** RFC 0008 rules that nothing routes through an Appium server, and WinAppDriver is no longer maintained.
- **Python stacks (`pyatspi`, `pywinauto`, PyAutoGUI).** A Python runtime on every host, and `pyatspi` links LGPL code. The Rust helper reaches the same APIs with permissive licences.
- **`nut.js` and similar Node desktop libraries.** Native addons with the identity problem of option B, and licence terms that changed for prebuilt binaries (verify the current terms).
- **`ydotool` or `uinput` on Linux.** Rejected in section 7.2.
- **Turn on accessibility in Chromium-based apps.** Rejected in D18.

## Honest limits

- No part of this design has run. Every macOS, Windows and Linux API behaviour above is from documentation and memory, and the "Verify on hardware" list below collects what must be checked before the slice that depends on it.
- The TCC identity of the macOS helper rests on how launchd-started helpers are attributed, which RFC 0012 also lists as open.
- Many desktop apps set few or no identifiers, so refs degrade to snapshot-local paths. browxai cannot make an unlabelled control addressable.
- Some apps draw their own controls (games, canvas editors, some cross-platform toolkits) and expose a thin tree or none. On those, only window coordinates work, with no element evidence.
- Snapshot cost on a large app is unmeasured and may force smaller default budgets.
- The fence, the hit test and the focus check between text chunks narrow the window in which input can reach the wrong app. They do not close it.
- Same-user code is trusted. The design bounds what the agent can reach. Other programs the user runs are outside it.
- There is no macOS or Windows CI. The Linux keystone is the only automated proof of a real desktop, and it covers X11 only.

## Verify on hardware

macOS (S2, S3):

1. That a helper started by launchd from an agent plist inside `Browxai.app` is its own responsible process for Accessibility and Screen Recording, and what System Settings shows for it.
2. That the helper needs no entitlement for AX, `CGEventPost`, `CGEventPostToPid` and ScreenCaptureKit outside the App Sandbox, under the hardened runtime.
3. That grants survive an update between two Developer ID builds with the same designated requirement.
4. Whether pointer events through `CGEventPostToPid` reach a background or foreground window.
5. Whether `CGEventSourceSecondsSinceLastEventType` on the HID state counts the helper's own posted events.
6. The current re-confirmation behaviour for Screen Recording on macOS 26.
7. Snapshot time and node counts on three apps, one of them large.
8. `kAXIdentifierAttribute` coverage in AppKit and SwiftUI system apps.

Windows (W1 to W3):

9. UIA cache request cost on a large WPF and a WinUI app.
10. That `SendInput` to an elevated window is blocked with no error, and that the integrity check catches it first.
11. That a scheduled task with the interactive flag, started over SSH, can drive the console session, and what a disconnected remote desktop session does.
12. The capture border behaviour on the host's Windows build.

Linux (L1 to L4):

13. The bookworm package names for the accessibility bus, the GTK 3 bridge and the fixture toolkit.
14. Which toolkits set an AT-SPI accessible id.
15. That XTest under Xvfb delivers to a GTK fixture and the fence reads `_NET_ACTIVE_WINDOW` with no window manager running (one may be needed in CI).
16. The RemoteDesktop portal's `ConnectToEIS` on the GNOME version used, and whether its approval persists.

## References

- [RFC 0008](0008-native-app-control.md): the native engine model, refs, capture path, phases P3 and P5.
- [RFC 0009](0009-page-free-session-port.md): the Page-free session port.
- [RFC 0012](0012-signed-macos-app.md): the signed app, the identity design, open items 1 and 19.
- [RFC 0013](0013-stdio-socket-bridge.md): `browxai bridge`.
- [RFC 0014](0014-ios-real-device-engine.md): the guard-rail pattern in section 6.
- [`docs/threat-model.md`](../threat-model.md), [`docs/tool-reference.md`](../tool-reference.md) engine evidence table, [`docs/roadmap.md`](../roadmap.md) "Not planned".
