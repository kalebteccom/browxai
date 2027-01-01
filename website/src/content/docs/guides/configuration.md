---
title: Configuration
description: How browxai resolves config across layers, the keys you can set, and the legacy BROWX_ environment variables kept for compatibility.
---

browxai is configured through an MCP-managed config store, so no hand-edited
files are required. You read and write config with tools, and it takes effect for
sessions opened after the change.

Enabling a capability is the exception. It needs `BROWX_CAPABILITIES` in the
server's environment, because a saved list can only narrow it.

## Precedence

Config resolves across layers, lowest to highest:

```
built-in defaults  <  env (legacy BROWX_*)  <  user  <  project  <  session (open_session)
```

- `get_config({ scope? })` returns the resolved merged view by default. Pass a
  `scope` of `defaults`, `env`, `user`, `project`, `session`, or `resolved` to
  read one raw layer.
- `set_config({ scope: "user" | "project", patch })` is the only supported way
  to persist config. It writes `config.json` under the workspace, which is
  machine-managed (do not hand-edit it). Arrays replace; the `unstable.*`
  namespace shallow-merges. Changes apply to sessions opened after the call.
- `reset_config({ scope: "user" | "project" })` clears that persistent layer.
- The policy keys (`capabilities`, `confirmRequired`, `allowedOrigins`,
  `blockedOrigins`, `disableWebSecurity`, `plugins`, `chromiumSandbox`) can only be tightened
  through config. The server's environment is the ceiling; a loosening patch is
  refused and a loosening saved value is ignored at start with a warning.
- With `BROWX_CONFIG_READONLY=1` in the server's environment, `set_config`,
  `reset_config` and `approve_actions` are not registered at all, and the store
  refuses writes.

A `session` scope is set per call through `open_session`, and wins over the
persisted layers for that session only.

## Config keys

| Key                                 | What it does                                                                                                                                                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `testAttributes`                    | HTML attributes treated as tier-1 selector anchors. Order-sensitive: the first match on a node wins.                                                                                                                                        |
| `capabilities`                      | Narrows the enabled capability set. `BROWX_CAPABILITIES` is the ceiling; a saved list can drop capabilities, never add.                                                                                                                     |
| `confirmRequired`                   | Which policy hooks route through human confirmation before dispatch.                                                                                                                                                                        |
| `allowedOrigins` / `blockedOrigins` | Origin allow and block lists for `navigate`. Wildcards allowed; block overrides allow. An off-list navigation waits for a person to confirm.                                                                                                |
| `headless`                          | Launch managed Chrome headless.                                                                                                                                                                                                             |
| `channel`                           | Playwright browser channel for chromium sessions (`chrome`, `msedge`, `chromium`, …). Unset launches the installed Chrome and refuses without it; `chromium` opts in to the bundled build.                                                  |
| `defaultDevice` / `defaultViewport` | Applied when `open_session` does not specify a device or viewport.                                                                                                                                                                          |
| `actionTimeoutMs`                   | The anti-wedge hard deadline on every action and read path. Default 5000.                                                                                                                                                                   |
| `disableWebSecurity`                | Turn off the same-origin policy and CORS for managed and incognito sessions. Dangerous; off by default.                                                                                                                                     |
| `hideOverlaySelectors`              | CSS selectors for chrome or overlay elements to neutralize non-destructively on every navigation.                                                                                                                                           |
| `plugins`                           | Plugin names to load. A saved list is a subset of `BROWX_PLUGINS`, and a change applies on the next server start.                                                                                                                           |
| `toolList`                          | Which tools `tools/list` reports: `enabled` (default), only the tools the server can run, or `all`, every tool. Read once at server start.                                                                                                  |
| `toolProfile`                       | How many tools `tools/list` reports: `full` (default), `core` (24 tools plus plugin tools plus `tool_catalog`), or `agy-compact` (same narrow set as `core`, with compacted descriptions and JSON Schema prose). Read once at server start. |
| `chromiumSandbox`                   | Chromium's OS sandbox for browsers browxai launches: `auto` (default) turns it on when the host supports it, `on` requires it, `off` launches without it. Applies to the next session.                                                      |
| `unstable`                          | A free-form namespace for experimental knobs. Not stable across versions.                                                                                                                                                                   |

