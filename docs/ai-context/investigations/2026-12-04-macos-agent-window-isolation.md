# macOS: an agent drives one granted window while the owner keeps working

Design note, not a root-cause write-up. No code. Question from the owner: can a `macos-app` session drive exactly one window he granted, while he keeps typing and clicking in his own windows, without the agent taking over the whole computer?

Short answer: partly. A hard per-session window lock is cheap and worth building now. Input that reaches a window without making it key and its app frontmost is possible for a subset of actions through Accessibility, and unreliable for keyboard input on Chromium-based apps. Full isolation (the owner's input and the agent's input never meeting) needs a second display surface the agent owns, and every option for that costs permissions, signing work or a private API.

Claims marked **(unverified)** were not confirmed against a primary source or a run on a Mac. Nothing in this note was measured; the spike checklist at the end is how to measure it.

## Where the helper stands today

Read from `macos/desktop-helper/input.swift` and `accessibility.swift` at the time of writing:

- Every key and pointer event is posted with `CGEvent.postToPid(pid)` (keys) or to the session event tap (pointer, scroll).
- Before every event the helper checks: not stopped by the operator, Accessibility trust, human idle (`CGEventSourceSecondsSinceLastEventType`), the target app is frontmost (`NSWorkspace.frontmostApplication`), the target window exists and is the app's focused window, and for keys that Secure Event Input is off and `AXFocusedUIElement` is not an `AXSecureTextField`.
- A key chord is one key down and one key up with the modifier flags set on both events. No separate modifier key events are sent.
- Window ids come from matching each AX window to a `CGWindowListCopyWindowInfo` entry by title and frame (within 4 points), then by frame alone, and fall back to a synthetic `ax-<pid>-<index>`. There is no direct AX-to-`CGWindowID` call (the helper avoids the private `_AXUIElementGetWindow`).

So input today already requires the target app frontmost and the target window focused. That is why the agent "takes over the computer": while it acts, its window must be in front, and the human-idle pause is the only thing that keeps the two from typing over each other.

## (a) A hard per-session window lock

Goal: a session is bound at open (or at its first `desktop_window_focus`) to one window id, and every read and input the session makes is refused unless it addresses that window.

What the helper can verify cheaply, per event:

- The window id in the request equals the session's granted id. Pure comparison in the daemon, before any helper call.
- The granted window still exists for the target pid, is on screen and not minimized. One `CGWindowListCopyWindowInfo` call plus one AX `kAXWindowsAttribute` read, both already made today.
- The granted window is the app's `kAXFocusedWindowAttribute` and the app is frontmost. Already checked today.
- For pointer events, the point is inside the granted window's frame and the hit test lands on the target pid. Already checked today; the hit test checks the pid, not the window.

What it cannot verify cheaply, and the races that remain:

- **Identity drift.** A window id matched by title and frame is not stable: two windows of one app with the same size and position (a common case for browser windows opened from one another) can swap ids between two reads, and a title change plus a move breaks the match and drops to the synthetic index id, which then shifts when another window opens. A lock keyed on that id can follow the wrong window. A stable key needs the real `CGWindowID` for the AX element. The only direct route is the private `_AXUIElementGetWindow` (unverified as still present on macOS 26). Without it, the lock should store the `CGWindowID` from the window list and re-match conservatively: refuse when more than one window matches.
- **Check-then-post window.** Every check runs before `postToPid` and nothing holds the focus between them. If the owner clicks another window in the same app in those few milliseconds, the event lands in the window he just focused. The window is small but real. No public API makes check-and-post atomic.
- **Hit test granularity.** The hit test checks the pid. A popover, sheet or second window of the same app over the granted window passes it. Adding a window check needs the window under the point, which the window list gives by z-order and bounds (cheap) but not for child windows such as menus and popovers (unverified).
- **Keys follow the app's key window.** A key event posted to a pid goes to that app's key window and its first responder, not to a window id. If the app moves key status to another of its own windows between the check and the post (a dialog, a new tab torn off), the keys follow it.

Verdict: build the lock. It turns "the agent may touch any window of an allowlisted app" into "the agent may touch the one window it was granted, and refuses when it cannot tell which window that is". It does not by itself let the owner keep working, because input still needs the window key and the app frontmost.

## (b) Input that does not steal focus

### Accessibility actions on the target window

`AXUIElementPerformAction` and `AXUIElementSetAttributeValue` are sent to an element of the target app over the AX IPC channel. They do not need the app frontmost, do not move the cursor and do not go through the human's event stream. On native AppKit controls:

