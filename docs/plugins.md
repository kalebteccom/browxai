# browxai plugin marketplace index

This is the operator-facing index of browxai plugins. For **authoring
a plugin**, see [`docs/plugin-authoring.md`](./plugin-authoring.md).
For the per-tool reference on the shipped first-party plugins, see
[`docs/plugins-first-party.md`](./plugins-first-party.md).

Four plugins exist today: the reference plugin and three canvas-app
adapters. All four ship from this repo. The list, and how to add a
plugin of your own to it, is in
[`docs/plugins-community.md`](./plugins-community.md).

## Quick start

```sh
# 1. Install by package name (workspace-rooted, see below).
browxai plugin install @browxai/plugin-figma

# 2. Set the capabilities for the server, in your MCP client's `env` block
#    (shown here as a shell prefix). Keep the four default capabilities in the
#    list and add what the plugin declares (figma needs eval and canvas).
#    Run by hand, browxai waits for a client on stdin.
$ BROWX_CAPABILITIES=read,navigation,action,human,eval,canvas browxai

# Optional: check the declaration, install and manifests without running plugin code.
# Doctor reads BROWX_CAPABILITIES too, so pass the same value.
$ BROWX_CAPABILITIES=read,navigation,action,human,eval,canvas browxai doctor
```

Then set the same `BROWX_CAPABILITIES` value in your MCP client's entry for
browxai (its `env`), and restart the client. The server reads its environment
once at start. Run by hand, `browxai` only waits for a client on stdio.

The install writes under the workspace root, so run it with the same
`BROWX_WORKSPACE` your MCP entry sets, or the server will not see the plugin.

Call `plugins_list()` from your agent and look for
`status: "loaded"`. A plugin whose capabilities are missing from
`BROWX_CAPABILITIES` shows `disabled-by-capability-mismatch` and the
reason. Every first-party plugin README says which capabilities it
needs.

## How to install a plugin

The happy path is an npm install by package name:

```sh
browxai plugin install @browxai/plugin-figma
```

