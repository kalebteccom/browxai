---
title: Troubleshooting
description: The error strings browxai prints, what each one means, and the fix.
---

Start with `browxai doctor`. It checks Node, the browser, the workspace and your
configuration, and prints the next step under anything that fails.
`browxai doctor --verbose` prints every row.

## A session will not open

The error mentions a browser. Run `browxai doctor`. It says whether Google
Chrome is installed, what a session with no channel launches, and whether the
bundled Chromium is present. Install Chrome, or fetch Chromium and set
`BROWX_CHANNEL=chromium` (see [`chrome-not-installed`](#chrome-not-installed)):

```bash
npx playwright-core@1.65.1 install chromium
```

On a machine with no display, such as a server or a container, the first
headed session fails. Set `BROWX_HEADLESS=1` in the server's environment.

## A "Google Chrome for Testing" window opens

browxai launches the installed Google Chrome by default since 0.13.0. A window
titled "Google Chrome for Testing" is Playwright's bundled build, which browxai
launches only when the session or the server sets `channel: "chromium"` (or
`BROWX_CHANNEL=chromium`). If neither does, the MCP client is probably starting
an older browxai, which launched it by default or when Chrome was missing. Point the client entry at a
current version and restart the client:

```json
{ "command": "npx", "args": ["-y", "browxai@latest"] }
```

## A tool is disabled

```text
tool "eval_js" is disabled: its capability "eval" is not enabled on this server
```

The capability is off. Add it to `BROWX_CAPABILITIES`, keep the four defaults in
the list, and restart the server:

```bash
BROWX_CAPABILITIES=read,navigation,action,human,eval
```

The server reads capabilities once, at start. `set_config` cannot turn one on.
More in [Configuring](/security/threat-model/#configuring).

The refusal's `whyOff` field says why the capability is off:

- `not-requested`: `BROWX_CAPABILITIES` does not list it, or the variable is
  unset and the capability is off by default. Add it as above.
- `saved-config`: `BROWX_CAPABILITIES` lists it, but a saved `capabilities`
  list in the workspace's `config.json` leaves it out. A saved list can only
  narrow the start-time one, so it stays off after a restart. `detail` names
  the file (`~/.browxai/config.json` for the default workspace) and the key,
  such as `user.capabilities`. Add the capability to that list or delete the
  key, or run `reset_config` for that scope, which clears the whole layer.
  Then restart. `browxai doctor` shows the same thing as a `capabilities-saved`
  warning.
- `ceiling`: the saved list names it and `BROWX_CAPABILITIES` does not. The
  environment is the limit. Add it to `BROWX_CAPABILITIES` and restart.

If the tool is missing from the tool list altogether, that is the default:
`tools/list` shows only the tools the server can run, so a tool whose capability
is off is not listed. The same fix applies, and calling the tool by name still
returns the refusal above. To list every tool, set `toolList` to `all` (or
`BROWX_TOOL_LIST=all`) and restart.

## `capability-required`

```text
capability-required: session "default": mode "attached" on engine "chromium" ...
```

Attaching to your own Chrome needs `byob-attach`. The `android-app` and
`ios-app` engines need `native-device`. Both are off by default. Add the
capability as above and restart. What each one grants is in
[The capability set](/security/threat-model/#the-capability-set).

## `profile-in-use`

```text
profile-in-use: session "b" cannot launch on the workspace default profile ...
```

One browser can hold a profile at a time. Another session, or a Chrome started
with `browxai chrome start` or `browxai chrome login`, has it open. Do one of
these:

- Quit that Chrome, or `close_session` the other session.
- Pass `profile: "name"` to `open_session`.
- Use `mode: "incognito"`.

## `chrome-not-installed`

```text
chrome-not-installed: no installed Google Chrome was found, and a chromium session with no channel launches only that ...
```

A session with no `channel` launches the installed Google Chrome, and this
machine has none. browxai does not switch to its bundled Chromium on its own. Do
one of these:

- Install Google Chrome.
- Opt in to the bundled Chromium: set `BROWX_CHANNEL=chromium` in the server's
  environment, or the `channel` config key, or pass `channel: "chromium"` to
  `open_session`. Fetch it first with
  `npx playwright-core@1.65.1 install chromium`.

Containers and CI jobs without Chrome need the opt-in. The reference image sets
it. See [Run browxai in a container and in CI](/guides/containers-and-ci/).

## `extensions-need-chromium`

```text
extensions-need-chromium: loading extensions needs Playwright's bundled Chromium ...
```

Google Chrome ignores `--load-extension`, so extensions load only in the bundled
Chromium. Close the session, open it again with `channel: "chromium"` (or set
`BROWX_CHANNEL=chromium`), then call `extensions_install`. The refused session
keeps running as it was.

## `invalid-name`

```text
invalid-name: profile "../x" is not a plain name ...
```

Session ids and profile names are plain names: letters, digits, `.`, `_` and
`-`, starting with a letter or digit, at most 128 characters. No slashes and no
`..`.

## `origin-blocked`

```text
origin-blocked: service worker sw-1 (https://example.com/sw.js) is on an origin ...
```

The origin policy does not allow that origin, so browxai did not message the
worker. Add the origin to `BROWX_ALLOWED_ORIGINS`, or remove it from
`BROWX_BLOCKED_ORIGINS`, and restart. Each entry needs a scheme:
`https://app.example.com`, not `app.example.com`. A bare host stops the server at
start. Matching rules are in [Origin allow/blocklist](/security/threat-model/#origin-allowblocklist).

## `electron-launch-not-supported`

browxai attaches to a desktop app. It does not launch one. Start the app with a
loopback debugging port, then point browxai at it:

```bash
/Applications/Slack.app/Contents/MacOS/Slack --remote-debugging-port=9333
BROWX_ATTACH_CDP=http://127.0.0.1:9333
```

You also need `byob-attach` in `BROWX_CAPABILITIES`. That port has no
authentication while the app runs, and the app holds a logged-in session.

## `confirm-denied`

A person denied a confirmation hook, or did not answer before its timeout. Do
not retry the same call in a loop: ask the person before proceeding, or inspect
`BROWX_CONFIRM_REQUIRED` if the hook should not fire in this environment.

## `navigation-scheme`

`navigate` refused a URL scheme. By default it opens `http:`, `https:`,
`about:blank` and `data:`. A `file:` URL needs `file-io` and a workspace path,
`javascript:` needs `eval`, and extension pages (`chrome-extension:`,
`moz-extension:`) need `extensions` (adding `file`, `javascript`,
`chrome-extension`, or `moz-extension` to `BROWX_NAVIGATE_EXTRA_SCHEMES` stops
the server at start). Any other scheme needs to be listed in
`BROWX_NAVIGATE_EXTRA_SCHEMES` before the server starts.

## `egress`

```text
egress-guard: refused http://169.254.169.254/...
```

The egress guard blocked the requested URL, a redirect hop, or a page request.
Cloud-metadata and link-local addresses are always refused. When
`BROWX_DENY_PRIVATE_NETWORK=1`, loopback, RFC 1918, CGNAT and unique-local
addresses (and unresolvable names) are refused too. Allow a specific host with
`BROWX_EGRESS_ALLOW_HOSTS`, or unset `BROWX_DENY_PRIVATE_NETWORK` on a local
development machine where the agent tests `localhost`.

## `human-prompt-pending`

An `await_human` prompt is still open on this session, so input, navigation and
script tools are paused while read tools keep working. Wait for the person to
answer or cancel from DevTools, the in-page panel, or the operator app.

## `session-dead`

```text
session-dead: session "default" is no longer alive ...
```

The browser disconnected, the context closed unexpectedly, or an extension
relaunch failed. Call `close_session` then `open_session`, or call
`open_session` directly to replace the dead session.

## `windows-app-helper-missing`

`windows-app` sessions refuse until a signed Windows desktop helper ships and is
reachable on the named pipe. Browser sessions on Windows still work. See
[Windows](/guides/windows/).

## `desktop-app-prompt-busy` and `desktop-app-prompt-cooldown`

- `desktop-app-prompt-busy`: another desktop approval prompt is already pending
  in this daemon. Wait for that prompt to finish before opening another app.
- `desktop-app-prompt-cooldown`: the same app was denied three times within 10
  minutes, so prompts for it are blocked for 10 minutes. Wait out the cooldown,
  or add the app to **Apps that open without asking** (or `BROWX_DESKTOP_APPS`)
  if it should open without prompting.

## A site shows a challenge page

browxai does not defeat or spoof bot detection, so it cannot clear the
challenge. `browxai chrome login` opens the same Chrome profile with nothing
attached, so you can clear it by hand. See
[Sites behind bot protection](/guides/sites-behind-bot-protection/).