- `AXPress` on buttons, checkboxes, menu items and links works in the background on native controls (widely relied on by assistive tools; unverified per control type).
- `AXSetValue` (`kAXValueAttribute`) works on standard text fields and fires the control's value-changed path, but not necessarily the per-keystroke handlers an app may use for validation or autocomplete (unverified).
- `AXShowMenu`, `AXIncrement`, `AXDecrement`, `AXConfirm`, `AXCancel` exist where the element lists them in `kAXActionNamesAttribute`. The list is per element, and the helper must read it before calling.
- `AXRaise` on a window brings it to the front of its app's windows. It changes what the owner sees, and on its own it does not activate the app (unverified). It is a focus-changing action and belongs with the fallback below, not with background input.

On Chromium-based apps (Chrome, Arc, Electron apps):

- Chromium builds the web-content accessibility tree only when it believes an assistive client is present. The historical trigger is a client setting `AXEnhancedUserInterface` on the app element. Electron also honors `AXManualAccessibility`, set by a third-party tool on the app element, and documents that use. Chromium changed its enablement heuristics for macOS Sonoma and filters short-lived `AXEnhancedUserInterface` flips with a timer. Whether current Chrome and Arc builds honor `AXManualAccessibility` is unverified.
- Setting `AXEnhancedUserInterface` has a known side effect: some apps animate or reposition windows differently while it is on, because window managers also key off it (unverified for Arc).
- Before the tree is built, the web content shows as a few opaque groups, so `snapshot` sees almost nothing. After it is built, the tree can be large and slow to walk.
- On web content, `AXPress` maps to a click on the DOM node and works for buttons and links in the background (unverified for Arc). `AXSetValue` on an `<input>` or `<textarea>` sets the value, and whether it fires the page's `input` events is unverified; frameworks that track their own state may ignore it. There is no AX action for a keyboard shortcut, for typing into a `contenteditable` editor, or for drag.
- A third-party write-up (May 2026) reports that Chromium and Electron apps expose an incomplete AX tree while in the background and that `AXPress` is unreliable there, so that project falls back to synthetic mouse events plus an activation step.

### `CGEvent.postToPid` for keys and pointer

- `postToPid` delivers the event to the target process's event queue and bypasses the system's routing to the frontmost app. It does not move the cursor.
- macOS accepts the post when the posting process holds the right TCC grant (below). It does not refuse because the target is in the background.
- Whether the app acts on it is the app's choice. AppKit dispatches key events to the key window's first responder. An app whose window is not key can drop the event or send it somewhere the owner did not expect. A developer forum report (2022) describes an app that ignores `postToPid` key events while unfocused, and the May 2026 write-up says events are discarded when the app's window is not key or main, which is why it sends an activation event first.
- Keyboard shortcuts that are menu key equivalents (Cmd+T, Cmd+W) go through `NSApplication`'s main menu. Whether a background app's main menu handles a posted key equivalent is unverified, and it is the case `shortcut` needs.
- Chromium handles keys in the browser process and forwards them to the renderer of the focused tab. A background window with no focused web contents most likely drops typed characters (unverified).
- Background-activation tricks exist: posting an AppKit-defined activate event, a "primer" click, or private SkyLight calls (`SLEventPostToPid`, `SLPSPostEventRecordTo`) that switch AppKit activation without raising the window. Third-party projects use them, and their own write-ups say results vary by app and may depend on undocumented behavior. They are private or undocumented, and a macOS update can break them.

### Secure Event Input, `AXFocusedUIElement`

- While any process has Secure Event Input on (a password field anywhere, some terminal settings, password managers that keep it on in the background), event taps stop seeing keystrokes. Apple documents that effect in its technical note on the API. Whether `postToPid` into another app still delivers in that state is unverified; the helper refuses then, and should keep refusing.
- `AXFocusedUIElement` on the target app names the element that would receive keys. Reading it before every key post is cheap, and it is the only honest "where do these keys go" check: refuse when it is not inside the granted window, or when it is a secure field.

### TCC permissions involved