During plugin development (or from a checkout of this repo), install
from a local working directory instead, over the same CLI with a `file:`
source and the `local` trust tag. The path can be relative (it resolves
from your shell's working directory) or absolute. The CLI records the
`name` from the directory's `package.json`, for example
`@browxai/plugin-figma`.

```sh
# Dev-loop: build the plugin, then install its directory by path.
pnpm build                                            # in the browxai repo
browxai plugin install file:./packages/plugins/figma
browxai plugin list
```

Every install writes under the workspace root (`$BROWX_WORKSPACE`, default `~/.browxai/`):

- `plugins.json`: the declarative truth (which plugins should load).
- `plugins/node_modules/`: the package-manager-managed install dir. The CLI
  uses `pnpm` when it is on PATH and falls back to `npm` otherwise (so
  npm-installed adopters need no extra tooling); with neither present it
  exits with an actionable error.
- `plugins-lock.json`: an auto-generated pin (version + sha256 of the
  installed package) for reproducibility.

**Server restart required after every install/remove/upgrade.** Plugin
lifecycle is resolved-once-at-server-start. `get_config({scope:"resolved"})`
returns the LIVE enabled set. When the plugins declared now differ from the ones
declared at server start, it also carries the `pluginsPendingRestart` flag.

## A complete `plugins.json`

The declarative file at `<workspace>/plugins.json` after installing the
example plugin plus all three canvas adapters:

```json
{
  "plugins": {
    "@browxai/plugin-example": { "enabled": true },
    "@browxai/plugin-figma": { "enabled": true },
    "@browxai/plugin-tldraw": { "enabled": true },
    "@browxai/plugin-excalidraw": { "enabled": true }
  }
}
```

- `enabled: false` means "declared but skipped at server start", a
  way to switch a plugin off without uninstalling it. It wins over
  `BROWX_PLUGINS` and `set_config({plugins})` when they name the same plugin.
- A `trust` field per entry overrides the trust tier. The CLI writes
  `"trust": "local"` on `file:` installs automatically. There is no
  `trust` subcommand, so any other override is a hand edit.
- A shorthand array form (`"plugins": ["@browxai/plugin-example", …]`)
  is also accepted; every entry is treated as enabled.

The recorded name is the installed package's: for a git, tarball or URL spec
it is the dependency the package manager added, and for an `npm:` alias it is
the alias. When that cannot be told, the install exits 1 and leaves
`plugins.json` and the lock unchanged. A bare path (`./my-plugin`) installs
like a `file:` spec.

`browxai plugin install` maintains this file for you; hand-editing is
supported for the `enabled`/`trust` toggles. After any change, restart
the server.

### The `sync` + lock flow

Each install/upgrade pins `{version, source, contentSha256, pinVersion}` per plugin
into `<workspace>/plugins-lock.json`. `browxai plugin sync` re-runs the
package-manager install inside `<workspace>/plugins/` (reconciling
`node_modules/` with what was previously installed there) and refreshes
the lock pin for every plugin declared in `plugins.json`:

```sh
browxai plugin sync
# browxai plugin: syncing 4 declared plugin(s)
# browxai plugin: sync done. Server restart required: …
```

Use it when the install dir has drifted (a wiped `node_modules/`, a
workspace restored from backup) or to re-pin after out-of-band changes.

The server recomputes `contentSha256` before it loads a plugin. When the
installed files no longer match the pin, the plugin is not loaded and
`plugins_list` shows `load-error` with both hashes. A plugin installed from a
`file:` path loads with a warning, because its files change on every build. A
plugin with no lock entry has nothing to compare: it loads as `community` with a
warning.

A `plugins-lock.json` that is cut short, is not valid JSON or has an unknown
`lockfileVersion` stops every plugin from loading. `install`, `upgrade`, `remove`
and `sync` exit 1 and leave the file alone. Restore it, or audit the installed
packages and write a new one with `browxai plugin sync --accept-changed`, then
install each `file:` plugin again so the lock records its path.

`sync`, `install` and `upgrade` print the old and the new hash of a plugin whose
contents changed. When the version did not change, they keep the old
pin and exit 1. Audit the package, then accept the new contents:

```sh
browxai plugin sync --accept-changed
```

Accepted contents lose the registry integrity, and with it the `kalebtec` tier.
Another `sync`, `upgrade` or `install` of the same contents does not restore it.
To restore it, run `browxai plugin remove` and install the plugin again. The
integrity is recorded only when the package manager fetched the files in the same
run. After you delete `plugins-lock.json`, `sync` pins the plugins that are
already installed without it. npm and pnpm keep a plugin on disk while another
installed package depends on it, so remove that package too. With a pnpm virtual
store outside `node_modules/.pnpm` no integrity is recorded. browxai 0.37.0 and older kept the integrity of
accepted contents. To drop it from a plugin you accepted there, remove it and
install it again.

A `file:` install is pinned again without the flag. The hash covers every file
in the installed package. The plugin's own dependencies (`node_modules`) are not
covered. A package with a link that leads out of it, or into `node_modules`,
cannot be hashed, so it never matches a pin.

`pinVersion` names the algorithm that wrote the hash. A pin without one comes
from an older browxai, whose hash covered `package.json`, the entry module,
`main` and whatever `files` names. It is checked with that algorithm. When it
matches, the next server start, `sync`, `install` or `upgrade` replaces it with
a current pin and keeps the recorded source and integrity, so the trust tier
stays the same. Files the older hash left out are pinned as they are at that
moment. When it does not match, the plugin counts as changed. A browxai older
than this format reads a current pin as a mismatch, so after a downgrade run
`browxai plugin sync --accept-changed` with the older version.

`browxai doctor` reports this whole surface as its plugins section:
declaration parseability, declared-but-not-installed drift, orphan
installs, lock health (missing lock, `contentSha256` mismatch, stale
pins), and per-plugin manifest sanity (apiVersion, namespace,
capabilities, `dependsOn`), all without executing any plugin code.
Each `✗` comes with a one-line fix, usually `browxai plugin sync`.

## Other CLI subcommands

```sh
browxai plugin list                       # list declared plugins
browxai plugin info <pkg>                 # full manifest + lock entry
browxai plugin remove <pkg>               # uninstall
browxai plugin upgrade [<pkg>]            # upgrade one plugin, or all
browxai plugin sync [--accept-changed]    # reconcile installed dir with plugins.json
browxai plugin init <name>                # scaffold a new plugin package in ./<name>
```

`init` is the one verb that writes outside the workspace: it creates a new
directory under your current one, refuses a non-empty directory, a symlink and
a `..` in `--dir` (the threat model lists the rest), opens no connection and installs nothing. It is described in
[Authoring plugins](./plugin-authoring.md).

## MCP introspection

- `plugins_list()` returns every declared plugin's load status. It is
  read-only and gates under `read`.
- `plugins_info({name})` returns the full manifest dump plus the tool
  registry for one plugin. Also read-only, also `read`.

## First-party plugins

Four Kalebtec-maintained plugins ship from this repo and publish as
`@browxai/plugin-*`. **[`docs/plugins-first-party.md`](./plugins-first-party.md) carries the
per-tool reference: every op, its args, its return shape, the not-loaded
envelopes, and a usage walkthrough.** The one-line summary:

| Name                                                            | Tier       | Description                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@browxai/plugin-example`](../packages/plugins/example/)       | `kalebtec` | Reference plugin. Exercises every registry feature (`example.echo`, `example.add`, `example.now`). Canonical source for plugin authors.                                                                                                                     |
| [`@browxai/plugin-figma`](../packages/plugins/figma/)           | `kalebtec` | Figma canvas-app adapter: selection, viewport, node mutate, rectangle create (`figma.get_selection`, `figma.get_viewport`, `figma.select_node`, `figma.move_node`, `figma.create_rectangle`). Capabilities `eval` + `canvas`.                               |
| [`@browxai/plugin-tldraw`](../packages/plugins/tldraw/)         | `kalebtec` | Tldraw canvas-app adapter: shapes/viewport/create/delete/select (`tldraw.get_selected_shapes`, `tldraw.get_viewport`, `tldraw.create_shape`, `tldraw.delete_shape`, `tldraw.select_shapes`). Capabilities `eval` + `canvas`.                                |
| [`@browxai/plugin-excalidraw`](../packages/plugins/excalidraw/) | `kalebtec` | Excalidraw canvas-app adapter: scene state, viewport, element add/delete, scroll (`excalidraw.get_scene_state`, `excalidraw.get_viewport`, `excalidraw.add_element`, `excalidraw.delete_element`, `excalidraw.set_scroll`). Capabilities `eval` + `canvas`. |

The reference plugin is the fixture the runtime keystone test loads, and
`browxai plugin init` writes a new plugin in the same layout.

## Community plugins

[`docs/plugins-community.md`](./plugins-community.md) lists plugins in a fixed
entry format. It states what a listed plugin has to disclose (capabilities,
network access, install scripts, dependencies) and how to submit one with a
pull request. No third-party plugin is listed yet. A listing does not change a
plugin's trust tier.

## Trust tiers

- `kalebtec`: Kalebtec-maintained plugins (`@browxai/plugin-*` on
  npm), installed from the registry under that exact name. A git or
  tarball install of the same name is `community`.
- `community`: every other registry, git or tarball install. Third-party plugins are published
  as `browxai-plugin-*` or `@<org>/browxai-plugin-*` by convention, and the
  name does not change the tier.
- `local`: installed from a file path during development
  (`browxai plugin install file:/abs/path/to/plugin`).

The tier follows the install that `plugins-lock.json` records. A `trust` field in
the plugin's manifest is ignored, and a plugin whose `package.json` name differs
from its `plugins.json` name is not loaded.

Trust is advisory: the runtime gates all three tiers identically at
capability + call-graph time. Surfaced on `plugins_list` so the
operator can audit.
