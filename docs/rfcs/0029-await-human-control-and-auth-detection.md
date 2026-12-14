# RFC 0029: A clickable control and sign-in detection for `await_human`

**Date:** 2026-12-14
**Status:** Built. All six slices are in, with the owner decisions and the deviations listed at the end.
**Extends:** the human channel in `docs/threat-model.md` section 7, the operator channel and live view in the same section, and [RFC 0013](0013-stdio-socket-bridge.md) (the stdio bridge to the app's daemon).
**Release:** additive. New optional input field and new optional output fields on `await_human`, one new refusal while a prompt is pending, one new `resolved` outcome on the operator wire.

---

## Directive

The owner asked, verbatim: "can we fix the waiting for human prompt so browxai actually renders some control or is more smart in detecting when the authentication is completed so I don't have to either interrupt/stop the agent when I finish authenticating or running some weird devtools/command that I barely remember when finishing authentication?"

Two pillars follow from it:

1. **A control a person can click** while `await_human` waits: Done, Confirm, Choose, Input and Cancel.
2. **Sign-in detection** for `acknowledge` waits, so a finished login ends the wait with no click at all. The control stays up as an instant override.

Hard invariants for both:

- A person completes every human prompt. No agent and no page can answer one.
- Detection may end an `acknowledge` wait only. It never answers `confirm`, `choose` or `input`, and never answers a confirm hook or an `ask-human` policy.
- Secrets are never logged. Capability gates do not change. No new off-by-default feature flag. Fail closed.

## What exists today

Read from the files named. Line numbers are at `origin/main` 505466a8.

### `await_human` end to end

- **Registration.** `src/tools/batch-human-tools.ts:60-154`, capability `human` (on by default). Input: `kind` (`acknowledge` default, `confirm`, `choose`, `input`), `prompt`, `choices`, `timeoutMs`, `secret`, `secretName`, `session`. There is no `until` or any other completion condition on the tool.
- **Precheck.** `awaitHumanPrecheck` (`src/tools/await-human-secret.ts:38-51`) runs the gate, adds `secrets` when `secret:true`, and refuses `secret` on any kind but `input`.
- **Timeout.** Default 300,000 ms, capped at 3,600,000 ms (`batch-human-tools.ts:119`). An unanswered prompt ends with `timedOut:true`, `value:null`.
- **Ticket.** `bridge.newTicket()` is 3 random bytes as hex (`src/helper/bridge.ts:153-155`).
- **Where the prompt goes.** One `log.info` line on stderr (`batch-human-tools.ts:128`) with the DevTools call to type: `__browx.proceed("<ticket>")`, `__browx.confirm(true|false, "<ticket>")`, `__browx.choose(<index>, "<ticket>")` or `__browx.input('text', "<ticket>")` (`batch-human-tools.ts:23-38`), plus the world name to pick in the DevTools console (`bridge.ts:139-149`). stderr belongs to the MCP client, so in Claude Code the person has to find it in the MCP log.
- **What the agent gets.** `{ kind, value, timedOut }` (`batch-human-tools.ts:143`), `{ kind, value:"<NAME>", secretName, timedOut }` for a secret input, or `{ kind, value:null, timedOut:false, error }` (`batch-human-tools.ts:144-151`). An operator Abort is `error: "operator-aborted: ..."` (`bridge.ts:368-370`).

### The DevTools path and why page JS cannot answer

- `BrowxBridge.wirePage` (`bridge.ts:185-251`) opens a CDP session per page, adds a binding with a random name (`__browx_human_<24 hex>`, `bridge.ts:107`) scoped by `Runtime.addBinding({ executionContextName })` to an isolated world named `browxai-<12 hex>` (`bridge.ts:116`, `bridge.ts:225-228`), installs the helper there on every new document (`Page.addScriptToEvaluateOnNewDocument` with `worldName`, `bridge.ts:229-233`) and creates the world in the main frame now (`bridge.ts:234-239`).
- A binding call counts only when CDP reports it came from a context of that world (`bridge.ts:210-220`). A context with an extension origin is refused even with the right name (`bridge.ts:197-205`).
- The page's main world gets a display-only `window.__browx` stub whose methods log a hint and return `false` (`src/helper/browx-page.ts:31-54`). The real helper lives in the isolated world (`browx-page.ts:62-86`).
- Answers carry the ticket. Nothing queues: an answer with no pending waiter, or the wrong ticket or name, is dropped and logged (`bridge.ts:385-404`).
- Engines with no CDP (firefox, webkit, safari, the native engines) get no channel and refuse with `no-human-channel` (`bridge.ts:327-334`).
- Threat-model rows: `docs/threat-model.md:265-385`. Pinned by `test/keystone/human-channel.keystone.test.ts`.

### Two defects found on the way

1. **Cancel from DevTools does nothing.** The helper's `__browx.abort(reason, ticket)` emits a signal named `abort` (`browx-page.ts:78`), but `await_human` waits on `proceed` or `respond` (`batch-human-tools.ts:129`), and `onSignal` skips a waiter whose name differs (`bridge.ts:393`). The abort is dropped. A person on the DevTools path can answer or wait out the timeout, nothing else.
2. **Interrupting the agent does not end the wait.** The wire callback takes only the arguments (`src/tools/host-build.ts:540-554`), so the MCP request's cancel signal never reaches the handler. When the owner presses Escape in Claude Code, the waiter (and, on the operator path, the app's alert) stays until the timeout, up to 5 minutes by default and an hour at most. The next `await_human` gets a new ticket, so the stale waiter answers nothing, but it holds a slot (12 human requests on the operator channel, `src/helper/operator-frames.ts:72-74`).