- **Accessibility** (`kTCCServiceAccessibility`): needed for every AX read and action, and for posting events. The helper already holds it.
- **Post event** access: `CGPreflightPostEventAccess` and `CGRequestPostEventAccess` (macOS 10.15 and later) gate synthetic event posting. In System Settings it appears under Accessibility (unverified for macOS 26).
- **Input Monitoring** (`kTCCServiceListenEvent`): needed only to read other processes' key events through an event tap. Not needed to post. A design that suppresses the owner's focus messages with `CGEvent.tapCreateForPid` (as one third-party project does) needs it.
- **Screen Recording**: needed for window capture through ScreenCaptureKit. The helper already holds it.
- Automation (Apple Events) is not needed for any of the above.

Verdict: AX-first input lets the agent press buttons and set plain field values in a background window on native apps without touching the owner's focus. On Chromium-based apps it is partial at best. Keyboard input and shortcuts still need the window key and, in practice, the app frontmost. The honest design is AX first, then a focus-requiring fallback that refuses while the human is active instead of taking focus.

## (c) A display or session the agent owns

| Option                                     | What it isolates                                                                                                                                  | What it costs                                                                                                                                                                                                                                                                                                                                      | Status                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Virtual display (`CGVirtualDisplay`)       | The agent's window lives on a display the owner never looks at. Pointer input still shares the one cursor, and keys still go to the frontmost app | A private CoreGraphics SPI. Apple DTS said in August 2026 there is no public API for creating a desktop display, and that the SPI several apps use is not public. No Mac App Store distribution. Developer ID signing and notarization accept it (unverified). Can break in any macOS update                                                       | Possible, unsupported, and it fixes only what the owner sees |
| DriverKit display driver                   | Same as above                                                                                                                                     | A DriverKit extension and an Apple-granted entitlement (unverified which one), user approval in System Settings                                                                                                                                                                                                                                    | Supported path in principle, heavy, entitlement not in hand  |
| Second user session (Fast User Switching)  | Separate window server session: separate cursor, focus and frontmost app                                                                          | A second macOS account with its own TCC grants and login. The agent's helper must run inside that session. A switched-out session's windows are not on the physical display, and whether it keeps rendering and accepting posted events while in the background is unverified. Apps and logins must be set up again in that account                | Plausible, needs the spike                                   |
| Virtual machine (Virtualization framework) | Complete: its own OS, display, input and clipboard                                                                                                | The `com.apple.security.virtualization` entitlement on the host app, a macOS guest image (the macOS licence allows a small number of additional macOS instances per Mac, unverified exact terms for macOS 26), RAM and disk, and a helper inside the guest with its own Accessibility grant. The owner's real apps and logins are not in the guest | Strongest isolation, the most setup                          |
| Screen Sharing loopback                    | Viewing another local session in a window                                                                                                         | Screen Sharing to the same user's own session on the same Mac is refused (unverified on macOS 26). Connecting to a second local account's session needs that account and Remote Management or Screen Sharing on. It shows a session, it does not create one                                                                                        | Only useful together with the second-session option          |

None of these changes signing for the existing helper. A VM or a virtual display adds a new entitlement or a private API to the app, which is an owner decision.

### Reviewer additions, all unverified

These came from a review pass and have not been measured. Treat them as things the spike should check, not as facts.

- **Second local account plus Screen Sharing.** A switched-out console session may lose its on-console status, so WindowServer could stop rendering it and refuse posted events and capture for it. Screen Sharing connected to a second local account may instead create a separate active session with its own virtual display for that account. If that holds it is the strongest option here that uses no private API and no VM, so spike step 11 should test it first.
- **Virtualization framework.** The macOS licence is reported to allow up to two additional macOS guest VMs on Apple hardware. Confirm the exact terms for macOS 26 before relying on it.
- **`_AXUIElementGetWindow`.** The private HIServices call that maps an Accessibility element to its `CGWindowID` is used by several window managers and is reported to pass Developer ID notarization (the Mac App Store rejects it). Using it would make the window id exact instead of a title and frame match. Keeping the ambiguous-match refusal as the fallback stays the right posture either way.

## Recommendation, ranked by safety, then effort

