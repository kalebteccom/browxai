# `docs/ai-context/`: the agent-facing routing layer

This subtree is the agent-facing companion to the public `docs/` site. It is **not** published: the site sync takes an allowlist of `docs/*.md` files and this subtree is not on it. It lives in the repo so every harness gets the same context, and so the discipline stays version-controlled with the code it governs.

## Read this before touching the relevant area

- Moving a boundary, opening a world-touching surface, or working on a hot path → read `architecture/architecture-principles.md` (the Kalebtec doctrine, macro layer) alongside `agent-process/code-quality.md` (micro layer).
- Figuring out where new code goes, or what to call it → read `architecture/hexagonal-and-ddd.md` (the layer map, ubiquitous language, the where-does-it-go decision rule).
- Creating or splitting a file/module → read `architecture/module-and-file-size.md` (the one-reason-to-change size budget and its ratchet).
- Touching the browser-engine seam (session launch, `cdp()`, a new engine) → read `architecture/engine-adapters.md` (the `BrowserEngine` port + adapter contract).
- Changing anything a person sees (site, replay player, in-page control, macOS or Windows app, string catalogs) → read `ui-engineering.md`.
- Editing a tool handler → read `tool-registration/server-tool-registry.md` and `page-side-functions/`.
- Writing a test → read `testing/qa-patterns.md` and `testing/unit-vs-keystone.md`.
- Working on capabilities or any posture-broadening surface → read `architecture/capability-posture-map.md` and `secrets-and-egress/network-body-and-secrets.md`.
- Releasing or changing the surface → read `release-process/semver-clock.md` and `release-process/retired-registry-pattern.md`.
- Cutting a release → also read `release-process/engine-evidence.md` (refresh the engine evidence dates in the release PR).
- Authoring or maintaining a plugin → read `plugin-runtime/lifecycle-and-namespacing.md`.
- Touching recorder / replay / action-trace IR → read `recorder-and-replay/action-trace-contract.md`.

## Information architecture

| Subdir                 | Purpose                                                                                                                                                                                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-process/`       | Cross-cutting discipline: commits, dist-rebuild, docs-impact, code-quality (the f3-inspired big one).                                                                                                                                                                                     |
| `architecture/`        | Substrate-level architecture references: the Kalebtec architecture-principles doctrine, the hexagonal/DDD layer map + ubiquitous language, the module/file-size discipline, repo map deep dive, capability posture map, documentation contracts, the `BrowserEngine` engine-adapter seam. |
| `tool-registration/`   | How an MCP tool gets registered, gated, returned, and tested.                                                                                                                                                                                                                             |
| `page-side-functions/` | The real-function-literal discipline + the dom_export / element_export trap lesson.                                                                                                                                                                                                       |
| `recorder-and-replay/` | Action-trace IR, no-trace contract, replayability.                                                                                                                                                                                                                                        |
| `plugin-runtime/`      | Plugin runtime: lifecycle, namespacing, dependsOn, capability composition.                                                                                                                                                                                                                |
| `secrets-and-egress/`  | network-body capability, secrets masking chokepoint, egress order of composition.                                                                                                                                                                                                         |
| `testing/`             | Unit / plugin-integration / keystone layering; the QA patterns playbook.                                                                                                                                                                                                                  |
| `release-process/`     | Semver clock, retired-registry deprecation pattern, branch protection.                                                                                                                                                                                                                    |
| `adopter-reports/`     | Time-ordered field reports that drove surface changes.                                                                                                                                                                                                                                    |
| `investigations/`      | One-off investigations triggered by adopter or substrate friction.                                                                                                                                                                                                                        |
| `ui-engineering.md`    | UI engineering standard (U1–U6 rules, covered surfaces, and `check-design-rules.mjs` guard).                                                                                                                                                                                              |
| `windows-w2-design.md` | RFC 0028 Slice W2 design breakdown: Windows tray host, flyout, daemon supervisor, and approval prompt.                                                                                                                                                                                    |
| `windows-w3-design.md` | RFC 0028 Slice W3 design breakdown: Windows Companion Settings window, panes, sealed `daemon-settings.json` writes, and P8 Always Allow persistence.                                                                                                                                      |

## How this differs from the public `docs/` site

|                | `docs/` (public)                                                          | `docs/ai-context/` (agent-facing)                        |
| -------------- | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| Audience       | adopters integrating browxai                                              | agents and contributors working _on_ browxai             |
| Promise        | public API contract (tool names, ActionResult shape, capability defaults) | working discipline + design rationale + captured lessons |
| Published      | yes, via the Astro site in `website/` to Netlify                          | no, repo-only                                            |
| Versioned with | semver-frozen surface                                                     | code                                                     |
| Read when      | integrating, debugging adopter-side                                       | making changes here                                      |
