# RFC 0021: Accessibility-first input for `macos-app` sessions in a background window

**Date:** 2026-12-05
**Status:** Draft. Design only, no code. Every slice waits on the spike gates in section 7.
**Extends:** [RFC 0016](0016-native-desktop-engines.md) (G5, G6, G8, G10, G13 and decision D18), [RFC 0020](0020-app-capability-settings.md) (the app's settings file).
**Input:** the design note `docs/ai-context/investigations/2026-12-04-macos-agent-window-isolation.md`, recommendations 2 and 3 and its spike checklist.

---

## Problem statement

The owner asked whether an agent can work in a Mac app while the owner keeps using the computer, without the app coming to the front.

Today it cannot. Every input a `macos-app` session sends, including Accessibility actions that macOS would deliver to a background app, is refused unless the target app is frontmost and the session's window is its key window. While the agent works, its window has to be in front, and the human-first pause is the only thing that keeps the person's typing and the agent's input apart.

This RFC lets four element verbs (`click`, `fill`, `select`, `choose_option`) reach the session's locked window in the background through the Accessibility API, when the element supports it. Anything that needs keys or the pointer keeps today's foreground rules and refuses with a named code while the person is active. A second part lets the operator turn on the web accessibility tree of an allowlisted Chromium-based app for the length of a session, so those verbs have elements to act on.

Claims about macOS or Chromium behavior that nobody has measured are marked **(unverified)**. Section 7 lists the runs that settle them, and no slice ships before its runs are recorded.

---

## Grounded codebase baseline

Symbols are the stable reference. Line numbers drift.

| Area                     | What the code does today                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Helper AX actions        | `macos/desktop-helper/input.swift` `performElementAction` and `performSetValue` call `requireNotStopped`, `requireTrusted`, `requireHumanIdle` and `requireForeground` before resolving the element, then `requireSafeToPost` again right before `AXUIElementPerformAction` or `AXUIElementSetAttributeValue`. So an AX action is refused unless the target app is frontmost, exactly like a posted event.                                        |
| Helper foreground check  | `requireForeground` in `input.swift`: `requireTargetNotDenied` (helper pid, Browxai's own ids, `deniedSystemBundleIds`), the live frontmost pid from `liveFrontmostPid()` in `accessibility.swift`, the session's window equal to the app's `AXFocusedWindow`, a numeric window id, and the window equal to `frontmostCgWindowNumber(pid:skippingInside:)`, the app's topmost normal on-screen window.                                            |
| Helper posted events     | `performKeys` and `performText` post with `CGEvent.postToPid`, after `requireNotSecureInput` (`IsSecureEventInputEnabled()` and an `AXSecureTextField` focused element). `performPointer` and `performScroll` post at `.cgSessionEventTap` after `requirePointInTarget`, which checks the frame, the hit-test pid, and another full same-app window over the point.                                                                               |
| Action errors            | Every failed `AXUIElementPerformAction` or `AXUIElementSetAttributeValue` throws `desktop-action-failed`, whatever the `AXError`. The helper never reads `kAXActionNamesAttribute` and never emits `desktop-action-unsupported`.                                                                                                                                                                                                                  |
| Daemon fallback rule     | `src/page/desktop-action-guard.ts` `DESKTOP_ACTION_UNSUPPORTED_CODES` holds `desktop-action-failed`, `desktop-action-unsupported` and `linux-app-action-unsupported`; `isActionFallbackError` lets only those fall through to a pointer or typed fallback. Every guard refusal propagates.                                                                                                                                                        |
| Daemon preflight         | `preflightDesktopInput` in `desktop-action-guard.ts`: `lockedInputTarget` (window lock), `insideWindowFence`, `humanFirstFence`, `foregroundFence`, `hitTestFence` for a point, then `guard.take("input")`. It runs before `act` and `setValue` too.                                                                                                                                                                                              |
| Daemon fences            | `src/engine/adapters/desktop/desktop-fence.ts`: `foregroundFence` (G5, frontmost pid and key window equal to the lock), `hitTestFence` (G7, pid only), `humanFirstFence` (G8), `lockableWindowId` (refuses synthetic `ax-` ids on macOS).                                                                                                                                                                                                         |
| Window lock              | `SessionWindowLock` in `desktop-lease.ts`, one per session from `launchDesktopSession` in `desktop-launch.ts`. `lockedInputTarget` grants it on the first action and refuses any other window. `focusDesktopWindow` in `src/session/desktop-ops.ts` moves it.                                                                                                                                                                                     |
| Window ids               | `axWindowsFor` and `matchWindowId` in `accessibility.swift` give a window server number only when exactly one window server window matches and no other AX window of the app shares the candidate; otherwise `ax-<pid>-<index>`.                                                                                                                                                                                                                  |
| The four verbs           | `src/page/action-substrate-desktop.ts`: `clickElement` (left button: preflight, `act("press")`, pointer fallback), `fillElement` (`assertNotSecureField`, preflight, `setValue`, click plus `text` fallback), and `select` and `chooseOption` through `runDesktopMenuPick` in `desktop-action-helpers.ts` (preflight, `act("showMenu")` or `press`, tree read, `press` on the option, pointer fallback).                                          |
| `desktop_window_focus`   | `focusDesktopWindow` in `desktop-ops.ts` checks the lockable id and `guard.take("focus")`, then calls the helper. `performFocusWindow` in `input.swift` checks `requireNotStopped` and `requireTrusted`. Neither side checks the human-first pause.                                                                                                                                                                                               |
| Secure fields            | `walkElement` in `accessibility.swift` never reads `kAXValueAttribute` on an `AXSecureTextField` and emits `"<secure>"`. `performSetValue` refuses `isSecureElement(el)` with `desktop-secure-field`. `assertNotSecureField` in the daemon refuses `node.secure` before `fill` and `press`.                                                                                                                                                       |
| Operator Stop            | Browxai.app writes `desktop-helper.stopped` (`writeDesktopHelperStopMarker` in `lifecycle.swift`, the `.stopHelper` action in `macos/launcher/status-bar.swift`). `dispatchRequest` in `main.swift` latches `triggerOperatorStop()` before any method in `mutatingMethods` (which holds `act` and `setValue`), and a managed helper's one-second timer exits when the marker appears. `requireNotStopped` refuses every mutation after the latch. |
| Helper connections       | `main.swift` accepts one connection at a time and serves it to EOF in `serveClient` on the main loop. Each session opens its own connection (`connectMacosHelper` in `connect-macos.ts`, called per `launchDesktopSession`). `close` does nothing in the helper beyond ending the connection.                                                                                                                                                     |
| Helper lifetime          | `lifecycle.swift`: a `--managed` helper never exits on idle. The threat model says a launchd-run helper restarts after a non-zero or signalled exit, and a daemon auto-start goes through `/usr/bin/open`. RFC 0016 G15 still says the helper exits when idle; that sentence predates the managed mode.                                                                                                                                           |
| Wire protocol            | `desktop-protocol.ts` `DesktopMethods` and `protocol.swift`, `DESKTOP_PROTOCOL_VERSION = 1`, "bumped on any change a peer on the old version would misread". `hello` returns `DesktopHello` (`protocol`, `helperVersion`, `platform`, `osVersion`, `permissions`, `stopped`). The Swift parsers ignore params they do not know.                                                                                                                   |
| Allowlist and high reach | `desktop-config.ts` reads `BROWX_DESKTOP_APPS` and the other desktop settings from the environment only. `desktop-app-policy.ts` `desktopAppVerdict` refuses Browxai itself, then sends a listed high-reach app to the person on every open. `desktop-high-reach.ts` lists Chrome, Edge, Brave, Chromium and Arc (`company.thebrowser.Browser`) under `browser`.                                                                                  |
| Chromium trees           | RFC 0016 section 5.1 and D18: the engine never sets `AXManualAccessibility` or `AXEnhancedUserInterface`, because it changes the app's behavior and speed, and points Electron apps at the `electron` engine. Nothing in `macos/` sets either attribute.                                                                                                                                                                                          |

---

## Goals

- `click` (left button, element target), `fill` (element target), `select` and `choose_option` succeed on the session's locked window while another app is frontmost, when the element lists the needed action or has a settable value.
- No new path raises a window or activates an app. When the AX route is not available, the call refuses with a code the agent already knows and the person keeps the focus.
- Every fence that still means something for an AX call stays mandatory, in the helper and in the daemon. A fence that cannot apply is named, with the check that covers its purpose.
- An operator can turn on the web accessibility tree of a Chromium-based app they listed, for one session at a time, and get the app back the way it was when the session ends, including after a helper crash.

## Non-goals

- Keys, typed text, shortcuts, pointer coordinates, right and middle clicks, drag, hover and scroll in a background window. They stay on the foreground path.
- `CGEvent.postToPid` to a background app, and every activation trick: AppKit activate events, primer clicks, and the private SkyLight calls (`SLEventPostToPid`, `SLPSPostEventRecordTo`).
- `CGVirtualDisplay` or any display the agent owns.
- A second macOS user session, a virtual machine, or Screen Sharing loopback. These are operator setups and get a docs page (S7), with the helper installed inside that session by the operator. browxai ships no code for them.
- Windows and Linux. UIA and AT-SPI2 have their own background semantics; this RFC does not change those helpers.
- The `electron` engine. An Electron app with a debugging port stays better served there.

---

## 1. What changes when the input is an Accessibility call

A posted event enters the window server's event stream and is routed by focus: keys to the key window's first responder of the app it is posted to, pointer events to whatever window is under the point. Every macOS fence today exists because that routing is decided at delivery time, after browxai's last check.

`AXUIElementPerformAction` and `AXUIElementSetAttributeValue` are messages to one element of one process over the Accessibility IPC channel. They move no cursor, change no focus by themselves, and do not pass through the person's event stream (unverified per control type; spike step 4 and X6 measure it). browxai picks the target when it resolves the element, before anything is sent.

| Fence                                 | What it protects for a posted event                                                         | Does an AX call reach that risk?                                                                                                                                                      | Background AX verdict                                                                                                                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G5 foreground fence (frontmost app)   | Keys and clicks route to the frontmost app, so a wrong frontmost app receives them          | No. The call names a pid and an element                                                                                                                                               | **Cannot apply.** Replaced by the element binding check below. This is the one relaxation the feature needs.                                                                                                                                                                             |
| G5 window lock (key window, topmost)  | Keys go to the app's key window; clicks to the topmost window at the point                  | Partly. The element must belong to the locked window, and nothing about routing guarantees it                                                                                         | **Mandatory, changed.** The locked id must be numeric (`lockableWindowId`), exist, be on screen and not minimized. The resolved element's `AXWindow` must be that window's AX element (`CFEqual`) (unverified for elements inside sheets, spike X4). Key-window and topmost checks drop. |
| G7 hit test                           | The process and window under the point is the one meant                                     | No point exists                                                                                                                                                                       | **Cannot apply.** Its purpose, "the thing acted on is the thing meant", moves to the element binding check and to a modal check: when the locked window holds an `AXSheet`, or the app has another window with `AXModal` true, an element outside it is refused (unverified, X4).        |
| G8 human first                        | The person and the agent do not type or click over each other in one event stream           | Not in the event stream. The person can still be using the same app                                                                                                                   | **Mandatory when the target app is frontmost**, refused with `desktop-human-active` as today. When another app is frontmost, the pause does not apply: that is the point of the feature.                                                                                                 |
| G9 protected surfaces, Browxai itself | Input never reaches SecurityAgent, loginwindow, Browxai or the helper                       | Yes, an AX call can reach any process                                                                                                                                                 | **Mandatory.** `requireTargetNotDenied(pid:)` runs on the background path; today it runs only inside `requireForeground`.                                                                                                                                                                |
| G10 secure input                      | Keystrokes do not land in a password field, and are not sent while Secure Event Input is on | `AXSetValue` can write a password field directly. Secure Event Input concerns event taps, which an AX call does not use (unverified whether macOS blocks AX writes in that state, X1) | **Mandatory at the element.** Refuse `AXSecureTextField` before and again immediately before the write; never read its value. The system-wide Secure Event Input rule is open question Q3.                                                                                               |
| G11 rate limits                       | A runaway loop                                                                              | Yes                                                                                                                                                                                   | **Mandatory.** One AX call counts as one input in `guard.take("input")`.                                                                                                                                                                                                                 |
| G12 lease                             | Two sessions on one process                                                                 | Yes                                                                                                                                                                                   | **Mandatory**, unchanged.                                                                                                                                                                                                                                                                |
| G13 operator Stop                     | The operator ends all input at once                                                         | Yes                                                                                                                                                                                   | **Mandatory**, unchanged. `act` and `setValue` are already in `mutatingMethods`, so the marker latches before the call. Stop also restores any Chromium tree flag (section 4.3).                                                                                                         |
| G6 no implicit focus change           | An action never raises a window                                                             | An app may activate itself in response to a press (unverified, spike step 4)                                                                                                          | **Mandatory for browxai**, and detected for the app: the helper reads the frontmost pid after the call and reports `appActivated: true`, which the daemon turns into an `ActionResult` warning. It cannot be prevented.                                                                  |

The check-then-act race of RFC 0016 section 8.3 changes shape. A posted key can land in a window that took the focus after the check. An AX call cannot be rerouted, so the residual is an element that changed meaning between the check and the call: a list row reused for another item, or a sheet that opened over it.

---

## 2. Options

### 2.1 Background input

| Option                                               | What it does                                                                                               | Verdict                                                                                                                                                                   |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep foreground only                              | Today's behavior                                                                                           | Fails the request.                                                                                                                                                        |
| B. Background AX, opt-in per server                  | `BROWX_DESKTOP_BACKGROUND_AX=1` (env-only, `desktop-config.ts` style, fail-closed parse) turns the path on | **Recommended.** The operator chooses to let the agent act while they work elsewhere. Default flip is Q1, after Mac runs.                                                 |
| C. Background AX always on                           | Every `macos-app` session takes it when the app is in the background                                       | Widens a shipped engine's posture before anyone has measured it on a Mac.                                                                                                 |
| D. Per-call flag from the agent                      | A tool argument picks background mode                                                                      | Puts a posture decision in the agent's hands. Rejected.                                                                                                                   |
| E. `postToPid` keys and clicks to the background app | The note's section (b) second half                                                                         | Delivery depends on the app; Chromium drops typed keys (unverified, steps 6 and 7). Rejected as a path; steps 6 and 7 still run to confirm the refusal is the right call. |

### 2.2 Chromium web trees

| Option                                   | What it does                                                                                                   | Verdict                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| A. Never set (RFC 0016 D18)              | Web content stays opaque                                                                                       | Background input on Chrome, Arc and Electron apps does next to nothing.                     |
| B. Opt-in per listed app, session-scoped | `BROWX_DESKTOP_AX_TREE_APPS` names apps; the helper sets `AXManualAccessibility` at open and restores at close | **Recommended.** Amends D18 for listed apps only.                                           |
| C. Set on demand                         | Set the attribute the first time a snapshot sees opaque web content                                            | Changes the app's behavior from an agent's read, with no operator choice per app. Rejected. |

---

## 3. Design: the background AX path

### 3.1 When it runs

The daemon reads `frontmost()` once per action. Then:

1. Target app frontmost and the locked window key: the foreground path runs unchanged, AX first and the existing fallbacks.
2. Otherwise, with `BROWX_DESKTOP_BACKGROUND_AX=1` and an eligible verb and element: the background path.
3. Otherwise: refuse with `desktop-target-not-frontmost` or `desktop-target-window-not-frontmost`, as today, with a message that says whether the element had an AX route.

Eligible, per verb:

| Verb            | Background route                                                                                                                                                                                      | Not eligible (refuses in the background)                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `click`         | `AXPress` when `kAXActionNamesAttribute` lists it                                                                                                                                                     | `coords`, right or middle button, `dispatch: "direct"`, an element without `AXPress`                |
| `fill`          | `AXSetValue` when `AXUIElementIsAttributeSettable` says the value is settable, followed by a read-back of the value                                                                                   | `coords`, a secure element, a non-settable value, `contenteditable` web editors (no settable value) |
| `select`        | When the options are already in the tree without opening a menu (rows of an `AXList`, `AXOutline` or `AXTable` with `AXPress`, or radio buttons): press or select the option. Read the selection back | `AXPopUpButton` and every control that needs `AXShowMenu` (section 3.4)                             |
| `choose_option` | Same as `select`                                                                                                                                                                                      | Same as `select`                                                                                    |

`focus` and `scrollToVisible` stay foreground only. Setting `AXFocused` in a background app moves that app's first responder, so the person's next keystroke after switching to the app lands somewhere they did not choose.

### 3.2 Check order in the helper

A new `mode: "background"` param on `act` and `setValue`. A helper that does not know it ignores the param and runs `requireForeground`, so an old helper refuses. Order, all in-process and all before the call:

1. `requireNotStopped()`; `requireTrusted()`.
2. `requireTargetNotDenied(pid:)` on `path.pid`.
3. Window binding: `path.windowId` is numeric, `axWindowsFor(pid:)` has it, `onScreen` and not `minimized`.
4. If `liveFrontmostPid()` is the target pid: `requireHumanIdle()`. If the read fails: refuse `desktop-target-not-frontmost`, as `requireForeground` does.
5. Resolve the element (`resolveElement`, identifier first, then index path).
6. Element binding: the element's `kAXWindowAttribute` is `CFEqual` to the locked window's element, else `desktop-element-not-in-window`.
7. Modal check: a sheet on the locked window or another `AXModal` window of the app, and the element outside it, refuses `desktop-element-covered`.
8. Verb check: `AXPress` in `kAXActionNamesAttribute`, or `kAXValueAttribute` settable. Missing refuses `desktop-action-unsupported`.
9. For `setValue`: `isSecureElement` again on the element as resolved, and Q3's Secure Event Input rule.
10. Repeat 1, 2 and 4 (Stop, denied pid, human idle when frontmost), then call.
11. After the call: read `liveFrontmostPid()`; return `appActivated` when it became the target pid. For `setValue`, re-read `kAXValueAttribute` (never on a secure element) and return `valueMatches`.

The daemon side, `preflightDesktopAx` in `desktop-action-guard.ts`, runs `lockedInputTarget`, `guard.take("input")`, `humanFirstFence` when `fg.pid` is the target, and refuses the background route when `assertNotSecureField` would. It skips `foregroundFence` and `hitTestFence` for this route only.

### 3.3 Password and secure fields

- `AXSetValue` on an `AXSecureTextField` refuses with `desktop-secure-field`, in the daemon (`assertNotSecureField`) and twice in the helper (step 9 and the existing `performSetValue` check), on both paths.
- The value of a secure field is never read, in the tree walk or in the read-back of step 11.
- `AXPress` on a secure field refuses too. A press on a password field focuses it, and nothing the agent can do there is useful without typing.
- A `<NAME>` secret alias is refused before anything runs, as today (`nativeAliasRefusal`). RFC 0016 section 9's scoped secret materialization does not exist on desktop, and this RFC adds none.
- On Chromium, the protection depends on `<input type="password">` reporting the `AXSecureTextField` subrole and no plain value (unverified, spike X1). If it does not, the walker would read a password value. That makes X1 a hard gate for S6.

### 3.4 Menus

`AXShowMenu` on a background app opens a menu on screen. A menu runs its own tracking loop, and while it is open the person's clicks may go to dismissing it (unverified, spike X2). So `select` and `choose_option` never open a menu in the background. They act only on options already in the tree; otherwise they refuse with `desktop-target-not-frontmost` and a message that names the menu. If X2 shows a background menu neither grabs input nor appears over the person's work, Q4 revisits.

### 3.5 The fallback that refuses

When the element has no AX route, or the verb is not eligible, the action needs keys or the pointer. The rule:

- Target app frontmost and the locked window key and the person idle: the existing foreground fallback runs, with every existing check.
- Otherwise: refuse. `desktop-target-not-frontmost` or `desktop-target-window-not-frontmost` when the app or window is not in front, `desktop-human-active` when the person is active. The message says the element has no Accessibility route for the verb and that the agent may call `desktop_window_focus` once the person stops.
- No action raises a window or activates an app (G6). Only `desktop_window_focus` moves focus.

`desktop-action-failed` keeps meaning "the call was made and failed". In the background it does not fall back: a transient AX error on a background app (`kAXErrorCannotComplete` from a busy app) must not turn into a pointer event. The helper emits `desktop-action-unsupported` for a missing action or a non-settable value (step 8, and the `kAXErrorActionUnsupported` and `kAXErrorAttributeUnsupported` results), and the background route falls back only on that code.

### 3.6 `desktop_window_focus` under G8

A refusing fallback only protects the person if the tool it points to also waits for them. Today `focusDesktopWindow` and `performFocusWindow` raise the window while the person types. Both gain the human-first check: the daemon runs `humanFirstFence` before calling the helper, and `performFocusWindow` calls `requireHumanIdle()` before its first `AXRaise`. Refusal: `desktop-human-active`. This changes foreground behavior too, and ships first (S2).

### 3.7 Wire protocol

- `act` and `setValue` gain an optional `mode: "foreground" | "background"`, default `"foreground"`. Results: `act` returns `{ appActivated: boolean }`, `setValue` returns `{ appActivated: boolean, valueMatches: boolean | null }`. A `null` result from an old helper reads as `appActivated: false, valueMatches: null`.
- Two methods for section 4: `axTreeEnable { pid }` returning `{ state: "set" | "already-on" | "unsupported" }`, and `axTreeRestore { pid }` returning `null`. Both go in `mutatingMethods`, so a Stop latches first.
- `hello` gains `features: string[]` with `"ax-background"` and `"ax-tree"`. The daemon uses the background route and section 4 only when the helper lists them. A helper without `features` has neither.
- `DESKTOP_PROTOCOL_VERSION` stays 1. An old peer ignores the new param and the new field, and refuses an unknown method with method-not-found. No old peer misreads a frame, which is the bump rule in `desktop-protocol.ts`. The golden frames under `helpers/desktop/crates/protocol/tests/golden/` gain the new result shapes.

### 3.8 Refusal codes

Existing codes keep their meaning, and agents already match on them. A background refusal for "the app or window is not in front" is the same condition with the same remedy, so it reuses `desktop-target-not-frontmost` and `desktop-target-window-not-frontmost`. `desktop-human-active`, `desktop-secure-field`, `macos-app-secure-input`, `desktop-stopped-by-operator`, `desktop-app-self` and `desktop-app-high-reach` carry over unchanged.

New, because no existing check covers the condition:

| Code                            | Meaning                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `desktop-element-not-in-window` | The resolved element's `AXWindow` is not the session's locked window. Remedy: a fresh `snapshot`.                        |
| `desktop-element-covered`       | A sheet or an app-modal window is open and the element is outside it. Remedy: act on the sheet first, or ask the person. |

`desktop-action-unsupported` already exists in `DESKTOP_ACTION_UNSUPPORTED_CODES`, and no helper emits it today; the macOS helper starts emitting it (section 3.5). Both new codes go in `DESKTOP_EXTRA_CODES` in `desktop-errors.ts`.

---

## 4. Chromium tree enablement

### 4.1 Setting it

- `BROWX_DESKTOP_AX_TREE_APPS`: env-only, comma-separated identities, parsed like `desktopAppsFrom`. An entry that does not parse refuses the session (`desktop-app-list-invalid`). An entry not on `BROWX_DESKTOP_APPS` refuses with `desktop-setting-invalid`. No config-store key, following RFC 0016 section 2.2.
- At open, in `launchDesktopSession`, after the lease `claim` and before the handle is returned: `axTreeEnable { pid }`. The helper reads `AXManualAccessibility` on `AXUIElementCreateApplication(pid)` first. Already true: answer `already-on` and record nothing. Unsupported (`kAXErrorAttributeUnsupported`): answer `unsupported`, and the session opens with a warning. Otherwise set it to true and record the prior value.
- `AXEnhancedUserInterface` is set only if spike step 3 shows `AXManualAccessibility` does not build the tree on a listed app, and then only for apps on a second variable (Q5). VoiceOver and window managers use `AXEnhancedUserInterface` (unverified), which makes restoring it riskier.
- A listed browser is high-reach, so every open already asks a person through `native_desktop_app` (`desktopAppVerdict`). The `why` text adds that the session turns on the app's web accessibility tree until it closes.

### 4.2 What it changes in the target app

All unverified until spike step 3:

- Chromium builds and keeps a full accessibility tree for its web content, and pays for it on every DOM change. Step 3 records node count and walk time.
- Every other process with an Accessibility grant can read the web content while the flag is on. Any such process could set the flag itself, so this is not a new kind of exposure; it is a new default for the session's length.
- With `AXEnhancedUserInterface`, some apps animate or place windows differently.
- A web page has no API that reports an assistive client (unverified).
- The session reads more. Snapshot budgets (`desktop-budget.ts`) still bound it, and the tree walk still never reads a secure value.

Origin rules do not apply. On a browser, a `macos-app` session with a web tree can press links and fill forms on whatever site the locked window shows. `BROWX_ALLOWED_ORIGINS`, `BROWX_BLOCKED_ORIGINS` and the `byob_action` hold belong to the browser engines and do not run here. The high-reach confirmation is the control, and its text says so (Q6).

### 4.3 Cleanup guarantee

The helper records what it set, and only that, and restores the prior value. It never clears a flag it found on.

| Event                     | Who restores                                                                                                                                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session closes            | The daemon calls `axTreeRestore` in the handle's `close`, before `driver.close()`. An open that fails after `axTreeEnable` restores in its `catch`.                                                                                                                    |
| Daemon dies               | The kernel closes its socket. `serveClient` sees EOF and the helper restores every flag that connection set.                                                                                                                                                           |
| Operator Stop             | The stop-marker timer in `main.swift` restores, bounded at 500 ms, then exits. `SIGTERM` and `SIGINT` handlers do the same.                                                                                                                                            |
| Helper crash or `SIGKILL` | A write-ahead journal, `ax-tree.journal` in the socket's 0700 directory, written through a checked directory descriptor like `writeDesktopHelperStopMarker`. Each entry: pid, process start time, bundle id, attribute, prior value. The next helper start replays it. |
| Helper never starts again | Nothing restores. The flag lives in the app's process and ends when the app quits (unverified that Chromium does not persist it, spike X5).                                                                                                                            |
| App quit                  | Nothing to restore. The replay drops the entry when the pid is gone or its start time differs.                                                                                                                                                                         |

The journal is written before the attribute is set, so a crash between the two leaves an entry whose restore writes the value the app already has. The replay checks pid, start time and bundle id together, so a reused pid is never touched.

---

## 5. Threats

| #   | Threat                                                                                 | Covered by                                                                                                            | Residual                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| T1  | The agent acts in an app the person is using                                           | G8 applies when the target app is frontmost (3.2 step 4)                                                              | The person looking at the background window sees it change. Intended.                                                                      |
| T2  | The AX call lands on the wrong element (stale path, row reuse, element moved)          | Identifier-first resolution, unique match in `resolveDesktopElement`, element binding check, `valueMatches` read-back | An index-path element that changed meaning inside one window between resolve and call.                                                     |
| T3  | A control behind a sheet or modal dialog is pressed                                    | `desktop-element-covered` (3.2 step 7)                                                                                | Depends on `AXSheet` and `AXModal` being reported (unverified, X4). Until X4 passes, a window with any sheet refuses all background calls. |
| T4  | A password is written or read                                                          | 3.3; `walkElement` never reads secure values                                                                          | A Chromium password field without the secure subrole (X1 gates S6).                                                                        |
| T5  | The app activates itself after a press and takes the person's focus                    | `appActivated` reported as a warning                                                                                  | Not preventable by browxai. Spike step 4 records how often.                                                                                |
| T6  | A background menu grabs the person's input                                             | Background menus refused (3.4)                                                                                        | None while the refusal holds.                                                                                                              |
| T7  | The fallback, or the agent's follow-up, steals focus while the person types            | Fallback refuses (3.5); `desktop_window_focus` under G8 (3.6)                                                         | A person idle for longer than the pause, as today.                                                                                         |
| T8  | Background calls reach a protected surface or Browxai's own windows                    | `requireTargetNotDenied` on the background path; `desktopAppVerdict` at open; lease                                   | None new.                                                                                                                                  |
| T9  | The operator cannot stop a background session they cannot see                          | Stop latch before `act` and `setValue`; marker timer; tree flags restored on Stop                                     | Background work is less visible. The Browxai.app status item is the signal; whether it should show a background-activity state is Q7.      |
| T10 | Tree enablement exposes web content to other AX clients and slows the app              | Opt-in per app, env-only, session-scoped, prior value restored                                                        | Exposure for the session's length; cost unmeasured (step 3).                                                                               |
| T11 | Helper dies with a flag set                                                            | EOF restore, Stop and signal restore, journal replay                                                                  | Stays on until the next helper start or the app quits.                                                                                     |
| T12 | browxai clears a flag an assistive tool needs                                          | Read before set; never clear a flag found on                                                                          | An assistive tool that turns the flag on during the session loses it at restore (unverified that one would, X5).                           |
| T13 | A browser session with a web tree reaches any site, outside origin rules               | High-reach confirmation on every open, its text naming the reach; window lock to one window                           | Any site the locked window shows. Q6.                                                                                                      |
| T14 | An old helper with a new daemon, or the reverse                                        | `mode` defaults to foreground; `features` gate; unknown methods refuse                                                | None: every mismatch fails closed.                                                                                                         |
| T15 | `AXSetValue` bypasses the app's per-keystroke validation, so the app ignores the value | `valueMatches`; web `fill` in the background refused until step 5 shows the page's `input` listener fires             | An app that shows the value and keeps different internal state. Reported in the tool reference.                                            |
| T16 | Injected instructions drive the agent while the person is looking elsewhere            | Everything above bounds where it can act; it does not bound what it does inside an allowed app (RFC 0016 section 8.4) | Same as RFC 0016, and less likely to be noticed. Q1 keeps the path opt-in.                                                                 |

---

## 6. Threat-model and docs impact

- `docs/threat-model.md`, the `native-desktop` entry, "Foreground fence, window lock, hit test, human first": a background paragraph with the fence table of section 1, the two new codes, and T5, T13 and T15 as residuals.
- The same entry, "Secure fields and secret aliases": background `fill` and `click` refuse secure fields; X1's result for Chromium.
- A new item under `native-desktop`: Chromium tree enablement, its variable, the cleanup table of section 4.3, and the origin-rules residual.
- RFC 0016: D18 amended for listed apps, G8 extended to `desktop_window_focus`, G15 corrected for the managed helper.
- `docs/tool-reference.md`: `click`, `fill`, `select`, `choose_option` on `macos-app` in the background; `appActivated` and `valueMatches` warnings.
- A docs page for the operator setups (second user session, virtual machine), with no code.

---

## 7. Spike gates

Steps 3 to 7 and 9 are the design note's checklist, unchanged in substance. X1 to X6 are new. Each run records the macOS version, the app and its version, and the result, in a dated note under `docs/ai-context/investigations/`. Gate 0 is steps 3, 4, 5, 6, 7 and 9: no slice from S3 on merges before they are recorded. Each slice also names the extra steps it waits on.

| Step | Experiment                                                                                                                                                                                             | Decides                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 3    | Chrome and Arc: walk the web tree before and after `AXManualAccessibility`, then `AXEnhancedUserInterface`. Record node count and walk time                                                            | Whether S6 sets only `AXManualAccessibility`; budget defaults              |
| 4    | `AXPress` on a native toolbar button and a web button in a background Arc window, and on a TextEdit and Finder control, while the person types in another app. Record whether the app activated itself | Whether background `click` ships, and for which kinds of element           |
| 5    | `AXSetValue` on a background tab's `<input>`; did the page's `input` listener fire                                                                                                                     | Whether background `fill` on web content ships, or refuses                 |
| 6    | `postToPid` of `a` and `Cmd+T` to Arc, TextEdit and Finder with another app frontmost                                                                                                                  | Confirms the key fallback refuses in the background (Option E rejected)    |
| 7    | Same, with the target window key and its app not frontmost                                                                                                                                             | Whether "window key, app not frontmost" ever permits keys (default: never) |
| 9    | Read `AXFocusedUIElement` before each post in steps 6 and 7 and compare with where the key landed                                                                                                      | Whether a focused-element containment check belongs before key posts       |
| X1   | Chrome and Arc, tree on: subrole and value of `<input type="password">`; does `AXSetValue` on it succeed; while Secure Event Input is on, does `AXSetValue` on a plain field succeed                   | S6 hard gate; Q3                                                           |
| X2   | `AXShowMenu` on a pop-up button of a background TextEdit window: does a menu appear, and does it take the person's next click or key                                                                   | Q4                                                                         |
| X3   | After background `AXPress` and `AXSetValue`, is the helper's own HID idle reading unchanged                                                                                                            | That background calls do not reset G8 for the person                       |
| X4   | Open a sheet and an app-modal dialog in TextEdit; read `AXWindow` of an element inside and outside the sheet, and `AXModal` on each window                                                             | The element binding and modal checks (3.2 steps 6 and 7)                   |
| X5   | Set `AXManualAccessibility` from the helper, `kill -9` the helper, restart it; check the flag before and after the replay. Repeat with VoiceOver on. Quit and relaunch the app and read the flag       | Section 4.3 table; T11, T12                                                |
| X6   | Background `AXSetValue` on a native `NSTextField`: does the app's key window or first responder change                                                                                                 | Whether `fill` needs a focus-change check                                  |

---

## 8. Slices

Each slice is one PR. CI runs TypeScript only, so every Swift change is verified by building the helper locally and by the Mac run the slice names.

| Slice | Scope                                                                                                                                                                                                                                                                                      | Waits on           | Static verification                                                                                                                                                               | Only a Mac run proves                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| S1    | Helper: read `kAXActionNamesAttribute` and `AXUIElementIsAttributeSettable` in `performElementAction` and `performSetValue`; emit `desktop-action-unsupported` for a missing action or setting, `desktop-action-failed` for every other `AXError`. Foreground behavior otherwise unchanged | none               | Swift build; `desktop-action-guard.test.ts` cases for both codes                                                                                                                  | That TextEdit and Finder controls list the actions the walker expects, and the foreground fallback still runs                       |
| S2    | `desktop_window_focus` under G8: `humanFirstFence` in `focusDesktopWindow`, `requireHumanIdle()` in `performFocusWindow`                                                                                                                                                                   | none               | Unit test with the fake helper: a focus while active refuses and the lock does not move                                                                                           | That the focus refuses while the person types and succeeds after the pause                                                          |
| S3    | Pure daemon pieces: `BROWX_DESKTOP_BACKGROUND_AX` reader in `desktop-config.ts`; a `backgroundAxFence` in `desktop-fence.ts`; `preflightDesktopAx` in `desktop-action-guard.ts`; the two new codes; `hello.features` in `DesktopHello`. No route uses them yet                             | Gate 0             | Unit tests for every row of the section 1 table; config parse tests                                                                                                               | Nothing                                                                                                                             |
| S4    | Helper background mode: `mode` param, the 3.2 check order, `appActivated`, `valueMatches`, `features: ["ax-background"]`                                                                                                                                                                   | Gate 0, X3, X4, X6 | Swift build; golden frames for the new results; client decode tests                                                                                                               | Background `AXPress` and `AXSetValue` on TextEdit and Finder while the person types in another app; every refusal in 3.2 reproduced |
| S5    | Substrate wiring: `clickElement`, `fillElement` and `runDesktopMenuPick` take the background route per 3.1, refuse per 3.5, add the warnings                                                                                                                                               | S4, X2             | `action-substrate-desktop.test.ts`: background success, each refusal, no pointer or key call on the background route, foreground route unchanged                                  | The four verbs end to end over MCP on a native app with another app frontmost                                                       |
| S6    | Chromium trees: `BROWX_DESKTOP_AX_TREE_APPS`, `axTreeEnable` and `axTreeRestore`, prior-value record, the journal and its replay, EOF, Stop and signal restore, the confirm text                                                                                                           | S5, step 3, X1, X5 | Config parse tests; `desktop-launch.test.ts` order (enable after claim, restore on close and on failed open); the journal's pure functions in a self-check like `lifecycle.swift` | Tree on and off in Chrome and Arc; restore after `kill -9`; VoiceOver's flag left alone; background `click` on web content (step 4) |
| S7    | Docs: section 6, a manual checklist for S4 to S6, the operator-setup page, CHANGELOG                                                                                                                                                                                                       | S6                 | `format:check`, `scripts/check-copy-rules.mjs`, `docs:build`                                                                                                                      | The checklist is run by hand                                                                                                        |

---

## 9. Open questions

| #   | Question                                                                                          | Recommended default                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | Background AX on by default for `macos-app`, or opt-in?                                           | Opt-in through `BROWX_DESKTOP_BACKGROUND_AX=1` for the first release. Revisit after S5 has Mac runs on three apps.                                                                                         |
| Q2  | Should background calls require the locked window to be on screen and not minimized?              | Yes. A minimized or off-screen window is one the person cannot see change.                                                                                                                                 |
| Q3  | Background `fill` while Secure Event Input is on in another app?                                  | Refuse with `macos-app-secure-input` in the first release. Relax only if X1 shows AX writes are unaffected and the owner accepts it; a password manager that keeps it on would block all background fills. |
| Q4  | Open menus in the background for `select` and `choose_option`?                                    | No. Revisit only if X2 shows a background menu neither appears over the person's work nor takes their input.                                                                                               |
| Q5  | Allow `AXEnhancedUserInterface` at all?                                                           | Only if step 3 shows it is needed, behind its own variable `BROWX_DESKTOP_AX_ENHANCED_APPS`, and never for an app where it was already on.                                                                 |
| Q6  | Allow tree enablement on high-reach browsers, given origin rules do not apply?                    | Yes, for apps listed exactly on both variables, with the per-open confirmation naming the reach. A browser on `BROWX_DESKTOP_AX_TREE_APPS` but not confirmed opens nothing, as today.                      |
| Q7  | Should the Browxai.app status item show when a session acts in the background?                    | Yes, a distinct state in the status item, in S7 or a follow-up. The Stop action already reaches every session.                                                                                             |
| Q8  | Add `BROWX_DESKTOP_BACKGROUND_AX` and `BROWX_DESKTOP_AX_TREE_APPS` to the RFC 0020 settings file? | Not in this RFC. The file may set only three keys today; adding two is an RFC 0020 change with its own validation and pane copy.                                                                           |
| Q9  | When `axTreeEnable` answers `unsupported`, refuse the open or open with a warning?                | Open with a warning. The flag is a convenience; the session's other fences do not depend on it.                                                                                                            |
| Q10 | Prior value unreadable but the attribute settable (unverified for Chrome)?                        | Treat the prior value as false and restore to false. X5 records whether any assistive tool sets `AXManualAccessibility`.                                                                                   |

---

## 10. Out of scope, stated

- **Private SkyLight activation calls.** Undocumented, version-dependent, and a release cannot promise them. They would also make an action change focus without the person seeing why.
- **`CGVirtualDisplay`.** A private SPI; Apple DTS said in August 2026 there is no public API for a desktop display. It hides the window and still shares one cursor and one key focus.
- **A second user session, a VM, Screen Sharing loopback.** Documented as setups the operator does, with the helper and its grants inside that session. browxai ships no code for them and makes no claim about how they behave in the background.

---

## Unverified

Every item below is a claim about macOS or Chromium this RFC relies on and nobody has measured. The step that decides it is in brackets.

- AX actions and value writes move no cursor and change no focus by themselves, per control type [4, X6].
- An app may activate itself after `AXPress` [4].
- `AXSetValue` on a web input fires, or does not fire, the page's `input` event [5].
- `AXManualAccessibility` builds the web tree on current Chrome and Arc; `AXEnhancedUserInterface` is needed or not [3].
- Chromium password inputs report `AXSecureTextField` and no plain value [X1].
- Secure Event Input does, or does not, affect AX writes [X1].
- A background `AXShowMenu` shows a menu that takes the person's input [X2].
- Background AX calls do not reset the HID idle time [X3].
- `AXWindow` of an element inside a sheet names the window, and `AXModal` is reported on app-modal dialogs [X4].
- The Chromium flag lives only in the app's process, and VoiceOver uses `AXEnhancedUserInterface` [X5].
- `postToPid` keys to a background app are dropped or misrouted by Chromium apps [6, 7].
- `AXFocusedUIElement` predicts where a posted key lands [9].
- A web page has no API that detects an assistive client.

---

## Corrections to the design note

Checked against `origin/main` at the commit this RFC lands on.

- The note says input requires "the target window ... is the app's focused window". Since the window lock, `requireForeground` also requires the window to be the app's topmost normal on-screen window (`frontmostCgWindowNumber`) and refuses any window id that is not a window server number.
- The note says the hit test "checks the pid, not the window". The helper's `requirePointInTarget` also refuses another full window of the same app over the point. The daemon's `hitTestFence` still checks the pid only.
- The note's identity-drift fix (store the window server number, refuse an ambiguous match) is built: `matchWindowId` in `accessibility.swift` and `lockableWindowId` in `desktop-fence.ts`.
- The note describes AX actions as working without the app frontmost. The API allows it, but the helper does not: `performElementAction` and `performSetValue` run `requireForeground`, and the daemon runs `foregroundFence` before `act` and `setValue`. The note's summary of the helper leaves this out.
- The note says the helper "must read" `kAXActionNamesAttribute` before calling. It never does, and every `AXError` becomes `desktop-action-failed`, which the daemon treats as "fall back to the pointer". A busy background app would trigger a pointer fallback today. S1 fixes it.
- The note's "refuse while the human is active" assumes the focus tool waits too. `desktop_window_focus` has no human-first check in the daemon or the helper. S2 adds it.
- Recommendation 3 does not mention that RFC 0016 D18 rejected exactly this. This RFC amends D18 for listed apps.
- Outside the note: RFC 0016 G15 says the helper exits when idle. `lifecycle.swift` keeps a managed helper up. Section 4.3 relies on the managed behavior.

---

## References

- `macos/desktop-helper/input.swift`: `performElementAction`, `performSetValue`, `requireForeground`, `requireSafeToPost`, `requireTargetNotDenied`, `requireNotSecureInput`, `requirePointInTarget`, `performFocusWindow`, `focusAndConfirm`, `deniedSystemBundleIds`
- `macos/desktop-helper/accessibility.swift`: `axWindowsFor`, `matchWindowId`, `liveFrontmostPid`, `frontmostCgWindowNumber`, `walkElement`, `readHumanIdleMs`, `hitTestPoint`
- `macos/desktop-helper/main.swift`: `dispatchRequest`, `mutatingMethods`, `serveClient`, the stop-marker timer and signal handlers
- `macos/desktop-helper/lifecycle.swift`, `protocol.swift`, `peer-auth.swift`; `macos/launcher/status-bar.swift` (`.stopHelper`)
- `src/engine/adapters/desktop/`: `desktop-fence.ts`, `desktop-lease.ts`, `desktop-launch.ts`, `desktop-protocol.ts`, `desktop-errors.ts`, `desktop-config.ts`, `desktop-app-policy.ts`, `desktop-high-reach.ts`, `connect-macos.ts`
- `src/page/desktop-action-guard.ts`, `desktop-action-helpers.ts`, `action-substrate-desktop.ts`; `src/session/desktop-ops.ts`; `src/engine/desktop-types.ts`
- `docs/threat-model.md`, the `native-desktop` entry
- RFC 0016 sections 5.1, 5.2, 8.2, 8.3, 8.4, 9 and D18; RFC 0020 section 1.2
- `docs/ai-context/investigations/2026-12-04-macos-agent-window-isolation.md` and its references (Chromium accessibility overview, Electron accessibility docs, Apple Developer Forums threads 842949 and 695941, TN2150)
