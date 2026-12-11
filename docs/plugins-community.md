# Community plugins

This page lists browxai plugins, in a fixed entry format that a pull request
can add to and a reviewer can read line by line. For installing a plugin, see
[`docs/plugins.md`](./plugins.md). For writing one, see
[`docs/plugin-authoring.md`](./plugin-authoring.md). The tier definitions are in
[`docs/plugin-governance.md`](./plugin-governance.md).

A listing says the entry was read by a maintainer and matches the package. It
does not vouch for the code. Plugins run in the server process with full Node
access, so installing a listed plugin carries the same risk as adding any npm
dependency. A listed third-party plugin keeps the `community` trust tier,
because the tier comes from how the package was installed.

## Plugins in this repository

Four plugins ship from this repository and publish as `@browxai/plugin-*`. They
carry the `kalebtec` tier when installed from the registry under their exact
name. Per-tool reference: [`docs/plugins-first-party.md`](./plugins-first-party.md).

### `@browxai/plugin-example`

- Package: `@browxai/plugin-example`
- Source: [`packages/plugins/example/`](../packages/plugins/example/)
- Namespace: `example`
- Tier: `kalebtec`
- Capabilities: none
- Network access: none
- Tools: `example.echo`, `example.add`, `example.now`
- Tested with browxai: `>=0.14.0`
- Maintainer: Kalebtec
- Summary: the reference plugin, and the layout `browxai plugin init` follows.

### `@browxai/plugin-excalidraw`

- Package: `@browxai/plugin-excalidraw`
- Source: [`packages/plugins/excalidraw/`](../packages/plugins/excalidraw/)
- Namespace: `excalidraw`
- Tier: `kalebtec`
- Capabilities: `eval`, `canvas`
- Network access: none
- Tools: `excalidraw.get_scene_state`, `excalidraw.get_viewport`, `excalidraw.add_element`, `excalidraw.delete_element`, `excalidraw.set_scroll`
- Tested with browxai: `>=0.14.0`
- Maintainer: Kalebtec
- Summary: Excalidraw canvas adapter. It reaches the page through `eval_js`.

### `@browxai/plugin-figma`

- Package: `@browxai/plugin-figma`
- Source: [`packages/plugins/figma/`](../packages/plugins/figma/)
- Namespace: `figma`
- Tier: `kalebtec`
- Capabilities: `eval`, `canvas`
- Network access: none
- Tools: `figma.get_selection`, `figma.get_viewport`, `figma.select_node`, `figma.move_node`, `figma.create_rectangle`
- Tested with browxai: `>=0.14.0`
- Maintainer: Kalebtec
- Summary: Figma canvas adapter. It reaches the page through `eval_js`.

### `@browxai/plugin-tldraw`

- Package: `@browxai/plugin-tldraw`
- Source: [`packages/plugins/tldraw/`](../packages/plugins/tldraw/)
- Namespace: `tldraw`
- Tier: `kalebtec`
- Capabilities: `eval`, `canvas`
- Network access: none
- Tools: `tldraw.get_selected_shapes`, `tldraw.get_viewport`, `tldraw.create_shape`, `tldraw.delete_shape`, `tldraw.select_shapes`
- Tested with browxai: `>=0.14.0`
- Maintainer: Kalebtec
- Summary: Tldraw canvas adapter. It reaches the page through `eval_js`.

## Third-party plugins

None are listed yet. The first entry goes here, in alphabetical order by
package name.

## Entry format

Every entry is a level-three heading with the package name, followed by these
fields in this order. The fields are plain text so a diff reads cleanly.

```md
### `browxai-plugin-example-name`

- Package: `browxai-plugin-example-name`
- Source: link to the public repository, at the tag of the listed version
- Namespace: the `browxai.namespace` value from the manifest
- Tier: `community`
- Capabilities: the `browxai.capabilities` list from the manifest, or `none`
- Network access: `none`, or every host the plugin contacts and why
- Tools: every tool name the plugin registers
- Tested with browxai: the `browxai.browxaiVersion` range from the manifest
- Maintainer: a name or organisation, and where to send a security report
- Summary: one sentence on what the plugin does
```

The `Tier` field of a third-party entry is always `community`. Only a plugin
installed from this repository's release pipeline under its exact `@browxai/`
name gets `kalebtec`.

## What a listed plugin has to meet

A pull request that adds an entry is reviewed against this list.

- **The entry matches the package.** `Capabilities`, `Namespace` and `Tools`
  equal what `package.json#browxai` declares and what `plugins_info` reports
  after install. The reviewer installs the listed version with `file:` or from
  the registry and runs `browxai doctor` and `plugins_list()`.
- **Capabilities are declared.** Every capability a tool needs is in
  `browxai.capabilities`, and the plugin README says why each one is needed.
  A plugin that needs `eval`, `secrets`, `file-io` or another off-by-default
  capability says so in its first paragraph. The "Capability declarations"
  section of the [authoring guide](./plugin-authoring.md) has the details.
- **No network access by default.** A plugin opens no connection of its own
  unless the entry names each host in `Network access` and the README says what
  is sent. A plugin that forwards page content, credentials or cookies to a
  third party has to say so there as well. The declaration is a disclosure that
  the reviewer checks against the source. Nothing at runtime stops a plugin
  from opening a socket.
- **Public source.** The entry links to the repository at the tag that matches
  the listed version, and the published package is built from that tag. Publishing
  with npm provenance is encouraged.
- **No install-time code.** The package has no `preinstall`, `install`,
  `postinstall` or `prepare` script. browxai installs with lifecycle scripts off,
  so a plugin that needs one would not work anyway.
- **Dependencies are listed and small.** Runtime `dependencies` are named in the
  pull request description. A git, tarball or `file:` dependency is refused.
- **A namespace of its own.** The namespace is unique among the entries here,
  is not on the reserved list, and does not imitate a first-party namespace.
- **A changelog and a security contact.** The package has a `CHANGELOG.md`, and
  the `Maintainer` field says where to report a vulnerability.

`browxai plugin init` writes a package that meets the packaging points of this
list: no capabilities, no network access, no install scripts, no dependencies, a
README with both disclosure sections, and a changelog. Adding a `LICENSE` file
and your security contact remains yours to do.

## How to submit

1. Publish your plugin to npm under a `browxai-plugin-<name>` or
   `@<org>/browxai-plugin-<name>` name, with the source in a public repository.
2. Install it from npm into a clean workspace and run `browxai doctor` and
   `plugins_list()`. The plugin should read `status: "loaded"`.
3. Open a pull request against this repository that adds one entry to
   [Third-party plugins](#third-party-plugins) in `docs/plugins-community.md`,
   in the format above and in alphabetical order. Change nothing else in the
   pull request.
4. In the pull request description, paste the output of
   `browxai plugin info <package>`, name the runtime dependencies, and answer
   each point under [What a listed plugin has to meet](#what-a-listed-plugin-has-to-meet).
5. A maintainer reviews the entry and the plugin source. Expect questions about
   capabilities and network access. The entry merges when every point holds.

## Changes and removal

Send a pull request to update an entry when a new version changes its
capabilities, its network access or its tools. An entry that no longer matches
its package, a package that is unpublished or unmaintained, and a plugin found
to do something its entry does not disclose are removed in a pull request that
states the reason. Removal follows the "Revocation" section of
[`docs/plugin-governance.md`](./plugin-governance.md).
