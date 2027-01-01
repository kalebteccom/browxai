# Branch protection: required ruleset configuration

This document captures the GitHub branch-ruleset configuration that the
owner needs to apply to `main` in the GitHub UI. It is the source of truth
for what the release pipeline assumes. Every CI / OIDC trust property falls
over if branch protection lapses.

## Why a ruleset (not legacy branch protection)

Legacy branch protection can be bypassed via push-trigger workflows that
auto-approve from a PAT secret (`jeremylong/Bypassing-Required-Reviews`
PoC). Rulesets close that path: bypass is named-account-scoped and audited.

## `main` ruleset (required)

Status: partially applied. The ruleset named `main` exists and is `active`.
What is live, and what is deliberately still open, is recorded in "Applied vs
pending" at the end of this section, so read that before assuming a property
is enforced.

Apply at: GitHub repo → Settings → Rules → Rulesets → New ruleset → "main".

| Ruleset setting                          | Value                                                                                                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target branches                          | `main`                                                                                                                                                                       |
| Bypass list                              | empty: no admin bypass, no PAT bypass                                                                                                                                        |
| Restrict creations / updates / deletions | restrict deletions; restrict force pushes                                                                                                                                    |
| Require linear history                   | on (squash + merge only, so PRs never land a merge commit and blame stays clean)                                                                                             |
| Require signed commits                   | on                                                                                                                                                                           |
| Require a pull request before merging    | required approvals: 1; dismiss stale pull request approvals when new commits are pushed; require review from CODEOWNERS; require approval of the most recent reviewable push |
| Require status checks to pass            | the checks listed below, with "require branches to be up to date before merging" on                                                                                          |
| Allowed merge methods                    | squash only, which is what "require linear history" above implies                                                                                                            |

Live CI on `main` uses the single Woodpecker status check
`ci/woodpecker/push/woodpecker` (plus `CodeQL` once default setup is enabled).
The legacy GitHub Actions job names below are kept for reference only; do not
require a name that no active workflow produces, or every PR will be blocked.
Verify against a real run (`gh pr view <n> --json statusCheckRollup`) before
adding any check name.

- `ci/woodpecker/push/woodpecker` (active required check)
- `CodeQL` (add once default setup is enabled)

Legacy GitHub Actions check names (not currently required):

- `build (22)`: the declared `engines` floor
- `build (26)`: the current development version
- `keystone`
- `lint`
- `audit`
- `secret-scan`
- `zizmor`
- `package-contents`

### Applied vs pending

Live on `main` today:

| Property                                   | State               |
| ------------------------------------------ | ------------------- |
| Restrict deletions                         | enforced            |
| Restrict force pushes (`non_fast_forward`) | enforced            |
| Require linear history                     | enforced            |
| Require a PR before merging                | enforced            |
| Squash-only merges                         | enforced            |
| Bypass list                                | empty, as specified |

Read from the API on 2026-12-22, the ruleset requires one status check,
`ci/woodpecker/push/woodpecker`, with the branch up to date. The names listed
above are not required. It requires 0 approvals and no CODEOWNERS review. It is
the only ruleset: tags have none, so anyone with push access can create, move or
delete a `v*` or `helpers-v*` tag on any commit.

Two properties are deliberately still open, because each one can lock the
repo.

Required approvals of 1 plus review from CODEOWNERS: there are two admin
accounts, so this is satisfiable, but it makes every merge a two-account
operation. Turn it on once the second maintainer is a separate human rather
than a second account held by the same person. Until then it buys audit
trail, not review.

Required signed commits: nothing in the current history is verifiably signed.
Enable only alongside a signing key on every account that pushes, or the
first push after enabling is rejected with nothing to fall back on.

## Path-scoped ruleset (`.github/**`)

A second ruleset, scoped to `.github/**`, layered on top:

- Target paths: `.github/**`, `package.json`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, `.npmrc`, `.npmignore`, `LICENSE`, `SECURITY.md`,
  `THIRD_PARTY_NOTICES.md`, `tsconfig.json`, `tsconfig.build.json`,
  `eslint.config.js`, `.githooks/**`.
