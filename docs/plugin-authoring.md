# browxai plugin authoring guide (v1)

This guide is for plugin authors. If you're an operator looking to
_install_ a plugin, see [`docs/plugins.md`](./plugins.md). If you're
looking to extend browxai's core surface (not write a plugin), the
contribution path is `src/page/` / `src/session/`. Plugins are for
self-contained surfaces an outside team owns.

The plugin contract is version `1.0.0` (`apiVersion`). It is
**resolved-once-at-server-start**, plugins load as **in-process JS
modules**, and tool registration is **globally namespaced**.

The fastest start: run `browxai plugin init <name>` and follow
[Your first plugin in ten minutes](#your-first-plugin-in-ten-minutes), or copy
[`packages/plugins/example/`](../packages/plugins/example/), follow
"Worked example" below, install it with a `file:` path, and check it
with `browxai doctor` and `plugins_list()`.

## What a plugin is

A plugin is a normal npm package with:

- A `"browxai"` field on its `package.json` carrying the manifest.
- A JS entry module exporting a `register(api)` function.
- Zero, one, or many tools registered via `api.registerTool(name, def, handler)`.

That's the entire contract. There is no decorator, no auto-discovery,
no class hierarchy. The minimum viable plugin is one file plus a
`package.json#browxai` field with three required keys (`apiVersion`,
`namespace`, `register`).

## Your first plugin in ten minutes

This scaffolds a plugin with one tool, `hello.greet`, builds it, installs it
from a local directory and calls it. It needs `browxai` on your PATH, Node 22
or newer, and `pnpm` or `npm` on PATH (`browxai plugin install` shells out to
one of them, and the first `install` in your plugin directory downloads
`typescript` and `vitest`).

1. Scaffold the package.

   ```sh
   browxai plugin init browxai-plugin-hello
   cd browxai-plugin-hello
   ```

   The command writes a new `browxai-plugin-hello/` directory under the
   current one and prints what it wrote. It opens no connection and installs
   nothing. Details:
   - The name must be a valid npm package name, checked with the same rules
     the plugin loader applies to `plugins.json`. Community packages are
     conventionally `browxai-plugin-<name>` or `@<org>/browxai-plugin-<name>`.
     The `@browxai/` scope is refused, because it marks first-party plugins.
   - The namespace comes from the name (`browxai-plugin-hello` gives
     `hello`, `@acme/browxai-plugin-my-notes` gives `my_notes`). Pass
     `--namespace <ns>` to choose another. A name that yields no valid
     namespace, or a reserved one, is refused with that hint.
   - The directory defaults to the package name without its scope, and
     `--dir <path>` picks another. The target must not exist, or must be an
     empty directory. A non-empty directory, a symlink (as the target or on
     the way to it), a `..` segment in `--dir`, a Windows device name such
     as `con` or `nul` and a drive-relative path such as `C:foo` are all
     refused before anything is written.

2. Read what it wrote.

   | File                | What it is                                                                                          |
   | ------------------- | --------------------------------------------------------------------------------------------------- |
   | `package.json`      | npm metadata, the `browxai` manifest, `browxai` keywords and an optional `browxai` peer dependency. |
   | `src/index.ts`      | `register(api)` and one handler, `hello.greet`. Handlers are exported so tests can call them.       |
   | `src/index.test.ts` | Vitest tests for the handler and for the namespace rule.                                            |
   | `schema.d.ts`       | Typed SDK overlay for `client.plugins.hello.*`.                                                     |
   | `tsconfig.json`     | Compiles `src/` to `dist/`, tests excluded.                                                         |
   | `README.md`         | Capabilities, network access, develop and publish notes. Edit it as the plugin changes.             |
   | `CHANGELOG.md`      | Keep a Changelog layout with an `Unreleased` section.                                               |
   | `.gitignore`        | `node_modules/` and `dist/`.                                                                        |

   `capabilities` is empty because the tool touches no page. `namespace` is
   the prefix of every tool name, and `register` points at the built file.
   Every manifest field is described in
   [The manifest](#the-manifest-packagejsonbrowxai). The tool declares its
   `name` argument in `inputSchema`, because the host drops arguments a
   schema does not name. See
   [The `register(api)` function](#the-registerapi-function).

3. Build and test it.

   ```sh
   pnpm install
   pnpm build
   pnpm test
   ```

   `browxai plugin install` runs the package manager with lifecycle scripts
   off, so nothing builds your plugin for you. Build first, because
   `register` points at `dist/index.js`.

4. Install it by path, from the directory that holds `browxai-plugin-hello/`.

   ```sh
   cd ..
   browxai plugin install file:./browxai-plugin-hello
   browxai plugin list
   ```

   `install` prints the name and version it installed with `trust=local`,
   then a note that the server must restart. `list` shows
   `browxai-plugin-hello` among the declared plugins. Details of what the
   command writes are in [Running a local plugin](#running-a-local-plugin).

5. Start a server and call the tool. Plugins load once, when the server
   starts, so start it after the install. In one terminal:

   ```sh
   browxai serve --socket /tmp/browxai.sock
   ```

   In a second terminal:

   ```sh
   browxai call hello.greet '{"name":"Ada"}' --socket /tmp/browxai.sock
   browxai call plugins_list --socket /tmp/browxai.sock
   ```

   The first call prints one JSON document whose `data` is the handler's
   JSON, with `ok: true` and a `greeting` for Ada. In the `plugins_list`
   result, `browxai-plugin-hello` should read `status: "loaded"`. Any
   other status carries a `statusReason`. An MCP client pointed at the same
   server lists the tool as `hello.greet`, and the SDK reaches it as
   `client.plugins.hello.greet({ name })` (see
   [SDK typing for plugin tools](#sdk-typing-for-plugin-tools)).

6. Run `browxai doctor --verbose`. Its plugins section checks `plugins.json`,
   the install, the lock pin and the manifest without running your code. A
   passing run prints `browxai-plugin-hello@0.1.0 (ns=hello, lock ok)`; plain
   `browxai doctor` collapses a passing section to a single `plugins` line. A
   failing row ends with a one-line fix.

### Without the scaffold

The scaffold writes the same package you could write by hand. The smallest
plugin is two files, with no build step and no `zod` dependency. A
`package.json`:

```json
{
  "name": "browxai-plugin-hello",
  "version": "0.1.0",
  "type": "module",
  "browxai": {
    "apiVersion": "1.0.0",
    "browxaiVersion": ">=0.14.0",
    "namespace": "hello",
    "register": "index.js",
    "capabilities": [],
    "dependsOn": []
  }
}
```

And an `index.js` next to it:

```js
export function register(api) {
  api.registerTool(
    `${api.namespace}.greet`,
    {
      description: "Greets someone by name.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Who to greet." } },
        required: ["name"],
      },
    },
    async (args) => ({
      content: [
        { type: "text", text: JSON.stringify({ ok: true, greeting: `Hello, ${args.name}` }) },
      ],
    }),
  );
}

export default register;
```

Install it with `browxai plugin install file:./hello-plugin` and carry on from
step 4. A tool name without the namespace prefix makes `registerTool` throw
(see [Namespace rule](#namespace-rule-why-mandatory)).

There is no hot reload. The edit loop is under
[Running a local plugin](#running-a-local-plugin).

Where to go next:

- Publish it: [Publishing to npm](#publishing-to-npm) covers the package
  name, `dist/`, `schema.d.ts` and the `files` list.
- Call other tools from yours: [Call-graph enforcement](#call-graph-enforcement)
  and `dependsOn`.
- Needs `eval`, `canvas` or another capability: declare it, see
  [Capability declarations](#capability-declarations).
- How operators see your plugin: [Trust tiers](#trust-tiers) and
  [`docs/plugin-governance.md`](./plugin-governance.md).
- A larger reference: [Worked example](#worked-example) and
  [Real-world plugins](#real-world-plugins).

## The manifest (`package.json#browxai`)

```json
{
  "name": "browxai-plugin-hello",
  "version": "0.1.0",
  "browxai": {
    "apiVersion": "1.0.0",
    "browxaiVersion": ">=0.14.0",
    "namespace": "hello",
    "register": "dist/index.js",
    "capabilities": [],
    "dependsOn": []
  }
}
```

Every field:

- **`apiVersion`** (required): semver of the plugin-runtime contract
  this plugin codes against. The runtime advertises
  `RUNTIME_API_VERSION = "1.0.0"`. Your plugin's `apiVersion` must
  share the runtime's major + have a minor ≤ runtime's minor. A
  plugin built for `1.0.0` runs under runtime `1.5.0`; a plugin built
  for `2.0.0` does NOT run under runtime `1.x` (rejected at load).
- **`browxaiVersion`** (optional, advisory): semver range of the
  browxai host the plugin was tested against. Surfaced on
  `plugins_list`; never used to reject loading. If the running host's
  version falls outside the range, the runtime logs a warning at load
  time (untested combination) and loads the plugin anyway. The check
  understands `^`, `~`, `>=`, an exact version and `*`. In `0.x`, `^0.13.0`
  matches `0.13.x` only, so every host minor release would log the warning.
  Use `>=` with the oldest host version you tested.
- **`namespace`** (required): the tool prefix. Every tool the
  plugin registers MUST be `<namespace>.<tool>`. Namespace must
  match `/^[a-z][a-z0-9_]*$/` (lowercase, alphanumeric + underscore,
  starts with a letter). Reserved namespaces: `browxai`, `browx`,
  `core`, `system`, `plugins`. Two plugins claiming the same
  namespace BOTH fail with a clear error. Pick something
  project-unique.
- **`register`** (required): relative path to the JS entry module,
  inside the package directory. An absolute path, a `../` path or a
  symlink that leads out of the package is refused at load with a
  reason, because the lock's content hash covers only the package's
  own files. The module must export a `register(api)` function (named OR
  default). The runtime imports the module once at server start and
  calls `register(api)` exactly once.
- **`capabilities`** (default `[]`): capabilities the plugin's tools
  need. Subset of the operator's enabled set at load time. Mismatch
  Returns plugin disabled (`status: "disabled-by-capability-mismatch"`),
  server still starts.
- **`trust`** (optional): `kalebtec | community | local`. Accepted and
  ignored, so leave it out. The tier comes from the install that
  `plugins-lock.json` records, and the operator can override it per entry
  in `plugins.json` (see
  [`docs/plugin-governance.md`](./plugin-governance.md)). The package's
  `name` must match the name it is installed under. A plugin installed
  under an npm alias is not loaded.
- **`dependsOn`** (default `[]`): other browxai plugins this one
  calls into. Each entry is `{plugin: <npm-name>, version: <semver-range>}`.

## The `register(api)` function

```ts
import { z } from "zod";

export function register(api) {
  api.log.info("registering tools", { namespace: api.namespace });

  api.registerTool(
    `${api.namespace}.echo`,
    { description: "Round-trip primitive.", inputSchema: { msg: z.string() } },
    async (args) => ({
      content: [{ type: "text", text: JSON.stringify({ ok: true, result: args.msg ?? "" }) }],
    }),
  );
}

export default register; // either named OR default export works
```

The `api` argument exposes:

- `api.namespace` is your plugin's namespace string.
- `api.declaredCapabilities` is the array you set in the manifest.
- `api.registerTool(name, def, handler)` registers a tool.
  - `name` MUST start with `<namespace>.`. Anything else throws
    synchronously.
  - Your tools become callable together, when `register` returns or its
    promise resolves. If it throws, none of them are registered and the
    plugin is `load-error`. `await` any async setup inside `register`: a
    `registerTool` call made after it ends is ignored and logged, and
    `callTool` cannot reach your own tools until then.
  - `def.description`: what the tool does, surfaced in MCP
    `tools/list`.
  - `def.inputSchema` (optional): the arguments the tool accepts, in
    one of two forms. A zod raw shape (`{ msg: z.string() }`, a
    `Record<string, ZodTypeAny>`) is the form core browxai tools use. A
    JSON Schema object needs no `zod` import:
    `{ type: "object", properties: { msg: { type: "string" } }, required: ["msg"] }`.
    The JSON Schema form covers `string`, `number`, `integer`, `boolean`,
    `array` (with `items`), nested `object`, string `enum`, `description`,
    `minLength`/`maxLength` and `minimum`/`maximum`. Any other keyword
    accepts every value. Add `additionalProperties: true` to the top-level
    object to keep keys you did not list. Pass an empty object (or omit)
    for argless tools. The host validates every call against this schema,
    and keys the schema does not declare are dropped before your handler
    runs, so declare every argument the tool reads. That holds for every
    caller: an MCP client, `batch`, another plugin's `api.callTool` and
    the SDK all get the same refusal for arguments that do not match. If you import `zod`,
    use `zod@^4` (what the host ships) and list it under
    `peerDependencies` (`"zod": "^4.0.0"`) so you share the host's copy.
  - `handler(args)` returns the MCP envelope `{content:[...]}`.
    Handlers should produce `{ok:true,...}` or `{ok:false, error,...}`
    JSON in the first text item, which matches the convention every
    core tool uses.
- `api.callTool(targetName, args?)` calls another tool by name.
  Subject to call-graph enforcement (see below).
- `api.log.{info,warn,error}` is the plugin-scoped logger. Output is
  funnelled through the host's structured logger with `plugin=<name>`
  attached. Plugins MUST NOT write to stdout/stderr directly: stdout
  is the MCP wire.

## Namespace rule (why mandatory)

Every plugin tool is `<namespace>.<tool>`. The bare name without a
prefix is **rejected** at `registerTool` time, even if the suffix
would otherwise be unique. This rule:

- Prevents plugins from overriding or wrapping core browxai tools.
  The core surface lives in the implicit-root namespace, and a plugin
  trying to register `click` would fail.
- Makes it obvious from a tool name alone which plugin owns it
  (`figma.move_node` vs the core `click`).
- Lets the SDK's typed seam expose plugin tools under
  `client.plugins.<namespace>.<tool>` for autocomplete.

## Call-graph enforcement

When your plugin calls `api.callTool(target, args)`:

- If `target` is a core browxai tool: **allowed** (implicit-root,
  always accessible).
- If `target` is one of your OWN tools: **allowed**.
- If `target` is a tool owned by a plugin in your **transitively-
  resolved** `dependsOn` set is **allowed**.
- Otherwise: **rejected** with a structured error:

  ```json
  {
    "ok": false,
    "error": "plugin call-graph violation: <fromPlugin> tried to call <targetPlugin>.<tool> but did not declare <targetPlugin> in dependsOn",
    "code": "plugin-call-graph-violation",
    "fromPlugin": "<your plugin>",
    "targetPlugin": "<target>",
    "targetTool": "<full tool name>",
    "declaredDeps": [...],
    "hint": "Add { plugin, version } to dependsOn, reinstall, restart."
  }
  ```

This is the v1 inter-plugin composition contract. To call another
plugin's tools, declare it in your `package.json#browxai.dependsOn`
with a version range:

```json
"dependsOn": [
  { "plugin": "@browxai/plugin-example", "version": "^0.1.0" }
]
```

The dep graph is built at server start; cycles abort startup loudly.
A missing dep, or one whose installed version doesn't satisfy your
range, downgrades YOUR plugin to `disabled-by-dep-missing`. The
target plugin still loads.

## Capability declarations

If your plugin's tools need a capability beyond the default set
(`read`, `navigation`, `action`, `human`), declare it in
`capabilities`:

```json
"capabilities": ["secrets"]
```

At load time the runtime checks every declared capability is in the
server's active set. A mismatch disables your plugin with status
`disabled-by-capability-mismatch` and the reason surfaces on
`plugins_list`. The operator can fix by adding the capability to
`BROWX_CAPABILITIES` and restarting the server (a saved
`set_config({capabilities})` list can only narrow that set). Capabilities
are resolved ONCE at server start.

At dispatch time every tool you register goes through the host's
capability gate against every capability your plugin declared. A call
against the tool while any one of them is missing from the active set
returns the same structured `requiredCapability` shape core browxai
tools return, naming the first missing one.

The v1 plugin-runtime contract gates the WHOLE plugin against the
declared `capabilities` list. Fine-grained per-tool capability
declarations may come in a future minor version.

## Trust tiers

- `kalebtec`: published by Kalebtec under `@browxai/plugin-*` and
  installed from the registry under that exact name (no alias, git or
  tarball spec), with an integrity hash in `plugins-lock.json`.
  Reference plugins; same release/CI hygiene as browxai itself.
- `community`: every other registry, git or tarball install. Third-party
  packages are published as `browxai-plugin-*` or `@<org>/browxai-plugin-*`
  by convention, and the name does not change the tier.
- `local`: file-path-installed plugins. Used during plugin
  development (`browxai plugin install file:/abs/path/to/my-plugin`).

Trust is **advisory**: the runtime gates all three tiers identically
at capability + call-graph time. Surfaced on `plugins_list` so the
operator can audit.

## Running a local plugin

During development, install your plugin's working directory by file
path:

```sh
pnpm build                                          # inside my-plugin/
browxai plugin install file:./my-plugin             # a relative or an absolute path
browxai plugin list
browxai doctor                                      # plugins section: manifest, lock, drift
```

A relative path resolves from your shell's working directory. The CLI
reads the plugin's `name` from `<dir>/package.json` (`my-plugin` or
`@me/my-plugin`), then shells out to `pnpm add file:<absolute dir>` (or
`npm install`, when pnpm isn't on PATH) in the workspace's plugin install
dir (`<workspace>/plugins/`). It writes that name to `plugins.json`,
pins the content hash in `plugins-lock.json`, and tags the plugin's trust
tier as `local`. A directory with no `package.json`, or one without a
`name`, is refused before anything is installed. The package manager
runs with `--ignore-scripts`, so no `prepare` or `postinstall` script
builds the plugin for you: build it first, and point `register` at the
built file.

After a rebuild the files may no longer match the pinned hash. A `file:`
install still loads, with a warning, and `browxai plugin sync` pins the new build.

**Restart the browxai server** for the change to
take effect: plugin lifecycle is resolved-once-at-server-start. Then
call `plugins_list()` and look for `status: "loaded"`. Any other status
comes with a `statusReason`. `plugins_info({name})` adds the manifest
and each tool's input fields.

Local mode is the right shape for fast iteration: edit the plugin's
source, rebuild it (`pnpm build` inside the plugin's own dir),
restart the browxai server. There is **no hot reload**. The
restart is intentional, mirrors the capability lifecycle, and keeps
the per-plugin call-graph deterministic across requests.

## Publishing to npm

For Kalebtec plugins:

1. Land the plugin under `packages/plugins/<name>/` in the
   `kalebteccom/browxai` repo.
2. The release pipeline picks it up alongside the host package and
   publishes `@browxai/plugin-<name>` on npm under the
   official scope.

For community plugins:

1. Use the package name shape `browxai-plugin-<name>` or
   `@<org>/browxai-plugin-<name>`. Operators install by this name.
2. Ship a built `dist/` directory and a typed `schema.d.ts`
   describing your tools' arg/result shapes (see "SDK typing" below).
   Set `"type": "module"`, `"main": "dist/index.js"`,
   `"files": ["dist", "schema.d.ts", "LICENSE"]` and
   `"engines": {"node": ">=22"}`, as the example plugin does. Add the
   `browxai-plugin` keyword so people can find it.
3. Publish the same way you'd publish any npm package
   (`npm publish` / `pnpm publish`). Drop the example's
   `publishConfig.provenance` unless you publish from a CI provider npm
   supports for provenance.

`browxai plugin init` writes a package that already follows this shape,
apart from a `LICENSE` file and a `license` field, which you add. Once your
plugin is published, you can ask for a place on the
[community plugin list](./plugins-community.md), which also states what a
listed plugin has to disclose.

## Plugin lifecycle (resolved-once-at-server-start)

The plugin set is resolved exactly once, at server start. The
runtime reads `plugins.json` + each plugin's `package.json` field +
the resolved-config-store `plugins` array, validates the graph,
topo-sorts the load order, runs every plugin's `register(api)`
exactly once.

This means:

- **No hot reload.** Editing a plugin's source while the server is
  running has zero effect. Restart.
- **`set_config({plugins})` persists but doesn't apply** until the
  next restart, and a saved list can only name a subset of
  `BROWX_PLUGINS`. The `pluginsPendingRestart` flag on
  `get_config({scope:"resolved"})` flags the divergence.
- **Capability gating is server-startup-time, not per-call.** A
  plugin disabled at load time stays disabled until restart.
- **The call-graph is server-startup-time.** A plugin that didn't
  declare another in `dependsOn` cannot acquire that permission mid-
  session.

This contract matches browxai's capability lifecycle (same posture)
and gives operators a deterministic surface to reason about.

## SDK typing for plugin tools

Plugin tools surface on the SDK via the typed escape hatch
`client.callTool("<namespace>.<tool>", args)` AND, more ergonomically,
via the namespaced proxy `client.plugins.<namespace>.<tool>(args)`.

Plugins ship a TypeScript declaration overlay that consumers compose
into their SDK client type:

```ts
// In the plugin's `schema.d.ts`:
export interface ExamplePluginSchema {
  readonly example: {
    echo(args: { msg: string }): Promise<Record<string, unknown>>;
    add(args: { a: number; b: number }): Promise<Record<string, unknown>>;
    now(args?: Record<string, never>): Promise<Record<string, unknown>>;
  };
}
```

A plugin tool resolves to the tool's own result, the same as every other SDK call: the handler's one JSON text item, parsed. Type it as that object, not as a `{ content, data }` envelope.

```ts
// In the consumer's code:
import { createBrowxai, type BrowxaiClient } from "browxai";
import type { ExamplePluginSchema } from "@browxai/plugin-example/schema";

type Client = Omit<BrowxaiClient, "plugins"> & { readonly plugins: ExamplePluginSchema };

const client = (await createBrowxai({...})) as unknown as Client;
await client.plugins.example.echo({ msg: "hello" });
```

This gives the consumer full autocomplete + arg typing on every
plugin tool, while the runtime still rides the same dispatch path.

## Worked example

`packages/plugins/example/` in the browxai repo is the reference plugin
(`@browxai/plugin-example`). The runtime keystone test loads it end to
end. It has three tools (`example.echo`, `example.add`, `example.now`),
an empty `capabilities` array and an empty `dependsOn`. To start your own
plugin, `browxai plugin init` writes a smaller version of the same layout.

Files to copy, and what to change in each:

| File                | What it is                                       | Change                                                                                                                          |
| ------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`      | npm metadata plus the `browxai` manifest         | `name`, `version`, `description`, `repository`, `homepage`, `browxai.namespace`, `capabilities`. Delete `trust`, it is ignored. |
| `src/index.ts`      | `register(api)` and the handlers                 | Your tools. Keep `handlers` exported so tests can call them without a server.                                                   |
| `src/index.test.ts` | Vitest unit tests that call `handlers` directly  | Test your handlers. Run with `pnpm test` inside the plugin dir.                                                                 |
| `schema.d.ts`       | Typed SDK overlay (`client.plugins.<ns>.<tool>`) | Rename the interface and list your tools.                                                                                       |
| `tsconfig.json`     | Compiles `src/` to `dist/`, tests excluded       | Nothing. The `dist/` it writes is what `browxai.register` points at.                                                            |
| `LICENSE`           | MIT                                              | Your license.                                                                                                                   |

Build with `pnpm build` (`tsc -p tsconfig.json`), then install it with
the `file:` flow above. The example's `devDependencies` are `typescript`
and `vitest`. The comment in `tsconfig.json` about source maps refers to a package-contents
check this repo's CI runs, so you can ignore it elsewhere.

The example declares its arguments as JSON Schema objects, so the file
needs no `zod` import. `example.now` takes none and declares `{}`. A
tool that reads arguments has to declare them, as `example.echo` and
`example.add` do, or the host drops them before your handler runs.

## Real-world plugins

The example plugin is the toy / learning path. The three canvas-app
adapter plugins show how a real first-party plugin consumes the
runtime: declared capabilities, an `api.callTool("eval_js", …)` inner
loop, structured app-not-loaded errors, and the typed schema overlay.

- [`@browxai/plugin-figma`](../packages/plugins/figma/):
  selection / viewport / node mutate / rectangle create over Figma's
  page-side `figma.*` global.
- [`@browxai/plugin-tldraw`](../packages/plugins/tldraw/):
  shapes / viewport / create / delete / select over Tldraw's
  `window.editor` global.
- [`@browxai/plugin-excalidraw`](../packages/plugins/excalidraw/):
  scene state / viewport / add / delete / scroll over Excalidraw's
  `window.excalidrawAPI` global.

Each is small (one `register(api)`, five tool handlers, a unit-test
file, a README). They all share a common shape: declare `eval` + `canvas`
at the manifest level, route every tool through `api.callTool("eval_js",
{expr})`, parse the envelope back to a structured `{ok, …}` shape, and
return a clear `code:"<adapter>-not-loaded"` error when the host app
isn't on the page. That shape is the recommended pattern for any new
canvas-app adapter.

[`docs/plugins-first-party.md`](./plugins-first-party.md) is the
operator-facing reference for these plugins: every op with args,
return shape, and error codes, plus a usage walkthrough.

## Replay player panels

A player panel is a tab in the offline replay player that opens a
`.browx` archive (RFC 0007, phase 4). It is a different kind of
extension from the tool plugins above: it runs in the reviewer's
browser, inside the player's single HTML file, and never in the
browxai server. A panel is one manifest, a JSON object, with its
script and style embedded as text. The schema lives in
`src/replay/panel-manifest.ts`, and `parsePanelManifest(value)` checks
a parsed JSON value against it. It returns `{ ok: true, manifest }` or
`{ ok: false, errors }`, with one error line per problem, each starting
with the field path.

The player checks every manifest again when it loads one, and refuses
what does not pass. A refused panel never runs, shows a notice with
the reasons, and leaves the replay and the other panels alone.

### Fields

- **`manifestVersion`** (required): `1`. Any other value is refused,
  so a player never half-loads a panel written for a newer contract.
- **`id`** (required): 2 to 32 characters of `a-z`, `0-9` and `-`,
  starting with a letter. It becomes a CSS class and a data attribute
  in the player. `network`, `console`, `ws`, `coverage` and `element`
  are reserved for the built-in panels.
- **`title`** (required): the tab label, 1 to 40 characters on one
  line.
- **`version`** (required): the panel's own version, as
  `major.minor.patch`.
- **`description`** (optional): up to 280 characters.
- **`author`** (optional): a name or organisation, one line, up to 80
  characters, with no bidirectional or invisible control characters
  (the title and description are checked the same way). The confirmation the reviewer sees shows it, and nothing
  checks it.
- **`data`** (required): what the panel reads from the archive.
  - `eventTypes`: 1 to 32 event types such as `net/response`,
    `console/message` or `annotate/span`, each `source/name` and up to
    64 characters. A panel sees only the types it declares. A type the
    archive does not contain gives the panel an empty list.
  - `minTier`: the lowest capture tier the panel needs, one of
    `actions`, `replay` or `reexecutable`. DOM, network and WebSocket
    events are recorded from `replay` up, so declaring one of them
    with `minTier: "actions"` is refused. Response bodies need
    `reexecutable`. Over an archive captured below `minTier` the tab
    opens and says "Not captured at this tier", and the script does
    not run.
- **`extensionPoints`** (required): what the panel asks of the player,
  one or more of:
  - `list`: rows rendered from the declared events into the panel's
    own container.
  - `details`: a pane that shows the selected row in full.
  - `playhead-marker`: a mark on the row at the playhead. Turns on
    `api.onSeek`.
  - `seek-on-select`: a row carrying `data-t` moves the playhead when
    clicked. Turns on `api.seekTo`.
- **`entry`** (required): the panel's content, embedded as text.
  - `script`: the panel's JavaScript, up to 256 KiB of UTF-8.
  - `style` (optional): its CSS, up to 64 KiB of UTF-8.

Any other key, at any level, is an error.

`list` and `details` describe what the panel draws and the player does
not act on them. `playhead-marker` and `seek-on-select` are enforced:
a panel that did not declare one gets an error when it calls the
matching function, and a seek request it was not entitled to is
dropped.

### The script API

The script runs once, in a frame of its own, and calls the global
`registerPanel`. Only the first call counts.

```js
registerPanel({
  id: "response-times",
  title: "Responses",
  eventTypes: ["net/response"],
  mount(root, api) {
    // root: the element to draw into.
    // api.events(type, { from?, to? }): the declared events of one type,
    //   in time order. An undeclared type returns [].
    // api.duration: the length of the replay in milliseconds.
    // api.tier: the capture tier of the archive.
    // api.playhead(): the playhead now, in milliseconds.
    // api.onSeek(fn): call fn(t) on every seek (needs `playhead-marker`).
    // api.seekTo(t): move the playhead (needs `seek-on-select`).
  },
});
```

An event is `{ t, type, v, payload }`, on the same millisecond clock as
the player. `t` is the time since the recording started. A panel is a
function of the events and the playhead, so it renders from
`api.events` and updates from `api.onSeek`.

A throw in `mount` or in a seek handler, a script error and an
unhandled rejection all end the panel with a message in its own tab.
Nothing else in the player stops.

### Constraints

The player opens from disk with no server and no account. A panel
keeps that property:

- **No network access.** A URL with `http://`, `https://`, `ws://` or
  `wss://`, and a protocol-relative reference such as `"//host/x"` or
  `url(//host/x)`, is refused in every text field. The script may not
  call `fetch()`, `sendBeacon()` or `importScripts()`, construct
  `XMLHttpRequest`, `WebSocket`, `EventSource`, `RTCPeerConnection` or
  a `Worker`, or import a module. The style may not use `@import`, and
  `url()` takes only `data:` and `#fragment` values. The XML namespace
  names for SVG, XHTML, XLink and MathML are allowed, because
  `createElementNS` needs them and nothing fetches them.
- **Embedded content only.** There is no `src`, `href` or path field.
  The script and style are inlined into the player, so a closing
  `</script` or `</style` tag inside them is refused.
- **Masked data only.** A panel reads the event log the player already
  holds, which was masked at capture. The manifest has no field for
  secrets, files or capabilities, and the script may not call the
  browser's file pickers or file system entry points.
- **Size caps.** 256 KiB of script and 64 KiB of style per panel, at
  most 8 panels in one player, 1 MiB of script and style across all of
  them, and 1 MiB for a manifest file. The player parses every panel
  when the file opens, and one panel near the cap is already carrying
  a bundled framework.

### How the player holds a panel

The checks above match the plain spellings of a call. A script that
builds a name at runtime, such as `window["fe" + "tch"]`, passes them.
The layers that follow are what a panel runs under.

- **The reviewer says yes first.** A panel that is not part of browxai
  does not run when the player opens. The player shows a confirmation
  with the panel's title, author, version, the event types it reads and
  the capture tier it needs. It says that the panel runs in a sandbox
  with no network access and that the recorded data is passed to it all
  the same. Cancel has the focus. No frame exists for the panel and no
  event is sent to it until the reviewer picks Run. This applies to a
  panel embedded in the player file and to one dropped on it. The panels
  browxai ships (the Elements tab) are recognised by a fingerprint
  compiled into the player build, so a panel added to a built file
  cannot mark itself as one of them.
- **A frame of its own.** The player puts each panel in an `iframe`
  whose `sandbox` is `allow-scripts` and nothing else. The frame has
  an opaque origin, so it cannot read the player page, its storage or
  the artifact, and it cannot open a window or navigate the page.
- **A Content-Security-Policy made of hashes.** The policy allows the
  player's runtime script, the panel script and the stylesheets by
  their SHA-256 hash, and `data:` images, fonts and media. There is no
  nonce on the page, so a panel has nothing to copy onto a script it
  injects. `connect-src 'none'` stops `fetch`, XHR, WebSocket,
  EventSource and `sendBeacon`. There is no `unsafe-eval`, so `eval`,
  `new Function` and string timers throw. `default-src 'none'` blocks
  every other load. Inline `style` attributes are blocked by the same
  policy, so a panel sets styles through its stylesheet or through
  `element.style`.
- **Trusted Types.** Hash sources have one weakness a nonce does not:
  CSP3 lets a script with a matching `integrity` load from any URL, and
  the request leaves before the integrity check fails. A panel can read
  its own hashes from the policy, so it could put data in such a URL.
  The policy sets `require-trusted-types-for 'script'` and
  `trusted-types 'none'`, so in Chromium a string assigned to a script's
  `src`, to `innerHTML`, to `insertAdjacentHTML` or to `document.write`
  throws. It also sets `webrtc 'block'`, which not every engine enforces.
  A panel builds its view with DOM calls (`createElement`,
  `textContent`, `append`), never with strings of HTML.
- **A policy on the player page.** The page allows its own inline script
  and style, `data:` and `blob:` media, and no load from a host, and the
  panel's frame inherits that on top of its own policy. It also carries
  `frame-src about:; form-action 'none'`, so a navigation of the
  panel's frame to a remote, `data:` or `blob:` URL is refused and no
  request reaches the host. A frame cannot lock `location`, so this
  policy is what holds that route, and the player stops a panel whose
  frame loads a second time. The browser can still look up and connect
  to the host name before it refuses (see below). The runtime shuts the
  other routes: `window.open`, the Navigation API, form submission,
  `href`, `action`, `formaction` and `ping` on elements (a `#fragment`
  `href` is allowed) and creating a `meta` element.
- **Hardening in the frame.** In Chromium, Trusted Types is the
  primary control against building markup from strings. Before the panel
  script runs, the player's runtime adds guards that act as the fallback
  in an engine that does not enforce it. It sets these to throw: the
  `integrity` attribute on any element and `src` on a script, however
  they are written (property, `setAttribute`, `setAttributeNS`,
  `toggleAttribute`, attribute nodes and the attribute map); and exactly
  these routes from a string to markup: `innerHTML` and `outerHTML`
  setters, `insertAdjacentHTML`, `setHTMLUnsafe` and `setHTML`,
  `Document.parseHTMLUnsafe`, `Range.createContextualFragment`,
  `DOMParser.parseFromString`, `XSLTProcessor` output, `document.write`,
  `writeln` and `open`, and `document.execCommand`. A route outside that
  list is not covered. The runtime checks what `createElement`,
  `createElementNS`, `importNode`, `adoptNode`, `cloneNode` and range
  copies return, subtree included, and refuses a link, frame, object,
  embed or base element, a script with a `src` or any `integrity`, an
  inline event handler and a `srcdoc`. It strips the same from a
  template's content and watches every shadow root a panel attaches. If
  any of this fails, the frame stops and the panel script does not run.
  It also removes `RTCPeerConnection`, `webkitRTCPeerConnection`,
  `RTCDataChannel`, `WebTransport`, `EventSource`, `WebSocket`, `Worker`
  and `SharedWorker`, and replaces `navigator.sendBeacon` with a function
  that returns `false`. An element that still arrives through markup is
  removed after insertion, which a browser that acts on a `<link>` at
  insertion beats.
- **A message channel and nothing else.** The player sends the frame
  the events of the declared types, the duration, the tier and the
  playhead, once. The frame can ask the player to seek, if it declared
  `seek-on-select` and at a bounded rate, and report an error. The
  player accepts a message only from that panel's own frame, and a
  second artifact removes the first one's panels, frames and listeners.

What this does not stop. Three routes leave a page with no user action
and no Content-Security-Policy directive governing them:

- **WebRTC.** An `RTCPeerConnection` sends ICE and STUN requests to any
  host a script names.
- **Connection hints.** A `<link rel="preconnect">` or
  `<link rel="dns-prefetch">` starts a DNS lookup or a TCP connection to
  a host a script names.
- **Frame navigation attempts.** `location.href`, `location.replace` and
  any other navigation to a remote host are refused by `frame-src`, so
  no request, path or body reaches the host. The browser still does the
  DNS lookup and opens a TCP connection to the host name first, so a
  panel can leak a few bytes per attempt in a host name such as
  `http://<data>.attacker.example/`. `location` cannot be locked in a
  frame, so nothing in the player closes this.

The hardening above removes the plain routes to the first two and slows
a hostile panel down. It does not stop one: a script that finds a route nobody
listed, a new realm, or a bug in the browser's sandbox or policy gets
past it. A panel that runs can also read every event of the types it
declared. The control that holds is the confirmation, together with
opening panels only from sources you trust. A panel still never holds a
secret, because the log it reads was masked at capture.

### Adding a panel to the player

- **Drop a manifest.** Drop a `.json` file onto the player, or choose
  it in the file picker. It is checked, the player asks the reviewer,
  and an approved panel is added as a tab for that session. A refusal
  shows on the page with the file name and the reasons. A file over
  1 MiB is refused without being read.
- **Embed it in a build.** `scripts/build-replay-player.ts` assembles
  each directory under `examples/replay-panels/` (a `panel.json`
  holding every field except `entry`, a `panel.js` and an optional
  `panel.css`) into a manifest. `buildPlayerHtml({ extraPanels })`
  puts the panels in the player file, and `embedPanels(html, panels)`
  from `src/replay/panel-loader.ts` adds them to a player that is
  already built. A manifest that fails the schema stops the build. An
  embedded panel still asks the reviewer when the file opens.

`pnpm build:player` writes the player to `dist/player/` and each
example as a single manifest under `dist/player/panels/`, ready to
drop.

### Example panels

- **`element-targets`** (a tab named Elements, in every player, and the
  only panel that opens without the confirmation). Lists
  the page elements the agent acted on, from the `target` of each
  `action/call`. Rows already played are dimmed, the row at the
  playhead is marked, and a click seeks the replay and opens the
  target in a details pane.
- **`response-times`** (an example, not in the default player). Lists
  every response with its time on the replay clock, marks the rows
  already played, and seeks when a row is clicked. Its manifest:

```json
{
  "manifestVersion": 1,
  "id": "response-times",
  "title": "Responses",
  "version": "1.0.0",
  "description": "Every response on the timeline. Rows already played are dimmed, and a click seeks the replay.",
  "data": { "eventTypes": ["net/response"], "minTier": "replay" },
  "extensionPoints": ["list", "playhead-marker", "seek-on-select"],
  "entry": {
    "script": "registerPanel({ id: 'response-times', title: 'Responses', eventTypes: ['net/response'], mount(root, api) { const rows = api.events('net/response').map((e) => { const row = document.createElement('div'); row.className = 'response-row'; row.dataset.t = String(e.t); row.textContent = (e.t / 1000).toFixed(2) + ' s'; root.append(row); return row; }); api.onSeek((t) => rows.forEach((r) => r.toggleAttribute('data-past', Number(r.dataset.t) <= t))); } });",
    "style": ".response-row { font-variant-numeric: tabular-nums; } .response-row[data-past] { opacity: 0.6; }"
  }
}
```

The full sources, with a stylesheet and an empty state, are
`examples/replay-panels/response-times/` and
`examples/replay-panels/element-targets/`.