### The operator channel and Browxai.app

- **Gate.** `operator-channel`, off by default, start-time only. Needs `BROWX_OPERATOR_SOCKET` and `BROWX_OPERATOR_TOKEN` (`src/helper/operator-channel.ts:482-536`). browxai dials a Unix socket; it opens no listener (`operator-channel.ts:1-25`, `docs/integrations/remotxai.md` "Direction").
- **Exclusive.** With the channel on, `awaitSignal` goes to the daemon and registers no DevTools waiter (`bridge.ts:326`, `bridge.ts:348-383`). DevTools answers are ignored.
- **Human frames** carry `humanKind`, the cleaned prompt and choices, and accept `done` or `abort` (`operator-frames.ts:147-165`). browxai withdraws a request with a `resolved` frame whose outcome is one of `approved`, `denied`, `done`, `aborted`, `timeout` (`src/helper/operator-channel-remember.ts:26`, `operator-channel.ts:257-264`).
- **Browxai.app** hosts the socket (`macos/launcher/status-operator-host.swift`). It hosts nothing in an unsigned or ad hoc build (`status-operator-host.swift:110`). Every prompt is an app-modal `NSAlert` and the app activates itself first (`macos/launcher/status-prompt-alert.swift:1-17`). `acknowledge` shows OK and Abort (`docs/threat-model.md:613-618`, `macos/launcher/status-prompt-model.swift:263`). The status panel (`StatusMenuPanel`, `macos/launcher/status-popover.swift:284`) shows no pending prompt and has no prompt control.
- **A `resolved` frame with an unknown outcome already dismisses the alert.** `handleResolved` maps every outcome except `timeout` to `.cancelled` (`macos/launcher/status-operator-server-model.swift:358-371`). So a new outcome is safe against the shipped app.
- **Who reaches it.** Only a daemon the app's launcher started, which an MCP client reaches through `browxai bridge` (RFC 0013). A stdio MCP server that the client starts as `node dist/cli.js` (what `browxai init` writes for a checkout) has no operator channel and no app card.

### Live view

`live-view` (off by default, needs `operator-channel`) streams JPEG frames to the daemon and nowhere else (`docs/threat-model.md:667-749`). It is output only: the protocol has no input frame, and Browxai.app never sends `view.start` (`status-operator-server-model.swift:297-298`). Nothing in the repository renders it today, and nobody can click through it.

### Other completion signals

- `wait_for` waits for an element or visible text, nothing else (`src/tools/action-form-tools.ts:69-122`). No URL, cookie or "element gone" condition exists anywhere on the tool surface.
- `watchForChallenge` and `classifyChallenge` (`src/page/challenge.ts:115`, `:174`) recognise Cloudflare, Anubis and generic interstitials from the document response and in-page markers. `ActionResult.challenge` reports one. The module's own header names `await_human` as the handoff.
- Cookies are readable through the context (`cookies_list`, `cookies_get`), and navigation events are available on every page. Nothing ties either to `await_human`.

### Answer to "is there any clickable path in a standalone MCP run today?"

