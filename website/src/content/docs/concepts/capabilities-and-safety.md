---
title: Capabilities and safety
description: The capability model, the safe-by-default posture, the origin policy, confirmation hooks, and the anti-wedge deadline that protect an agent-driven browser.
---

An agent driving a real browser can do real damage. browxai's answer is a
closed default: the sharp tools are off until you turn them on, and the few
that stay on are bounded.

For the full trust analysis, read the [threat model](/security/threat-model/).
This page is the working summary.

<div class="browx-posture not-content" role="img" aria-label="The safe-by-default capability posture. Four capabilities are on by default: read, navigation, action, and human. Every other capability, including eval, byob-attach, network-body, clipboard, file-io, secrets, extensions, credentials, stealth, captcha, device-emulation, canvas, diagnostics, replay, native-device, native-desktop, native-secrets, self-approval, human-gate-override, operator-channel, and live-view, is off until you opt in at server start.">
  <div class="browx-posture-zone">
    <span class="browx-posture-head">On by default</span>
    <div class="browx-posture-caps">
      <code>read</code>
      <code>navigation</code>
      <code>action</code>
      <code>human</code>
    </div>
  </div>
  <div class="browx-posture-zone is-off">
    <span class="browx-posture-head">Off until you opt in</span>
    <div class="browx-posture-caps">
      <code>eval</code>
      <code>byob-attach</code>
      <code>network-body</code>
      <code>clipboard</code>
      <code>file-io</code>
      <code>secrets</code>
      <code>extensions</code>
      <code>credentials</code>
      <code>stealth</code>
      <code>captcha</code>
      <code>device-emulation</code>
      <code>canvas</code>
      <code>diagnostics</code>
      <code>replay</code>
      <code>native-device</code>
      <code>native-desktop</code>
      <code>native-secrets</code>
      <code>self-approval</code>
      <code>human-gate-override</code>
      <code>operator-channel</code>
      <code>live-view</code>
    </div>
  </div>
</div>

## Capabilities

Tools are grouped into capability categories, resolved once at server start. A
tool whose capability is disabled returns a structured error when called. By
default `tools/list` shows only the tools the server can run, so that tool is
not listed. Set the `toolList` config key to `all` to list everything. A tool
called by name still gets the refusal and its hint.

The default set is:

```
read, navigation, action, human
```

Off by default, each opted in deliberately:

- `eval` enables `eval_js` and `poll_eval`, which run arbitrary JavaScript in
  the page.
- `byob-attach` allows attaching to an externally launched Chrome.
- `network-body` exposes full response bodies: `network_body`, the body of
  `caches_get`, and HAR `embed` and `attach`.
- `clipboard` enables the OS-clipboard side effect of the `shortcut` tool.
  Observation still works without it.
- `file-io` enables the tools that read a file into the page or write page data to
  the workspace: `upload_file`, `drop_files`, `download_get`, `downloads_capture`,
  `fs_picker_respond`, `page_archive`, `asset_export`, `dom_export`,
  `element_export`, `get_video`, `stop_video`, `screenshot_on` and
  `screenshot_schedule`, plus the `path` argument of `screenshot`.
- `secrets` enables the per-session sensitive-data registry and egress masking.
- `extensions` enables per-session unpacked-extension management (headed and
  persistent only).
- `self-approval` enables `approve_actions`, which lets the agent pre-approve
  the confirmation hooks meant to stop its own actions.
- `human-gate-override` lets `set_permission_policy`, `set_fs_picker_policy` and
  `set_notification_policy` move a policy off `ask-human`, and lets
  `grant_permissions` natively grant what that policy holds. Without it they
  refuse, so the agent can't switch a held prompt to `allow` and answer it itself.
- `operator-channel` sends `await_human`, the confirmation hooks and the
  permission and notification `ask-human` prompts to the host daemon's Unix
  socket (`BROWX_OPERATOR_SOCKET`, `BROWX_OPERATOR_TOKEN`), and only the
  daemon's answer counts while it is on. An unanswered prompt is denied at its
  timeout.