### A few keys worth understanding

Each key opens to the details that the table leaves out.

<details>
<summary><code>actionTimeoutMs</code></summary>

**`actionTimeoutMs`** applies to every action body, `eval_js`, and the read CDP paths. The default of 5000 ms is deliberate: an action that needs longer is almost always a no-op or a wedged page op. Every action and read tool also takes a per-call `timeoutMs` override; raise that for one known-slow call. The value is clamped to a one-hour ceiling.

</details>

<details>
<summary><code>allowedOrigins</code> and <code>blockedOrigins</code></summary>

**`allowedOrigins`** and **`blockedOrigins`** do not refuse a navigation by themselves. A `navigate` to an origin off the allow list, or on the block list, hits the `navigate_off_allowlist` confirmation hook, which is on by default. A person then has five minutes to answer `__browx.confirm(true)` in the DevTools `browxai` console context, and the call fails if nobody does. A headless server has nobody to answer. Leaving `navigate_off_allowlist` out of `BROWX_CONFIRM_REQUIRED` lets those navigations through with a logged warning, which turns the lists into a warning in the log.

</details>

<details>
<summary><code>disableWebSecurity</code></summary>

**`disableWebSecurity`** is turned on only by the operator, with `BROWX_DISABLE_WEB_SECURITY=1` in the server's environment. `set_config` can turn it off and never on, because the agent can call `set_config`. It applies to managed and incognito sessions; an attached Chrome keeps whatever flags it was launched with.

</details>

<details>
<summary><code>channel</code></summary>

**`channel`** picks which browser binary a chromium session launches. Unset, you get the installed Google Chrome. With no Chrome installed the session is refused with `chrome-not-installed`. Set it to `chromium` to opt in to the bundled build (containers, CI, and sessions that load extensions), or to `msedge` or `chrome-beta` for that installed browser, which then must exist: browxai does not download it. The browser version follows the install and may differ from the version browxai pins. Chrome runs without Playwright's `--enable-automation` switch; `BROWX_AUTOMATION_SWITCH=1` restores it. Firefox has its own `BROWX_FIREFOX_CHANNEL`; WebKit, Safari and Android ignore the key. Override per session with `open_session({ channel })`.

</details>

<details>
<summary><code>toolList</code></summary>

**`toolList`** is `enabled` by default: `tools/list` shows only the tools this server can run, so a tool whose capability is off is not listed. That makes the listing smaller for the model: with the default capabilities it is 163 tools instead of 209. Set it to `all` to list everything, including the tools whose capability is off. A tool that is left out still returns the same refusal and hint when called by name, which says how to enable it. Before 0.18.0 the default was `all`. Plugin tools follow the capability their plugin declared. Capabilities are read once at server start, so the listing does not change while the server runs, and `toolList` is read once at start too: a saved change applies after a restart, and `get_config` shows the pending difference. The environment form is `BROWX_TOOL_LIST`.

</details>

<details>
<summary><code>toolProfile</code></summary>

