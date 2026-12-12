# Docs-impact pass

Every behavior-change diff updates the matching docs in the same change.

## Checklist

For a diff that touches the public surface, confirm before pushing:

- [ ] `docs/tool-reference.md`: tool row updated (input/output shape, capability, defaults).
- [ ] `docs/threat-model.md`: capability row updated, and a new row for a new off-by-default capability.
- [ ] `docs/plugin-authoring.md`: only if the plugin manifest contract changed.
- [ ] `docs/plugins.md`: only if first-party plugin behaviour changed.
- [ ] Capability table in `AGENTS.md`: only if the capability lattice changed.
- [ ] `CHANGELOG.md`: entry under `## Unreleased ### Added` / `Changed` / `Fixed` / `Deprecated`.
- [ ] `docs/ai-context/architecture/capability-posture-map.md`: only if posture changed.

For a diff that bumps `playwright-core` (a Dependabot PR included):

- [ ] Every `npx playwright-core@X.Y.Z install ...` in `README.md`, `website/src/content/`, `docs/` and `harness/` is set to the new version, in the same PR. `scripts/check-playwright-pin.mjs` runs in the `examples` gate step and fails on any pin that differs from the version in `pnpm-lock.yaml`, so a bump PR stays red until the docs match. A newcomer who copies a stale pin downloads a browser build the installed package will not launch.
- [ ] `deploy/Dockerfile` keeps its Playwright base-image tag and its index digest aligned with the new version (`test/scripts/reference-deployment-smoke.test.ts` checks the tag against the pin, and the release smoke checks it against the published package).

For a diff that touches discipline (commit rules, daemon-restart, etc.):

- [ ] `AGENTS.md`: if the rule needs to apply across harnesses.
- [ ] `docs/ai-context/agent-process/<topic>.md`: the discipline note.

The `playwright-core` dependency in `package.json` is an exact version, not a range. A bump changes that version, the `deploy/Dockerfile` base-image tag and digest and every `playwright-core@<version>` pin in the docs and README together.

For a diff that touches an architectural boundary, meaning an engine seam, a
substrate port, the tool-registration host, the dependency layering or a budget:

- [ ] `docs/ai-context/architecture/fitness-functions.md`: if the diff adds a new
      fitness function, changes how one is run, or changes which law it enforces,
      the index row is updated in the same diff. A new seam with no fitness row is
      a seam with no guard, so the change is half-done.
- [ ] `docs/ai-context/architecture/architecture-principles.md` §4a: if the diff
      changes what a law guards or adds an enforcer, the law's enforcer column is
      updated.
- [ ] `docs/ai-context/agent-process/code-quality.md`: if the diff adds a
      guardrail, the "Architecture enforcement" table gains its row + command.

## When no docs update is required

State why in the PR description: e.g. "internal refactor, no surface change, no discipline change." Don't silently skip the pass.

## Why this matters

Stale public docs poison adopter integration. Stale agent-process docs poison the next agent's session. The docs-impact-auditor agent (see `.agents/skills/docs-impact-auditor.md`) runs at PR time as a backup.

A boundary change additionally hands off to `architecture-fitness-auditor`, which
checks that the fitness lane is green _and_ that a new seam carries its
`fitness-functions.md` row. Stale invariant indexes poison the next refactor the
way stale public docs poison adopter integration.

## Related

- [`code-quality.md`](code-quality.md)
- [`../architecture/documentation-contracts.md`](../architecture/documentation-contracts.md)