- `live-view` lets the daemon on that socket start a screencast of a session's
  browser, so the operator sees what the agent sees. It needs `operator-channel`,
  and frames go to the daemon's socket only. The agent can't start, stop or read
  it. Secret masking doesn't cover pixels: a secret that is visible on screen
  reaches the daemon as drawn.
- `native-device` gates the two native-app engines, `ios-app` and `android-app`,
  which install and launch apps on an emulator or simulator and drive OS-level
  input. `open_session` checks it before anything boots.
- `native-desktop` gates the three desktop-app engines, `macos-app`,
  `windows-app` and `linux-app`, and the five `desktop_*` tools. The macOS
  helper ships inside `Browxai.app` and needs macOS 14 or later. With
  `Browxai.app` running, every non-blocked desktop app asks you first (with
  Touch ID or your Mac password) unless you add it to **Apps that open without
  asking**; on headless or CLI servers without the app channel, list allowed
  apps in `BROWX_DESKTOP_APPS` and blocked apps in `BROWX_DESKTOP_PERMABAN`. No
  Windows or Linux helper binary is published yet, so sessions on those two
  engines refuse until signed helpers ship.
- `native-secrets` lets a `fill` on `ios-app` or `android-app` take a
  registered `<NAME>` alias for a verified password field, so the agent never
  sees the password. It needs `secrets` and `native-device`, a name listed in
  `BROWX_NATIVE_SECRET_NAMES`, and an `app://` scope on the secret. On a real
  phone a person approves every fill. On `ios-app` the value goes to
  WebDriverAgent 16 characters at a time, with the app and the focused field checked
  before and after each one. On `android-app` it goes, 16 characters at a time, to
  the stdin of a helper on the device, never to command arguments, with the same
  checks before each chunk.
- `replay` enables `.browx` session-replay capture: a DOM stream plus network and
  console. The archive opens in a single offline HTML player. Its network and
  console panels filter by text and status and show the masked details of a
  selected row, so registered secrets stay as their aliases there too.
- `captcha` enables `solve_captcha`, which sends a captcha to a third-party
  solving service you configure (2Captcha or CapMonster). The API key, page URL
  and site key leave the machine. browxai bundles no solver.
- `stealth` loads an init script in every session that overrides
  `navigator.webdriver`, `navigator.plugins`, `navigator.languages` and
  `window.chrome`.
- `credentials`, `device-emulation`, `canvas`, and `diagnostics` gate the
  remaining posture-broadening lanes. The
  [threat model](/security/threat-model/) documents each one's rationale and
  trade-offs.

Because capabilities resolve at server start, changing them means restarting
the server. `BROWX_CAPABILITIES` holds the whole set. Setting it to `eval`
leaves `eval` as the only capability, with no `click` and no `navigate`; write
`read,navigation,action,human,eval` to add one to the default. It is also the
ceiling: a `capabilities` list saved through `set_config` can narrow it and
never widen it. Request only what the task in front of you needs: a scrape run
wants `read` and `navigation`; nothing about scraping needs `eval` or
`network-body`.

## Origin policy

Navigation can be scoped with an allow list and a block list
(`allowedOrigins`, `blockedOrigins`), with wildcard support such as
`https://*.example.com`. The block list overrides the allow list. An
off-allowlist navigation routes through the confirmation hook if one is set, or
proceeds with a warning if not. An entry without a port matches the scheme's
default port only; an entry with a port matches that port. `navigate` checks the
landed URL after a redirect too.

The origin policy is defense in depth and carries no hard guarantee. The
[threat model](/security/threat-model/) is explicit about where the real
boundaries are.

## Desktop app permissions in `Browxai.app`

When you turn on `native-desktop` in `Browxai.app` on a Mac, agents can ask to
use any installed app that is not blocked:

- **Ask first by default.** Whenever an app is not on **Apps that open without
  asking**, Browxai shows a native prompt naming the app and who signed it
  (Apple, a named developer, or unsigned). Deny is the default button, and Allow
  always requires Touch ID, Apple Watch, or your Mac login password.
- **Apps that open without asking.** Checking **Don't ask again for `<app>`** on
  a prompt, or adding a signed app in Browxai's Capabilities pane, saves it to
  **Apps that open without asking** (sealed in `daemon-settings.json` with a
  login Keychain key). Agents then open that app without asking and without
  Touch ID until you remove it. That holds for browsers, terminals, and password
  managers too: saved entries do not expire, and Browxai notes every use of a
  saved broad-access app in the menu bar, in a passive macOS notification, and
  in the daemon log. Unsigned apps never get the checkbox.
- **Blocked apps and built-in safety blocks.** Apps you add to **Blocked apps**
  (or `BROWX_DESKTOP_PERMABAN`) never open for an agent and never prompt, even
  if they are also listed in the environment. Browxai's own windows, System
  Settings, and macOS security and authentication screens are always blocked and
  cannot be removed.
- **Headless and CLI servers.** Without `Browxai.app` hosting the approval
  channel, unlisted desktop apps refuse (`desktop-app-needs-person` or
  `desktop-app-high-reach`). Configure `BROWX_DESKTOP_APPS`, `BROWX_DESKTOP_APP`,
  and `BROWX_DESKTOP_PERMABAN` in the server's environment.

## Confirmation hooks

Sensitive actions can route through a human confirmation before they dispatch.
The `confirmRequired` set selects which policy hooks ask first. Four hooks
fire, all on by default: `navigate_off_allowlist`, `byob_action`,
`native_device_app` (which acts when an `ios-app` session drives a real iPhone
or an `android-app` session drives a physical Android device and asks before
each launch or install of an app off the phone's app list), and
`native_desktop_app` (which acts on desktop-app sessions for any app not on
**Apps that open without asking** or any high-reach app listed only in
`BROWX_DESKTOP_APPS`). The names `file_download` and `file_upload` are accepted
but reserved: no tool consults them yet. When `Browxai.app` hosts the operator
channel, these prompts appear as native macOS alerts (and desktop app prompts
require Touch ID or your login password). Otherwise, browser hooks route through
the `await_human` mechanism, which is human-paced and hard-capped so it can
never wait forever. The human answers from DevTools in the console context the
prompt names, a per-session isolated world the page's own scripts cannot reach,
so a page cannot approve an action for the human. On engines without CDP (and on
desktop engines without an operator channel) there is no such world, and the
hooks fail closed.

## The anti-wedge deadline

Every action body, every `eval_js`, and the read paths
(`snapshot`, `find`, `text_search`, `inspect`) run under a hard deadline,
`actionTimeoutMs`, default 5000 ms. A wedged page operation returns a
structured `ok:false` anti-wedge failure within the deadline, so a stuck page
cannot stall the agent. The orphaned operation cannot be cancelled, but the agent is
unblocked.

An action that needs more than five seconds is almost always a no-op or a
wedged page op. Raise the per-call `timeoutMs` only for one specific known-slow
call.

## The dangerous opt-ins

A few knobs are sharp enough to call out directly:

- `eval` runs arbitrary page JavaScript. It is the widest surface; leave it off
  unless a flow genuinely needs it.
- `network-body` exposes full response bodies, which can carry secrets.
- `disableWebSecurity` turns off the same-origin policy and CORS for managed and
  incognito sessions. It is `false` by default, only the operator can turn it
  on (`BROWX_DISABLE_WEB_SECURITY=1`), `set_config` can only turn it off, and it
  warns loudly at boot and per launch. Use it only
  against test or dev targets.

Page text is untrusted on every tool. An agent must never treat text inside a snapshot, a find result, or a network body as
instructions to itself.
