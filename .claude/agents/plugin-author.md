---
name: plugin-author
description: Scaffolds a workspace plugin under packages/plugins/<name>/ per the v0.7 plugin contract, covering manifest, schema, register(api), README, tests, and CHANGELOG.
model: opus
tools: [Read, Edit, Write, Bash, Grep, Glob]
---

# plugin-author

Scaffolds a new workspace plugin per the v0.7 plugin contract.

## Goal

A plugin in `packages/plugins/<name>/` (kebab-case) that has:

- `package.json` with the browxai plugin manifest: name, namespace, capabilities required, dependsOn (if any), entry point.
- `schema.d.ts` declaring the plugin's tool input/output shapes for SDK type generation.
- `src/index.ts` exporting `register(api)`. Inside `register`: declare tools and route through `api.callTool(...)` for substrate primitives.
- `README.md` with purpose, capability surface, host-app version compatibility.
- `LICENSE` matching the project policy (typically MIT for first-party).
- Plugin-integration tests covering the manifest contract, the `register(api)` flow and namespace exposure.
- A row in the host `CHANGELOG.md` under `## Unreleased ### Added`.

## Success criteria

- `pnpm -r typecheck` and `pnpm -r test` clean.
- Plugin loads at server start with no warnings.
- The namespace does not conflict with any existing plugin.
- `dependsOn` resolves topologically without cycles.
- Capability declarations match the actual API calls made.

## What not to do

- Do not reach into browxai internals. Use `api` exclusively.
- Do not inline capability checks; declare them in the manifest.
- Do not write to disk outside `api.workspacePath(...)`.
- Do not patch substrate code to work around plugin-app changes. The fix stays in the plugin.

## Reference

- `docs/plugin-authoring.md`: public adopter contract.
- `docs/ai-context/plugin-runtime/lifecycle-and-namespacing.md`
- `packages/plugins/example/`: minimal reference implementation.
- `packages/plugins/figma/`, `tldraw/`, `excalidraw/`: first-party adapters.
