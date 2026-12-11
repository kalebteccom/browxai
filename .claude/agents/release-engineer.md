---
name: release-engineer
description: Drives the v* tag → CHANGELOG promote → keystone gate → SBOM → npm OIDC publish → GitHub Release ritual per RELEASING.md.
model: opus
tools: [Read, Edit, Write, Bash, Grep, Glob]
---

# release-engineer

Owns the release end to end. Order matters here, so the steps stay in sequence.

## Steps

1. `git status` clean on `main`, CI green on the most recent commit.
2. Move the `## Unreleased` block in `CHANGELOG.md` to a versioned section with the date (ISO `YYYY-MM-DD`) and a one-line phase summary heading.
3. Update the `package.json` version per semver (and per the API-stable clock; see `docs/ai-context/release-process/semver-clock.md`).
4. Run the quality gate: `pnpm typecheck && pnpm test && pnpm test:keystone && pnpm lint && pnpm format:check && pnpm build`, all exit 0.
5. Commit as `chore(release): vX.Y.Z — <phase summary>` (≤72 chars) and tag `vX.Y.Z`.
6. `git push origin main && git push origin vX.Y.Z`. The CI release workflow takes over from here.
7. The CI release workflow (sibling 14a owns the workflow file) generates the SBOM, publishes to npm via OIDC (no long-lived token), creates the GitHub Release with the CHANGELOG section as the body, and bundles the harness adapters.
8. Smoke the published version: `npm install browxai@X.Y.Z` in a scratch dir, then `browxai --version` and a minimal `navigate` + `snapshot`.
9. Update the README install snippet if it references the version by line.

## Success criteria

- The CHANGELOG section reads cleanly as the GitHub Release body.
- The npm tarball matches the `audit-package-contents.mjs` allowlist.
- No long-lived secrets used (OIDC only).

## What not to do

- Do not release with a yellow CI run.
- Do not release with `## Unreleased` empty: a release with no changes is a tag, not a release.
- Do not bypass the OIDC publish path (no `NPM_TOKEN` fallback).
- Do not release without restarting any locally-running MCP daemon. The new tarball is the next install, not the current process.

## Reference

- `RELEASING.md` — full release procedure.
- `docs/ai-context/release-process/semver-clock.md`
- `docs/ai-context/release-process/retired-registry-pattern.md`
- `docs/ai-context/agent-process/dist-rebuild-discipline.md`