No. On a stdio server with no Browxai.app, the only answer path is typing a call in the DevTools console of the right isolated world, with a ticket read from stderr. Headless sessions have no DevTools at all, so a headless standalone `await_human` can only time out.

## Pillar 1: the control

### Options

|                                  | A. In-page control in the isolated world                            | B. Browxai.app card (operator channel)                 | C. Separate control window in the same browser      | D. Localhost page                                                | E. OS dialog spawned by browxai | F. MCP elicitation                           |
| -------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------- | -------------------------------------------- |
| Standalone stdio run             | yes                                                                 | no (needs the app's daemon)                            | partly                                              | yes                                                              | yes                             | yes, if the client supports it               |
| Headed managed                   | yes                                                                 | yes, via bridge                                        | yes                                                 | yes                                                              | yes                             | yes                                          |
| Headless                         | renders, nobody sees it (live view is output only)                  | yes                                                    | no                                                  | yes                                                              | yes, if a desktop exists        | yes                                          |
| Attached Chrome                  | yes, leased tab only                                                | yes, via bridge                                        | uncertain (a new window in the person's own Chrome) | yes                                                              | yes                             | yes                                          |
| Linux server or container        | no person at the browser                                            | yes, if the daemon has a host                          | no                                                  | yes, with port forwarding                                        | no desktop                      | yes                                          |
| Who can forge an answer          | trusted CDP input from the agent's own tools; same-user CDP clients | same-user process with the token (documented residual) | the agent if it can reach the window                | the agent (it can `navigate` to localhost and click, or curl it) | the agent with `native-desktop` | the MCP client, which is the agent's harness |
| DOM footprint in the target page | yes, one host element                                               | none                                                   | none                                                | none                                                             | none                            | none                                         |
| New process, port or listener    | none                                                                | none new                                               | none                                                | a listener                                                       | a child process per prompt      | none                                         |

Notes on each:

- **A.** Detailed below. It is the only option that puts the button next to the login form with nothing new running.
- **B.** Already ships and already covers every kind. It reaches only runs on the app's daemon, which the owner's checkout runs are not. It stays exactly as it is.
- **C.** A persistent managed context (`launchPersistentContext`) has no `Browser` to create a second context in, so the window would sit in the session's own context, where `context.on("page")` and session code treat it like a popup the agent can reach. Needs more proof than it is worth.
- **D.** The agent can reach localhost through `navigate` and `click`, and a shell-equipped agent can reach it with curl. The token in the URL would be the only barrier, and stderr is where a token would be printed. Rejected.
- **E.** Out of the agent's reach unless `native-desktop` is on. Three platform backends, focus stealing while the person types a password, no use on servers. Kept as a later option.
- **F.** The threat model already notes the constraint: elicitation must be sent inside the pending `tools/call` (`docs/threat-model.md:382-385`). The answer comes from the agent's own harness, so whether a person answered depends on the client. That widens who can answer, which is a posture change and the owner's decision (open question 2).

### Recommended: A, the in-page control

Shown when all of these hold: the session has a human channel on a CDP engine, the operator channel is off, and the prompt is an `await_human` (not a confirm hook or `ask-human` policy; those keep their current paths in this RFC). With the operator channel on, the app card stays the only answer path, unchanged.

**Where it lives.** A host element with a random tag name, attached to `document.documentElement` of the session's top frame, created from the session's isolated world (the same `browxai-<random>` world the bridge already makes). It holds a closed shadow root. All listeners are added from the isolated world, so the page's JS shares the DOM but not the listeners, the helper or the binding. The host is shown with `popover="manual"` so it sits in the top layer, and is removed the moment the wait ends.

**What it shows.** Fixed title per kind, the agent's prompt as untrusted text (cleaned, one line, cut, the same rules as the app card), and:

- `acknowledge`: Done, Cancel.
- `confirm`: No (default focus), Yes, Cancel.
- `choose`: up to 3 choices as buttons, 4 to 32 in a select, Cancel.
- `input` (not secret): a text field, OK, Cancel, and a line saying the page can see what is typed here. Key events are composed, so a page listener on `window` sees keystrokes even inside a closed shadow root.
- `input` with `secret:true`: no field. The control says to answer in DevTools (or in the app when the channel is on). A password typed into page DOM is readable by the page's key listeners.

**How a click becomes an answer.**

1. The click handler runs in the isolated world and requires `event.isTrusted`. Page JS cannot make a trusted event: `host.click()`, `dispatchEvent` and synthetic key events all arrive untrusted.
2. The control arms 600 ms after it was last shown, moved or resized. Clicks before that are ignored. This stops a page from moving it under a click the person already aimed at something else.
3. At click time the handler checks an `IntersectionObserver` with `trackVisibility:true` (Chromium's occlusion-aware v2) reports the button visible, and that `elementsFromPoint` at the click lands on the host first. A page that sets the host's opacity to 0, covers it, filters or transforms it, or puts its own top-layer element over it gets an ignored click and a "click again" notice inside the control.
4. The handler emits through the isolated-world helper with the prompt's ticket, the same binding the DevTools call uses. The server does not need to tell a control click from a DevTools call: both come from a person in the isolated world.
5. A window capture listener is registered from the isolated world at document start (the isolated-world script runs before page scripts), so a page listener calling `stopImmediatePropagation` on `window` cannot hide the click from it.

**The agent's own input is the real threat.** Playwright clicks and key presses go through CDP `Input.dispatch*`, which the renderer marks trusted. So the agent could `click` Done. The fix is a hold: while an `await_human` is pending on a session, every tool on that session whose capability is `action`, `navigation`, `eval`, `clipboard`, `canvas`, `file-io`, `extensions` or `device-emulation` refuses with `human-prompt-pending` and the prompt's kind. Reads (`snapshot`, `screenshot`, `find`, the network and console reads) still run. This reuses the existing hold pattern (`shouldHold` in `src/tools/byob-hold.ts`, wired at `src/tools/host-build.ts:437-443` and `:483`) and its completeness fitness test. The hold applies on every path, operator channel included, so the session belongs to the person while they sign in.

**What the page can still do.** Remove or hide the host (the isolated world re-adds it through a `MutationObserver`, and gives up after 20 removals in 10 s with a log line). Draw a fake control (its buttons reach nothing). Block the person from clicking (denial of service; the prompt then times out or is answered from DevTools). None of these answers a prompt.

**Keeping it out of the agent's view and the bot detector's.**

- `snapshot`, `find`, `text_search`, `dom_export`, `element_export` and `inspect` drop the host's subtree. The server resolves the host's `backendNodeId` through the isolated world and filters `Accessibility.getFullAXTree` results (`src/page/a11y.ts:116`) and DOM walks by it.
- `screenshot` while a prompt is pending hides the host for the capture through the isolated world.
- The replay recorder skips the host by the tag the server picked for it.
- The footprint a page can see is one element in the top layer with a random tag, present only while a person is asked. A bot detector that scans the DOM during a login can see it. This is the one residual cost of option A, and the reason the control is never present outside a pending prompt.

**CSP, Trusted Types and frames.** Isolated-world scripts are not blocked by the page's `script-src`. Styles go through a constructed `CSSStyleSheet` in `adoptedStyleSheets` and the CSSOM, nodes through `createElement` and `textContent`, so `style-src` and `require-trusted-types-for` have nothing to block. This needs a keystone on a strict-CSP page and a Trusted Types page. The control is drawn in the top frame only. A login inside an iframe still gets the control in the top frame.

**Navigation.** The bridge already learns each new isolated-world context (`bridge.ts:197-205`). While a prompt is pending, the server evaluates the control into each new top-frame context, so it survives full navigations, redirects and SPA route changes. Popups opened from a wired page get it too; the person may sign in there.

**Accessibility.** `role="region"` with an accessible name, an `aria-live="polite"` announcement when it appears, 44 px targets, visible focus, no focus theft (the person is typing into the page), in the tab order, Escape inside the control is Cancel. Reduced motion is respected. Copy comes from `src/i18n` in every shipped locale.

**Headless.** The control renders but nobody sees it, and live view has no input path. Headless runs keep the DevTools-free reality of today: detection (pillar 2), the timeout, or the operator channel.

### Cancel and interrupt fixes

- `__browx.abort(reason, ticket)` and the control's Cancel end the matching wait with `error: "human-aborted: ..."`, the same shape as `operator-aborted`.
- The wire callback passes the MCP request's `AbortSignal` to the handler. `await_human` aborts its waiter on it, and on the operator path sends `resolved` with `aborted`, so the app's alert comes down when the agent is interrupted.

## Pillar 2: sign-in detection

### Input

```text
until?: "auto" | "none" | {
  urlMatches?: string,          // glob on origin + path, query and fragment ignored
  urlLeft?: true,               // origin + path differs from the page at ask time
  cookie?: { name: string, domain?: string },   // present in the session's context
  selectorVisible?: string,
  selectorGone?: string,
  settleMs?: number             // default 2000, 500 to 30000
}
```

- Valid with `kind:"acknowledge"` only. Any other kind with `until` is a schema refusal before anyone is asked.
- Default `"auto"`. `"none"` turns detection off for one call. There is no config key and no capability for it: requested features ship on, and detection ends only a wait that carries no decision.
- With an object, every condition named must hold (AND).

### What "done" means

A condition set is true only when it has held without a break for `settleMs`, with no main-frame navigation and no document request in flight during that window, checked again at the end. So a chain of redirects (OAuth callback, SSO hops) restarts the window each hop and completes only on the last page.

`"auto"` arms only when the page at ask time shows a sign-in surface: a visible password field, a one-time-code field (`autocomplete="one-time-code"` or a short numeric code input), or an anti-bot challenge that `challenge.ts` recognises. Otherwise `"auto"` is the same as `"none"`, so a wait such as "pick the right account and press Done" is not ended by a navigation.

When armed, `"auto"` completes when all of these hold:

1. No sign-in surface on any of the session's pages (popups included).
2. The current page's origin and path were never seen with a sign-in surface during this wait.
3. The current page's site (registrable domain) is the site the wait started on, or a site where no sign-in surface was seen. This keeps an identity provider's consent page (same site as its login page, no password field) from counting.
4. The settle window above passed.

MFA stays pending because the code page is a sign-in surface. A two-step login (email page, then password page) stays pending because each step shows one. A login that ends on the same URL (an SPA that swaps the form for the app) completes once the surface is gone and the path was never seen with a surface after the swap; if the path is the same, rule 2 holds it, and the person clicks Done.

**The probe.** A server-owned page-side function (`src/page/auth-surface.ts`, a real TypeScript function literal with `/// <reference lib="dom" />`) evaluated in the session's isolated world every 500 ms while armed, plus a run on every `framenavigated`. It returns booleans and counts, never field values. Cookie checks read names through the context and compare names only. No value, cookie or URL query reaches a log line or a result.

### What the agent gets

Additive fields on the result:

- `completedBy`: `"person"`, `"detected"` or absent on timeout and errors.
- `via`: `"control"`, `"devtools"` or `"operator"` when a person answered. The server knows which because the control's emit adds a field the DevTools helper call does not; both are in the isolated world, so this field is informational and decides nothing.
- `detected`: `{ rule: "auto" | "until", url }` with the URL redacted to origin and path.

A detected completion is not a person's answer. The tool description says so, and tells the agent to check the page (a `snapshot`, or `verify_*`) before going on.

### The control as override

When detection fires while the control is shown, it shows "Looks signed in. Continuing in 3 s." with a Not yet button. Not yet disarms detection for the rest of this wait, so only Done ends it. Done is always there for an instant finish. Headless and operator-channel runs have no countdown and complete at the end of the settle window.

### Operator channel

Detection runs there too. When it fires, browxai sends `resolved` with a new outcome `detected` and `by: "browxai"`. The shipped app already brings the alert down on any outcome but `timeout` (`status-operator-server-model.swift:364`). A later app slice adds a `.detected` cause and a status line.

### Why a page or agent cannot abuse it

- A page controls its own URL, DOM and cookies, so a hostile page can make detection fire. The effect is that an `acknowledge` wait ends early with `completedBy:"detected"`. `acknowledge` carries no decision, and nothing else in browxai waits on it: confirm hooks and every `ask-human` policy wait on `respond` with a confirm value (`src/policy/confirm.ts:512-531`, `src/session/playwright-post-wire.ts:73-90`). So no gate opens.
- The agent can pass a condition that is true at once. That is the agent choosing not to wait, the same as not calling `await_human`. It answers nothing on anyone's behalf.
- The bridge gets one new internal method that ends a pending waiter as detected. It refuses any waiter whose `humanKind` is not `acknowledge`, and a unit test plus an architecture test pin that only `batch-human-tools.ts` calls it.

## Security summary

| Threat                                                                     | Today                                              | After                                                                              |
| -------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Page JS answers a prompt                                                   | blocked by the isolated world and binding scope    | same; the control adds no main-world path; untrusted events ignored                |
| Page tricks the person into clicking the control (clickjacking)            | n/a                                                | arming delay, occlusion-aware visibility check, hit test, top layer                |
| Agent clicks the control with its own tools                                | n/a                                                | `human-prompt-pending` hold on the session's input and navigation tools            |
| Page keylogs a typed answer                                                | n/a (DevTools)                                     | secret input never shown in-page; plain input carries a notice                     |
| Detection answers a decision                                               | n/a                                                | `until` refused on non-acknowledge kinds; bridge method refuses them; tests pin it |
| Extension with `debugger`, or a same-user CDP client on an attached Chrome | can answer (documented as self-approval)           | unchanged, same residual                                                           |
| Secrets in logs                                                            | prompt text on stderr                              | unchanged; detection logs rule names and redacted URLs only                        |
| Capability gates                                                           | `human` on, `operator-channel` and `live-view` off | unchanged; no new capability, no flag                                              |

The threat model's section 7 gains rows for the control, the hold, and detection, and keeps the extension residual.

## Slices

Each slice is one pull request with its docs (tool reference, threat model, CHANGELOG, agent guidance where touched).

**S1. Cancel, interrupt and result fields.** Map `abort` to the pending wait; pass the MCP cancel signal through the wire callback to `await_human`; withdraw the operator request on cancel; add `completedBy` and `via`. Files: `src/tools/host-build.ts`, `src/tools/batch-human-tools.ts`, `src/helper/bridge.ts`, `src/helper/browx-page.ts`, `docs/tool-reference.md`, `docs/threat-model.md`, `CHANGELOG.md`. Tests: unit for the abort mapping and cancel; keystone in `human-channel.keystone.test.ts` (DevTools abort ends the wait; a cancelled call leaves no waiter); keystone in `operator-channel.keystone.test.ts` (cancel sends `resolved` `aborted`). No Mac.

**S2. The pending-prompt hold.** `src/tools/human-hold.ts` beside `byob-hold.ts`, wired in `host-build.ts`; the session entry records the pending prompt. Tests: unit; architecture test pinning the held set; keystone that `click`, `press`, `navigate` and `eval_js` refuse while a wait is pending and `snapshot` runs. No Mac. Ships before S4.

**S3. Structured `until` and the settle window.** `src/tools/await-human-until.ts` (conditions, settle, navigation and request tracking), schema in `batch-human-tools.ts`, the bridge's detected-completion method, `resolved` outcome `detected` in `src/helper/operator-channel-remember.ts`. Tests: unit for the settle logic with fake timers; keystone on local fixture pages: `urlMatches` after a two-hop redirect chain completes once; `until` with `confirm` is refused; a page navigating itself ends an acknowledge as detected and nothing else; operator keystone sees `resolved` `detected`. No Mac.

**S4. `"auto"` sign-in detection.** `src/page/auth-surface.ts` (page-side probe) and the arming and completion rules. Tests: keystones on fixture pages for a same-site login, a two-step login, a TOTP step, a cross-site OAuth with a consent page on the provider, an SPA login that swaps the form in place, a popup SSO, and a Cloudflare-style challenge fixture; a wait that starts on a page with no sign-in surface is never ended by detection. No Mac.

**S5. The in-page control.** `src/helper/human-control-page.ts` (isolated-world script), show and hide per world context in `bridge.ts`, the subtree filter in the snapshot, find, text search, export and inspect paths, the screenshot hide, the recorder skip, strings in `src/i18n` for every locale, the countdown and Not yet. Tests: keystones in real Chromium for each kind rendering and answering through a Playwright mouse click driven by the test (not a tool); forgery attempts from page JS (`host.click()`, synthetic events, removing the host, opacity 0, a covering popover, a `window` capture listener stopping propagation) answer nothing; a click inside the arming delay is ignored; survives a full navigation and a `pushState` route change; renders on a strict-CSP page and a Trusted Types page; absent from `snapshot` and `find`; secret input shows no field; headless renders (asserted by DOM from the test, not by a tool). Mac: a manual headed check by the owner on the real desktop, added to `docs/ai-context/testing/macos-manual-checks.md` (look, focus, contrast, both locales). Agents do not run it.

**S6. App: the `detected` cause.** `macos/launcher/status-operator-server-model.swift` (`.detected` cause), the status line string in both `.lproj` catalogs, the Swift self-check. Needs a Mac with a signed build to verify end to end.

## What needs a real browser or hardware

- Real Chromium keystones: every keystone in S1 to S5. The control and the probe are page-side code, so mocked `evaluate` tests do not count (the dom_export lesson in `AGENTS.md`).
- Real Chromium for the two browser facts this design leans on and that only a browser can confirm: that `IntersectionObserver` v2 reports a host made transparent, covered or transformed as not visible, and that constructed stylesheets in a closed shadow root made from an isolated world render under `style-src 'none'` and under Trusted Types.
- Attached Chrome: one keystone that the control appears in the leased tab only, and not in a neighbour's tab.
- Mac: S5's manual headed check and S6. Nothing else needs a Mac.

## Owner decisions

1. **The control on the operator-channel path.** Today the app is the only answer path when the channel is on, and its alert steals focus while the person signs in. Showing the in-page control there as a second answer path changes the operator-channel contract ("only the daemon's answer counts"). Decision: keep the contract. With the channel on, the control is not drawn and the app card is the only answer path; the hold and detection still apply there.
2. **MCP elicitation as a surface.** It would give headless standalone runs a Done button in the client. The answer comes from the agent's harness, so a person answering depends on the client. That is a new answer path with a different trust root and needs a posture decision. Decision: no MCP elicitation.
3. **Plain `input` typed in the page.** The page can read those keystrokes. Decision: allowed, with a visible notice in the control that the page can see what is typed. A secret `input` never shows a field in the page.

## Deviations from this draft

- **Countdown copy and headless.** The countdown reads "Sign-in detected, continuing in 3 s" (Spanish too). The control is drawn in headless sessions as well, as this draft says, so a headless run with the control up also waits out the 3 s countdown before a detected end. With no control drawn (the page made it give up, the operator channel is on, or nothing could be drawn) the wait ends at once.
- **Not yet only from the control.** The bridge takes Not yet only from a control click: the control sends a random token minted for its prompt, and page script cannot send it. A person at DevTools can read the token and veto, which is still a person. Not yet is held to every rule a control click has.
- **A countdown re-checks.** A document drawn mid-countdown shows the rest of it. When it runs out the wait ends only if the detection still holds (no navigation, document request or failing probe since it fired); otherwise it lapses, the wait stays open, and detection fires again after a fresh settle window. Detection starts only after the prompt began.
- **Text the page cannot search.** Chromium's `window.find()` matches text inside a closed shadow root, so the control draws its text through CSS generated content, and the prompt and choices go through the session's secret masker first.
- **`via: "control"`.** Step 4 of "How a click becomes an answer" said the server need not tell a control click from a DevTools call. The result does tell them apart, through the same token: an answer that carries the prompt's token is `via: "control"`, any other answer from the isolated world is `via: "devtools"`. The page cannot read the token, and `via` decides nothing.
- **Aborted results.** An aborted or cancelled result carries `aborted: true` beside its `error`, so a caller that checks only `timedOut` cannot read it as a completed acknowledge.
- **The hold.** It also covers `native-device`, and `native-desktop` input tools refuse while a prompt is pending on any session of the server. `await_human` waits up to 2 seconds for held calls already running on its session and refuses with `session-busy` when they are still running, so a call that passed the hold before the prompt cannot press the page during it.
- **Detection limits.** `until.cookie` sees only cookies a request to the current page would carry, refuses a `domain` outside the asking page's site, and is refused on attached sessions. `urlMatches` runs without backtracking and never matches an origin plus path over 8 KB. The reported URL replaces token-shaped path segments with `:id`. Payment card fields do not arm `"auto"`. A page too large to walk, or whose probes keep failing, never completes a wait.
- **Control hardening.** A pointer click also needs the pointer to have rested on the button for 600 ms, a key needs focus to have rested 600 ms, and window focus, visibility, resize and move changes re-arm the control. It shows a per-session check phrase that stderr also prints. A page that fights it (20 changes in 10 s) makes it come down for the rest of that prompt, refusing clicks, and stderr says to answer from DevTools.
- **Manual checks.** The headed checks live in `docs/ai-context/testing/await-human-control-manual-checks.md`.

## Non-goals

- Confirm hooks and `ask-human` policies keep their current paths. A later RFC can put them on the control once S5 has run in the field.
- No human channel on engines without CDP.
- No input path through live view.
- No OS-level dialog backends (option E) in this RFC.
