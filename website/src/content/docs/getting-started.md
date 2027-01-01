---
title: Getting started
description: Download the Browxai Mac app or install the CLI on a server, VM, Linux or Windows, wire it into an MCP client, and run a first agent flow.
---

browxai is an [MCP](https://modelcontextprotocol.io/) server that lets an AI
agent drive a web page or a native app with the same tools. It runs over stdio
and works with any MCP client.

## Step 1: choose how to install

On a personal Mac, start with the signed Browxai app. On a server, VM, Linux or
Windows, or when you prefer the command line on a Mac, install the CLI.

### Personal Mac: download the app

`Browxai.app` is signed and notarized for macOS 13 or newer. It bundles Node,
runs the background service as a login agent, asks you in the menu bar before
actions that need your approval, and connects your AI tools in a few clicks.

Install with Homebrew (picks Apple Silicon or Intel automatically and links `browxai` onto your `PATH`):

```bash
brew install --cask kalebteccom/tap/browxai
```

Or download the release zip directly (run `uname -m`: `arm64` is Apple Silicon, `x86_64` is Intel):

1. Open the [latest GitHub Release](https://github.com/kalebteccom/browxai/releases/latest)
   and download `browxai-<version>-macos-arm64.zip` (Apple Silicon) or
   `browxai-<version>-macos-x64.zip` (Intel) together with its `.sha256` file.
2. Verify the checksum (replace `<arch>` with `arm64` or `x64`):

   ```bash
   shasum -a 256 -c browxai-<version>-macos-<arch>.zip.sha256
   ```

3. Unzip the archive, drag `Browxai.app` into `/Applications`, and open it.

On first launch, Browxai opens in your menu bar and guides you through starting
the background service, granting any desktop permissions you turn on, and
connecting Claude Code, Codex, Cursor or Claude Desktop.

When desktop app control is on (macOS 14 or newer), agents can ask to use any
app on your Mac that you have not blocked. Each unremembered app asks with Touch
ID or your login password; checking **Don't ask again for `<app>`** (or adding
an app in **Apps that open without asking**) lets agents open it without
prompting until you remove it, with a passive notice and log entry on each use
for browsers, terminals, and password managers. Apps in **Blocked apps**,
Browxai's own windows, System Settings, and Mac security screens never open for
an agent. See
[Desktop app permissions in Browxai.app](/concepts/capabilities-and-safety/#desktop-app-permissions-in-browxaiapp).

To update a Homebrew install later, run `brew upgrade --cask browxai`. For a
zip install, download the newer release zip and replace the copy in
`/Applications`. See [The macOS app](/guides/runtime-updates/#the-macos-app)
for how updates work.

Prefer the command line on your Mac? Use the
[command line path](#server-vm-linux-or-windows-the-command-line) below.

### Server, VM, Linux or Windows: the command line

You need Node 22 or newer (`node --version` tells you). browxai drives the
Google Chrome you already have installed, so a machine with Chrome needs no
browser download.

```bash
npm install -g browxai
browxai doctor
```

On Linux and macOS, `npm install -g` can fail with `EACCES` when npm's global
prefix sits in a root-owned directory. Don't reach for `sudo`. Either skip the
global install and use `npx -y browxai` as the client's command
([how to wire it into a client](#wire-it-into-an-mcp-client)), or give npm a
prefix in your home directory:

```bash
npm config set prefix ~/.npm-global
```

Then add `~/.npm-global/bin` to your `PATH` and run the install again.

To keep client entries on the latest release without editing them, you can also
install a managed runtime with `npx -y browxai runtime install`: see
[Keep browxai current with a runtime](/guides/runtime-updates/).

`browxai doctor` checks the environment and prints one line per area, with a
tick or a cross and the next step under anything that fails. It exits 0 when
nothing failed. `browxai doctor --verbose` prints every check.

On a machine with no Google Chrome, doctor fails until you add a browser:
install Chrome, or fetch the bundled Chromium and opt in to it with
`BROWX_CHANNEL=chromium`. The bundled build is Chromium plus its headless shell,
about 300 MB to download and about 700 MB on disk.

```bash
npx playwright-core@1.65.1 install chromium
```

A bare Linux image also lacks the system libraries Chromium needs. Add
`--with-deps` to that command to install them (it needs root).

Firefox and WebKit sessions use their own Playwright builds
(`npx playwright-core@1.65.1 install firefox webkit`).

browxai looks for Google Chrome at its default install path on each OS, so a
distro Chromium package is not picked up. With no Chrome, a session is refused
with `chrome-not-installed` unless `BROWX_CHANNEL=chromium` is set in the
server's environment (or the session passes `channel: "chromium"`).
`browxai doctor` says which browser a session will launch.

A global install puts the `browxai` binary on your `PATH`, so an MCP client can
launch it by name (`command: "browxai"`). When an MCP client launches `browxai`
over stdio (or with `--stdio`), it starts the MCP server directly. Run by hand
in an interactive terminal with no arguments, `browxai` shows a short menu
starting with `browxai setup` (the guided CLI wizard). You can also run
`browxai setup` directly to walk through setup, or `browxai doctor` to report
the Node version, the browser, the workspace and your configuration.

### Install on Linux and servers

On Linux (`x64` or `arm64`) a release comes with its own Node, so the machine
needs neither Node nor `sudo`. Download the script, check it, then run it:

```bash
curl -fsSLO --proto '=https' --proto-redir '=https' --tlsv1.2 https://browxai.com/install.sh
curl -fsSLO --proto '=https' --proto-redir '=https' --tlsv1.2 https://browxai.com/install.sh.sha256
sha256sum -c install.sh.sha256
less install.sh
sh install.sh
```

`https://browxai.com/install.sh` redirects to the `install.sh` attached to the
latest stable GitHub release. The `.sha256` file comes from the same release,
so `sha256sum -c` catches a damaged download. It does not prove who built the
script: read the script, and let the installer check the release attestation
(below). `sh install.sh --dry-run` prints every step and changes nothing.

The installer:

- runs as you and refuses to run as root, in CI, or on a Mac (on a Mac, use the
  app above; in CI or for automated agents, install the npm package);
- installs into `~/.local/share/browxai` (or `$XDG_DATA_HOME/browxai`) and links
  `browxai` into a safe directory on your `PATH`, normally `~/.local/bin`. If
  there is none, it prints the `export` line to add and leaves your shell
  profile alone;
- verifies the SHA-256 of the release tarball, and when the GitHub CLI (`gh`) is
  installed and signed in, also runs `gh attestation verify`. Without `gh` it
  says so, and only the SHA-256 protected the download;
- starts the bundled Node once (`node --version`) before it switches to the new
  version. If that fails it installs nothing, leaves any earlier install as it
  was, and says why.

The bundled Node is the official glibc build. It needs glibc 2.28 or later, so
Alpine and other musl distributions are not supported (use the npm package
there). A minimal image can also lack the system libraries it links:
`libatomic` (package `libatomic1` on Debian and Ubuntu, `libatomic` on Fedora
and RHEL), plus `libstdc++` and `libgcc`, which most images already have. On a
bare `debian:bookworm-slim`, run `apt-get install libatomic1` first. The
installer names the missing library when Node cannot start.

## Wire it into an MCP client

If you installed `Browxai.app` on a Mac, open **Browxai** from the menu bar and
use **MCP Clients** to connect Claude Code, Codex, Cursor or Claude Desktop
with one click. Each entry connects through `browxai bridge` to the app's
background service so your clients share its settings and approvals.

From the command line, the quickest way is one command run in your project:

```bash
browxai init .
```

It creates a `.browxai/` folder and a `.mcp.json` in that directory. The
`.mcp.json` has a `browxai` entry and a `browxai-attached` entry for attaching
to your own Chrome. Both set `BROWX_WORKSPACE` to the `.browxai/` folder, so
the project keeps its own profile and config. An existing `.mcp.json` is left
alone, and init prints the entries to merge by hand. Claude Code reads
`.mcp.json` from the directory you start it in.

Init then finds the MCP clients on your machine (Claude Code, Cursor, Codex and
Claude Desktop) and prints the exact command or snippet for each one. It also
adds browxai to the user-level config of each of Cursor, Codex and Claude
Desktop it finds, for example `~/.cursor/mcp.json`. It prints the change first.
A file that exists is merged, and the old copy is kept as
`<config>.browxai-bak`. Pass `--no-write-user-config` to leave those files alone, or `--no-write` to print
everything and write nothing. `--write-user-config` is accepted as a no-op
alias for the default behavior.

A file init will not edit (not plain JSON, or one that already has a browxai
entry) is left as it is. A read or write error on a config makes init exit with
code 1, after it tried every client.

Last, init opens a headless private session on a blank page, takes a snapshot
and closes it, then prints `✓ first snapshot in N ms`. If that fails, init says
what to fix and exits with code 1. Add `--no-smoke` to skip that check.
`--no-write` skips it too.

To do it by hand instead, add browxai to your client's MCP server config. In
Claude Code, one command does it:

```bash
claude mcp add browxai -- browxai
```

Restart the client after any config change, then check that `browxai` shows as
connected (in Claude Code, run `/mcp`).

On macOS and Linux, every client below runs the same command, `browxai`
(without a global install, use `npx -y browxai`, for example
`claude mcp add browxai -- npx -y browxai`). On Windows, Node 22+ refuses to
spawn `.cmd` shims without a shell, so use `browxai init .` or the `node.exe`
entries in [Windows](/guides/windows/#connect-an-mcp-client).

### Codex

Add this to `~/.codex/config.toml`, or to `.codex/config.toml` in a project.
Or run `codex mcp add browxai -- browxai`.

```toml
[mcp_servers.browxai]
command = "browxai"
startup_timeout_sec = 30
tool_timeout_sec = 120
```

The longer startup timeout helps when the client launches browxai through
`npx -y`, which can take a while on first run. Options go in an `env` table:
`env = { BROWX_HEADLESS = "1" }`.

### Cursor

Add this to `~/.cursor/mcp.json` for all projects, or `.cursor/mcp.json` for one:

```json
{
  "mcpServers": {
    "browxai": {
      "command": "browxai"
    }
  }
}
```

### Other clients

Each client keeps its list of servers under its own key in its own file.

- **Claude Desktop**: key `mcpServers`.
  macOS `~/Library/Application Support/Claude/claude_desktop_config.json`,
  Windows `%APPDATA%\Claude\claude_desktop_config.json`.
- **VS Code**: key `servers`, in `.vscode/mcp.json`.
- **Windsurf**: key `mcpServers`, in `~/.codeium/windsurf/mcp_config.json`.
- **Zed**: key `context_servers`, in `settings.json`. Its entry has a different
  shape, so copy it from Zed's MCP docs.

For the three JSON clients, the entry is `"browxai": { "command": "browxai" }`
under that key, as in the Cursor example.

By default the server launches a **managed** Chrome on the workspace's default
profile (`<workspace>/profile`, so logins carry over between sessions), headed,
with the default capability set (`read`, `navigation`, `action`, `human`). That
is the installed Google Chrome, or the bundled Chromium with a logged warning
when Chrome is absent. Every capability outside that set is opt-in.

A headed browser needs a display. On a machine without one, such as a Linux
server or a container, the first session fails to open until you set
`BROWX_HEADLESS=1` in the server's environment. In a JSON config that is an
`env` entry next to `command`: `"env": { "BROWX_HEADLESS": "1" }`. With
Claude Code, run `claude mcp add --env BROWX_HEADLESS=1 browxai -- browxai`.

### Common environment variables

| Variable             | Purpose                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROWX_WORKSPACE`    | Where all transient state lives (default `~/.browxai/`, or `<dir>/.browxai` for an entry `browxai init` wrote). Never `cwd`.                                                                |
| `BROWX_HEADLESS`     | `1` or `true` launches headless.                                                                                                                                                            |
| `BROWX_CAPABILITIES` | The full comma-separated capability set. It replaces the default, so keep `read,navigation,action,human` and add `eval`, `network-body`, `clipboard`, or `file-io` to opt into gated tools. |
| `BROWX_ENGINE`       | Default engine, `chromium` unless set. Also `--engine <kind>`. The values are in the [FAQ](/reference/faq/).                                                                                |
| `BROWX_ATTACH_CDP`   | Loopback CDP endpoint to attach to an existing Chrome (BYOB). Needs `byob-attach` in `BROWX_CAPABILITIES` too: `read,navigation,action,human,byob-attach`.                                  |

See [CLI and configuration](/reference/tool-reference/cli-and-configuration/) in
the tool reference for every key and variable.

Capabilities are resolved once at server start, so changing them means
restarting the server.

## A first flow

A typical agent loop:

1. **`navigate`** to a URL.
2. **`snapshot`** to get the accessibility tree plus DOM-walk; every node has a stable `[ref=eN]`.
3. **`find`** to describe the target in natural language; get ranked candidates with a `stability` flag, an `actionable` verdict, and a visible-rect `bbox`.
4. **`click` / `fill` / ...** to act by `ref`; each returns a structured `ActionResult` describing what navigated, what structure changed, and a console/network slice.

For verification use `text_search`, `inspect`, and the read tools; for
flaky or transient UI use `wait_for`, `sample`, and `act_and_sample`.

Try it with a prompt such as "open https://example.com, snapshot it and tell me
what the page says". The agent calls `navigate` and `snapshot`. The paragraph
text comes back on its row, and the heading and link come back as refs it can
`click`. A Chrome window opens on a machine with a display. Headless runs show
no window.

## When something does not work

Run `browxai doctor`. For an error string, see
[Troubleshooting](/guides/troubleshooting/).

## Where to go next

- **[Tool reference](/reference/tool-reference/)** lists every tool by section, with inputs, outputs and example calls, and holds the stability policy. The configuration and the session model have their own sections.
- **[Agent guidance](https://github.com/kalebteccom/browxai/blob/main/docs/agent-guidance.md)** is the reach-for-this-not-that map: the footguns agents hit and the curated tool that avoids each one.
- **[Configuration](/guides/configuration/)** and **[Recipes](/guides/recipes/)** cover config layers and copy-adaptable flows.
- **[Security and threat model](/security/threat-model/)** is the capability model, what browxai defends against, and what it explicitly does not.