**`toolProfile`** is `full` by default, which adds no limit of its own: `toolList` decides which tools `tools/list` reports. Set it to `core` and the listing holds 24 tools for the observe, locate, act and verify loop (`navigate`, `go_back`, `snapshot`, `find`, `text_search`, `inspect`, `extract`, `screenshot`, `console_read`, `network_read`, `click`, `fill`, `fill_form`, `select`, `hover`, `press`, `scroll`, `wait_for`, `verify_text`, `verify_visible`, `verify_count`, `close_session`, `list_sessions` and `batch`), every plugin tool, and `tool_catalog`. That is a much smaller listing for the model to carry. `tool_catalog` returns the tools the listing leaves out, grouped by capability, with a one-line summary each. With no argument that reply is 35,285 characters (about 8,800 tokens, 185 tools, measured on 0.19.0), so pass `capability` with one group name (a capability name, `none` or `plugin`) to get only that group. An unknown name answers with an error that lists the valid groups and how many tools each holds. The core listing itself measured 46,473 characters (25 tools, about 11,600 tokens) against 204,946 for the default `enabled` listing. `open_session` is not in the core set, because any tool with a `session` argument creates that session on first use.

The profile changes what is listed and nothing else. A tool it leaves out still answers a call by name, through the same capability gate, with the same refusal and hint. It composes with `toolList`: the capability filter runs first and the profile narrows the result, so `core` with `toolList` set to `all` still lists a core tool whose capability is off. `agy-compact` lists the same narrow set as `core`, and compacts each tool's description and JSON Schema prose so every tool fits under 1,100 UTF-8 bytes without changing input validation semantics. `tool_catalog` with `load` and a list of tool names adds them to `tools/list` with no restart and sends a list-changed notice, for tools whose capability is on. A client that ignores that notice and only sends tool names it saw in `tools/list` needs `full`. Like `toolList`, `toolProfile` is read once at start: a saved change applies after a restart, and `get_config` shows the pending difference. The environment form is `BROWX_TOOL_PROFILE`, and an unknown value stops the server at start.

**Desk research, 2026-12-12: which clients re-list on the notice.** This table comes from each client's own docs and, where the docs are silent, its source repository. It was read on 2026-12-12. Nobody ran browxai against these clients, so it is a reading of documents and not a measurement, and a client version other than the one read may differ. A row says `unknown` when no source says either way.