1. **Window lock with honest focus verification.** Bind each session to one window at grant time. Store the `CGWindowID` from the window list, refuse when the match is ambiguous, refuse every input whose window is not the granted one, and before each key post check that `AXFocusedUIElement` is inside the granted window. Low effort, raises safety, no new permission. It does not let the owner type in parallel.
2. **AX-first input with a refusing fallback.** For `click`, `fill`, `select` and `choose_option`, use `AXPress`, `AXSetValue` and the element's listed actions on the granted window without requiring it frontmost. When an action needs keys or the pointer, require the window key and the app frontmost, and refuse with a named code while the human is active, instead of raising the window. Medium effort. Gives real parallel work on native apps, little on Chromium-based apps.
3. **Opt-in Chromium tree enablement.** Set `AXManualAccessibility` (and, only if the spike shows it is needed, `AXEnhancedUserInterface`) on an allowlisted Chromium-based app at session open, and clear it at close. Low effort, but it changes the app's behavior, so it stays opt-in per app.
4. **Second user session or VM** for owners who need full parallel use, documented as a setup the operator does, with the helper installed inside. High effort, no private API.
5. **Not recommended now:** private SkyLight activation calls and `CGVirtualDisplay`. They work for some apps on some macOS versions, and a browxai release cannot promise either.

## Spike checklist for the owner's Mac

Each experiment records the macOS version, the app and version, and the result. Run with the helper's Accessibility grant, the owner typing in another app during the "background" cases.

1. **Window id stability.** Open two Arc windows of the same size at the same position. List windows twice, close and reopen one, rename a tab. Expected: ids swap or fall back to `ax-` ids at least once.
2. **`_AXUIElementGetWindow` presence.** Call it on each AX window and compare with the window list. Expected: present and stable (unverified); record if it is missing.
3. **AX tree in Chromium-based apps.** For Chrome and Arc, walk the web-content tree before and after setting `AXManualAccessibility`, then `AXEnhancedUserInterface`. Expected: web content is opaque before; one of the two attributes builds the tree; record node count and walk time.
4. **`AXPress` in the background.** Press a web button and a native toolbar button in a background Arc window while the owner types in TextEdit. Expected: native button works; web button works only after step 3, and may not work while Arc is in the background.
5. **`AXSetValue` on a web input.** Set a value in a background tab's `<input>`, then check whether the page's `input` listener fired. Expected: value set, listener unverified.
6. **`postToPid` keys to a background app.** Post `a` and `Cmd+T` to Arc, TextEdit and Finder while another app is frontmost. Expected: TextEdit and Arc drop or misroute typed characters; record whether `Cmd+T` opens a tab without activation.
7. **Same, with the target window key but its app not frontmost.** Expected: some apps accept typed keys, Chromium-based apps drop them (unverified).
8. **Secure Event Input.** Turn on Secure Keyboard Entry in Terminal, then post a key to TextEdit. Expected: record whether it is delivered; the helper should refuse in this state either way.
9. **`AXFocusedUIElement` as a routing check.** Before each post in steps 6 and 7, read it and compare with where the key landed. Expected: it predicts the landing element in every case.
10. **Check-to-post race.** Script a click into another window of the same app 0 to 20 ms after the helper's focus check, and record where the key lands. Expected: a few landings in the wrong window.
11. **Second user session.** Log a second account in with Fast User Switching, run the helper there, switch back, and drive TextEdit in the background session. Expected: unverified; record whether tree reads, AX actions, posted events and window capture work while switched out.
12. **Virtual display.** Out of scope for this spike unless the owner accepts a private API; if run, record whether a window moved to a `CGVirtualDisplay` still accepts posted pointer events at its coordinates.

## References

- Chromium source, "Accessibility Overview" (`docs/accessibility/overview.md`), read December 2026: Chromium enables accessibility when a client sets `AXEnhancedUserInterface`.
- Chromium commit "[Mac A11y Sonoma] Refine a11y detection and enablement on macOS Sonoma", 2023 (search summary only; the page did not load on 2026-12-04).
- Electron documentation, "Accessibility" tutorial, read 2026-12-04: `AXManualAccessibility` set programmatically by third-party assistive technology.
- Apple Developer Forums thread 842949, "Is there a supported public API to create a macOS desktop display?", August 2026, accepted answer by Apple DTS.
- Apple Developer Forums thread 695941 (2022): an app not responding to `CGEventPostToPid` without focus.
- Apple Technical Note TN2150, "Using Secure Event Input Fairly" (legacy document, read through a search summary).
- Apple documentation, `CGEvent.postToPid(_:)` and Quartz Event Services, read December 2026.
- Bridge blog, "macOS can support two cursors at the same time", 2026-05-21: background input through AX first, then activation events and `postToPid`; reports on Chromium and Electron.
- cua-driver README and Hermes agent computer-use docs, read 2026-12-04: background input through private SkyLight SPIs.
- browxai source: `macos/desktop-helper/input.swift`, `macos/desktop-helper/accessibility.swift`, `macos/desktop-helper/capture.swift`.