- Required reviewer: `@rowinbot` (matches `.github/CODEOWNERS`).
- The same status-check requirement as the `main` ruleset.

This is defense in depth versus a PR that silently amends CODEOWNERS. The
path-scoped ruleset still demands `@rowinbot` even if CODEOWNERS itself
gets temporarily mis-edited.

## GitHub Environment: `release`

Every job in `release.yml` that releases a package, signs provenance or writes to
a GitHub Release references `environment: release`, and so do `attest` and
`publish-release` in `helpers.yml`.

Live today (read from the API on 2026-12-22):

- Deployment refs: tags matching `v*.*.*`, and nothing else. No branch can
  deploy. A `helpers-v*` tag does not match either, so a helper release stops
  before it signs anything.
- Required reviewers: none. No person approves a release. The registry jobs start
  as soon as `build` and `reproducibility` pass.
- Administrators can bypass the environment's rules.
- Environment secrets: none. OIDC removes the need for `NPM_TOKEN`, and there
  is no scenario in which this environment should hold secrets.
- Wait timer: off.

So a token that can push a tag can release. `check-tag` in `release.yml` stops a
tag that is not on `main`, which catches a mistake. An attacker's commit can
remove the job, since the workflow that runs is the one at the tagged commit.

Still open, for the owner to set in GitHub:

- A required reviewer on `release`, with administrator bypass off. The approval
  has to need something a leaked token does not have. A reviewer on the same
  account as the token stops nothing.
- A tag ruleset on `v*` and `helpers-v*` that restricts creation, update and
  deletion.
- Immutable releases. The macOS zips are uploaded by hand after the Release
  exists, so check that step first.
- `helpers-v*.*.*` in the deployment refs, before the first helper release.

## npm trusted-publisher binding

Configured per-package on `npmjs.com` → package → Settings → Trusted
Publisher. Each `browxai` and `@browxai/plugin-*` record binds to:

- Provider: GitHub Actions
- Org / repo: `kalebteccom/browxai`
- Workflow filename: `release.yml` (exact match, case-sensitive)
- Environment: `release`

After the first successful OIDC publish, enable "Require 2FA and disallow
tokens" per-package. That makes phishable long-lived tokens impossible. From
that point forward, only OIDC plus interactive 2FA can publish.

## Org-level Actions policy (apply once per org)

Not applied to this repository on 2026-12-22: all actions are allowed and SHA
pinning is not required. The target is:

- Allowed actions: "Allow `actions/*` + `github/*` + selected actions", an
  explicit allowlist matching the SHA-pinned actions in `release.yml`.
- Require SHA-pinned actions: on (GitHub Aug 2025 changelog).
- Default workflow permissions: read-only on `GITHUB_TOKEN`.
- Fork PR workflows: require approval for all outside collaborators.
- Send write tokens / secrets to workflows from fork PRs: off.

## What we accept (gaps)

The reproducibility matrix is best-effort. The `release.yml`
`reproducibility` job builds dist/ on a second runner and diffs. If a
legitimate non-deterministic step surfaces during the v1.0 rollout, say a
timestamp embedded in a banner, the gap promotes to a `SECURITY.md`
aspiration entry and the gate stays where it is.

First-publish bootstrap is the other gap to track: `RELEASING.md` and
`AGENTS.md` forbid local `npm publish` / `pnpm publish`, and releases go
through OIDC trusted publishing in `release.yml`. For packages that do not yet
exist on npm, use npm's pending trusted-publisher flow (see
[`./public-flip-checklist.md`](./public-flip-checklist.md)) rather than storing or using long-lived tokens.
Verify that flow against the live npm UI before the first publish; subsequent
publishes are strictly OIDC-only.

See also:

- `.github/workflows/release.yml`
- `.github/CODEOWNERS`
- `.github/BOT_ALLOWLIST.md`
- `SECURITY.md`
- `RELEASING.md`