| Client                     | Re-lists on `notifications/tools/list_changed` | What the source says                                                                                                                                                                                                                                                                                                               | Source                                                                                                                                                                                                                                                     |
| -------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                | yes                                            | Its MCP page, "Dynamic tool updates": in an interactive session it fetches the updated list from the server. With `-p` and in the Agent SDK it refreshes only the tool list.                                                                                                                                                       | [code.claude.com/docs/en/mcp](https://code.claude.com/docs/en/mcp)                                                                                                                                                                                         |
| Claude Desktop             | unknown                                        | No official page or changelog found that says.                                                                                                                                                                                                                                                                                     | none                                                                                                                                                                                                                                                       |
| Cursor                     | unknown                                        | The docs page could not be read (the URL redirected to another site). A reply from a Cursor representative on 2026-10-15 says Cursor should reload the list on the notice. A forum post from 2026-05-24 says Cursor CLI ignores it.                                                                                                | [forum.cursor.com, tool list caching](https://forum.cursor.com/t/mcp-tool-list-caching/174607), [forum.cursor.com, not acted on mid-session](https://forum.cursor.com/t/mcp-notifications-tools-list-changed-not-acted-on-mid-session/161459)              |
| VS Code Copilot agent mode | yes                                            | The MCP request handler turns the notice into a tool list change event, and the server code answers it with "Tool list changed, refreshing tools...". The MCP pages in the VS Code docs do not mention the notice.                                                                                                                 | [mcpServerRequestHandler.ts](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/mcp/common/mcpServerRequestHandler.ts), [mcpServer.ts](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/mcp/common/mcpServer.ts) |
| Windsurf                   | unknown                                        | Its MCP docs (now hosted as Devin docs) and changelog do not mention the notice. The changelog lists a manual MCP refresh button and a refresh of the one server whose config entry changed.                                                                                                                                       | [docs.devin.ai/desktop/cascade/mcp](https://docs.devin.ai/desktop/cascade/mcp)                                                                                                                                                                             |
| Cline                      | yes                                            | `McpHub` registers a handler for the tools notice that schedules a debounced refresh of that server's cached tool list. The Cline docs I read do not mention it.                                                                                                                                                                   | [McpHub.ts](https://github.com/cline/cline/blob/main/apps/vscode/src/services/mcp/McpHub.ts)                                                                                                                                                               |
| Zed                        | yes                                            | "Zed also handles the `notifications/tools/list_changed` notification from MCP servers", and reloads the tool list without a server restart.                                                                                                                                                                                       | [zed.dev/docs/ai/mcp](https://zed.dev/docs/ai/mcp)                                                                                                                                                                                                         |
| Gemini CLI                 | yes                                            | `McpClient` registers a handler for the tools notice that calls `tools/list` again and replaces that server's tools. Its docs page does not mention the notice.                                                                                                                                                                    | [mcp-client.ts](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/mcp-client.ts)                                                                                                                                               |
| Codex CLI                  | no, off by default                             | The feature `mcp_tool_list_changed` is marked under development with a default of off, and its comment says it refreshes server catalogs after the notice. The Codex MCP docs do not mention the notice.                                                                                                                           | [features/src/lib.rs](https://github.com/openai/codex/blob/main/codex-rs/features/src/lib.rs), [codex-mcp/src/mcp/mod.rs](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/mcp/mod.rs)                                                     |
| TypeScript SDK client      | yes, when configured                           | In 1.32.2 the `Client` option `listChanged.tools` registers a handler, and with `autoRefresh` (default true) it lists the tools again and passes them to `onChanged`. The handler is skipped when the server does not declare `tools.listChanged`, and a client built without the option does nothing. Only the 1.x line was read. | [src/client/index.ts at 1.32.2](https://github.com/modelcontextprotocol/typescript-sdk/blob/1.32.2/src/client/index.ts)                                                                                                                                    |

Where a row says yes from source code, a tool you load with `load` shows up on the next `tools/list` that client makes. The sources do not say whether the model sees it in the same turn. Use `full` for any client marked `unknown` or `no`.

</details>

<details>
<summary><code>chromiumSandbox</code></summary>

**`chromiumSandbox`** is `auto` by default. Playwright launches Chromium with `--no-sandbox` unless it is asked for the sandbox, and `auto` asks for it when the process is not root, is not in a container and the host supports it (macOS, Windows, and Linux; the bundled Chromium and the headless shell also need user namespaces with no AppArmor policy restricting them, while an installed Chrome is tried regardless). On any other host `auto` launches with `--no-sandbox` and logs one warning that says why. If a launch fails on the sandbox, browxai retries once without it, logs a warning, and skips the sandbox for later launches in that process. On Windows there is no launch-time failure signal for a restricted environment (a Server Core container, a service account), so if pages crash there set `off`. Windows is not verified. `on` requires the sandbox, so a launch that cannot start it fails with an error that says what to change: `BROWX_CHROMIUM_SANDBOX=off`, or removing `chromiumSandbox` from `config.json` when the `on` was saved there. `off` launches without it and logs no warning, which is the setting for a container you mean to run that way.

It is a policy key. `set_config` can raise it toward `on` and cannot lower it below what the server's environment sets, which is `auto` when `BROWX_CHROMIUM_SANDBOX` is unset. Turning the sandbox off is an environment edit. It applies to the next `open_session`, with no restart. It covers browsers browxai launches through Playwright and not `browxai chrome start`, an attached Chrome, Android, Safari, Electron, Firefox or WebKit. `browxai doctor` has a `chromium-sandbox` row that shows what a host got.

</details>

<details>
<summary><code>hideOverlaySelectors</code></summary>

**`hideOverlaySelectors`** injects a CSS-only init script that applies `pointer-events: none; display: none` to matches on every navigation. It is non-destructive (no node removal, so assertions still see the DOM) and uses no agent JavaScript. Prefer it over hand-rolled per-session removal.

</details>

## Legacy environment variables

The `BROWX_*` variables below still work as a compatibility layer, one notch
above built-in defaults and below the user and project layers. They are
documented but no longer the recommended path. `BROWX_WORKSPACE` is the
exception: it anchors where the config store itself lives, so it is a location,
not config.

- `BROWX_WORKSPACE`, default `~/.browxai/`. Workspace root. All transient state lives here. Never `cwd`.
- `BROWX_ATTACH_CDP`, unset. Attach to an externally launched Chrome over CDP (BYOB). Loopback hostnames only. Needs `byob-attach`.
- `BROWX_ATTACH_CLAIM_EXISTING`, unset. By default each attached session opens its own tab. `1` or `true` lets a session claim a tab that was already open in the attached Chrome. Use it only when one browxai server is attached to that Chrome. Environment only, so `set_config` cannot change it.
- `BROWX_HEADLESS`, default `0`. Managed mode only. `1` or `true` launches headless.
- `BROWX_TEST_ATTRIBUTES`, default `data-testid,data-test,data-cy,data-qa`. Selector-anchor attributes, order-sensitive.
- `BROWX_CAPABILITIES`, default `read,navigation,action,human`. The full capability set at server start. It replaces the default set, so list the defaults too.
- `BROWX_CONFIRM_REQUIRED`, default `navigate_off_allowlist,byob_action,native_device_app,native_desktop_app`. Policy hooks that route through human confirmation. Four hooks fire: `navigate_off_allowlist`, `byob_action`, `native_device_app` (a real iPhone or physical Android phone), and `native_desktop_app` (desktop-app sessions for apps not on **Apps that open without asking**, or high-reach apps listed only in `BROWX_DESKTOP_APPS`). The names `file_download` and `file_upload` are accepted but reserved: no tool consults them yet.
- `BROWX_DESKTOP_APPS`, unset. Comma-separated exact identities of desktop apps that open without prompting (bundle id on macOS, `aumid:` or `path:` on Windows, `exe:` or `desktop:` on Linux). On macOS with `Browxai.app`, environment entries merge read-only with **Apps that open without asking**, and high-reach entries listed only here still prompt every time. Environment only.
- `BROWX_DESKTOP_PERMABAN`, unset. Comma-separated exact identities of blocked desktop apps, additive over the built-in block list. Overrides every allow (from the settings file or `BROWX_DESKTOP_APPS`) with `desktop-app-permabanned` and no prompt. Environment only.
- `BROWX_ALLOWED_ORIGINS`, unset. Allow list for `navigate`, as full origins: `https://app.example.com`, `https://*.example.com` (subdomains, not the bare domain). No port means the scheme default only; a port matches that port. `navigate` checks the landed URL too.
- `BROWX_BLOCKED_ORIGINS`, unset. Block list; overrides the allow list. Ports match as for the allow list.
- `BROWX_NAVIGATE_EXTRA_SCHEMES`, unset. Extra URL schemes `navigate` opens, such as `chrome,view-source`. By default it opens `http:`, `https:`, `about:blank` and `data:`; `file:` needs `file-io` and a workspace path. Environment only, so `set_config` cannot change it.
- `BROWX_DENY_PRIVATE_NETWORK`, default `0`. The egress guard always refuses cloud-metadata and link-local addresses (`169.254.169.254` and the like). `1` also refuses loopback, RFC 1918, CGNAT and unique-local addresses, for a container, CI runner or cloud VM. Under `1` a name the guard cannot resolve is refused and pages cannot register a service worker. Leave it at `0` on a machine where the agent tests `localhost`. Environment only.
- `BROWX_EGRESS_ALLOW_HOSTS`, unset. Hosts the egress guard lets through, comma separated: `metadata.internal,10.0.0.5,*.svc.cluster.local`. An address entry also covers a name that resolves to it. Environment only, for every session.
- `BROWX_CHANNEL`, unset. Playwright browser channel for chromium sessions. Unset uses the installed Chrome and refuses with `chrome-not-installed` without it. `chromium` opts in to the bundled build.
- `BROWX_FIREFOX_CHANNEL`, unset. The same knob for Firefox sessions.
- `BROWX_AUTOMATION_SWITCH`, unset. `1` or `true` restores Playwright's `--enable-automation` switch on chromium launches.
- `BROWX_DEFAULT_PROFILE`, unset. Absolute path of the workspace default profile directory, in place of `<workspace>/profile`. Persistent sessions with no `profile`, `browxai chrome start` and `chrome login` all use it.
- `BROWX_AT_REST_KEY_FILE`, unset. Absolute path of an owner-only file holding a base64 32-byte key. When set, saved logins and profile snapshots are encrypted at rest. See [Encrypting saved logins at rest](#encrypting-saved-logins-at-rest). Environment only.
- `BROWX_AT_REST_OLD_KEY_FILES`, unset. Earlier key files, separated by `:` (`;` on Windows), kept to read files written before a key rotation. Environment only.
- `BROWX_HEAP_SNAPSHOT_MAX_MB` (default `480`, at most `480`), `BROWX_PERF_TRACE_MAX_MB` (default `256`, at most `384`), `BROWX_DOWNLOAD_MAX_MB` (default `1024`, at most `65536`) and `BROWX_HAR_RECORD_MAX_MB` (default `256`, at most `384`). Size limits in whole MiB on heap snapshots, performance traces, captured downloads and HAR recordings. Environment only, so `set_config` cannot change them.
- `BROWX_HIDE_OVERLAY_SELECTORS`, unset. Comma-separated CSS selectors for the `hideOverlaySelectors` key.
- `BROWX_DISABLE_WEB_SECURITY`, unset. `1` or `true` launches managed and incognito sessions with the same-origin policy and CORS off. The only way to turn it on.
- `BROWX_PLUGINS`, unset. Plugin names a saved `plugins` config list may name. `plugins.json`, written by `browxai plugin install`, is unaffected.
- `BROWX_TOOL_LIST`, default `enabled`, which makes `tools/list` report only the tools whose capability is on. `all` lists every tool. A call by name to an unlisted tool still returns the capability refusal and hint.
- `BROWX_CHROMIUM_SANDBOX`, default `auto`. `auto`, `on` or `off`: whether Chromium's OS sandbox is on for browsers browxai launches. `auto` turns it on when the process is not root, not in a container and the host supports it, and otherwise launches with `--no-sandbox` and one warning. An unknown value stops the server at start.
- `BROWX_TOOL_PROFILE`, default `full`. `core` makes `tools/list` report 24 core tools, plugin tools and `tool_catalog`. `agy-compact` lists the same narrow set with compacted descriptions and JSON Schema prose under 1,100 UTF-8 bytes per tool. Every other tool stays callable by name through the same capability gate.
- `BROWX_SESSION_IDLE_REAP_MS`, default `0` (off). Idle session reap threshold in milliseconds for `browxai serve --socket`. A positive integer closes sessions idle that long (skipping sessions with in-flight tool calls), so browsers from departed clients do not accumulate or block version drains. Environment only.
- `BROWX_DESKTOP_QUIT_ON_CLOSE`, default `0` (off). `1` asks each desktop app a session's `desktop_app_launch` calls started to quit politely when the session closes. Already-running or attached apps keep running, and closing never prompts. Environment only.
- `BROWX_CONFIG_READONLY`, unset. `1` or `true` leaves out the write tools and refuses config writes.
- `BROWX_CREDENTIAL_ORIGINS`, unset. Origins each `get_credential` account may be typed into, as `acct=https://app.example.com|https://sso.example.com,other=host`. `get_credential` refuses an account that is not listed, before the vault is asked. An entry that does not parse is ignored with a startup warning. Read at start.

## Encrypting saved logins at rest

`auth_save` slots, `dump_storage_state({ path })` files and `profile_snapshot`
copies hold cookies and tokens. They're owner-only on POSIX, which keeps other
local users out but not a backup, a synced folder or a copied workspace. Name a
key file and browxai encrypts them with AES-256-GCM. There's no switch beyond the
key: with no key file set, files are written exactly as before.

Make a key outside the workspace and point the server at it:

```sh
openssl rand -base64 32 > ~/.config/browxai/at-rest.key && chmod 600 ~/.config/browxai/at-rest.key
export BROWX_AT_REST_KEY_FILE=~/.config/browxai/at-rest.key
```

Create the directory first if it doesn't exist. The file must be a regular file
you own with mode `0600` or tighter, in a directory other users can't write.
browxai refuses any other key file and stops reading and writing these files
until it's fixed. It never falls back to plaintext. There's no variable for a raw
key, because browsers and helpers browxai starts inherit its environment.

On Windows browxai checks the file's ACL. It refuses a key file that grants any
access to an account other than yours, Administrators or SYSTEM, one in a
directory other accounts can write, and one whose ACL it can't read. **If you're
upgrading on Windows**, a key file that inherits wider access stops loading.
Restrict each current and old key file from a Command Prompt:

```bat
icacls "%USERPROFILE%\.config\browxai\at-rest.key" /inheritance:r /grant:r "%USERDOMAIN%\%USERNAME%:F"
```

Then encrypt the files you already have, once:

```sh
browxai at-rest seal
```

It encrypts every plaintext `auth_save` slot and profile snapshot in the
workspace with the current key, prints counts, and is safe to run again. It
trusts the plaintext slots it finds, so run it right after setting the key. A
plaintext snapshot whose signed manifest doesn't match its files is refused and
left alone. If a run is cut short, run it again: it removes the earlier copy the
first one left, or puts the snapshot back and seals it, and lists what it did.
`dump_storage_state` files at other paths aren't touched: dump them
again.

With a key set:

- `auth_save`, `dump_storage_state` and `profile_snapshot` write encrypted files and
  report `encrypted: true`. `auth_list` reports `encrypted` per slot.
- `auth_load`, `inject_storage_state`, `open_session` and `profile_restore` refuse
  plaintext files, with an error that says what to do: `browxai at-rest seal` for a
  slot or snapshot, a new dump or an inline blob for a state file. Anyone who can
  write the workspace could plant a plaintext slot, so with a key set only
  encrypted files are trusted.
- A slot is bound to its name: copying `alice.json` over `bob.json` fails.
- A wrong key, a changed or truncated file, or an unknown format version fails
  with an error naming the file and the key id. Key material and file contents
  never appear in errors or logs.
- A profile snapshot encrypts each file. Directory and file names stay readable.

To rotate, make a new key, point `BROWX_AT_REST_KEY_FILE` at it, and list the old
file in `BROWX_AT_REST_OLD_KEY_FILES`. New writes use the new key, and each file is
read with the key its header names. Save slots and take snapshots again to move
them to the new key (`browxai at-rest seal` counts files under an old key and
leaves them). Then remove the old file from `BROWX_AT_REST_OLD_KEY_FILES` before
you delete it: a listed key file that's missing refuses every read and write.
Setting only `BROWX_AT_REST_OLD_KEY_FILES` reads encrypted files and plaintext
ones and writes new ones in plaintext, which is how you turn encryption off.

Lose the key and the encrypted files are gone: back it up apart from the
workspace. Not covered: `dump_storage_state` returns the blob to the agent, and
MCP transcripts, HARs, traces, recordings and OS backups (APFS snapshots, Time
Machine) taken before a file was sealed sit outside at-rest encryption. Putting
back an older genuine encrypted file isn't detected. The macOS Keychain isn't
supported as a key source yet.

For every key and variable, see
[CLI and configuration](/reference/tool-reference/cli-and-configuration/) in the
tool reference. Session options are in its
[Sessions](/reference/tool-reference/sessions/) section.
