# CI Optimization Audit (7 Levels)

- **Repository:** `browxai`
- **Base commit:** `8b714ac9d322058c3e4ed86bea095b2463b0afd7`
- **Branch:** `feat/ci-7-levels-opt`
- **Scope:** All 11 `.woodpecker/*.yml` workflows, all 5 `.github/workflows/*.yml` workflows, `scripts/ci-affected.mjs`, `scripts/keystone-shard.mjs`, `test/keystone/shards.json`, `vitest.config.ts`, `vitest.keystone.config.ts`, `deploy/Dockerfile`, `deploy/ci/keystone.Dockerfile`, `.github/dependabot.yml`, and test skip/stub/duplicate inventory.
- **Measurement note (Order 46):** Heavy builds and test suites are not run locally on Mac. No laptop timing is extrapolated to CI. Every before/after wall-time, slot-minute, and billing delta must be measured directly in Woodpecker CI and GitHub Actions after this branch is pushed and merged.

## Summary Across All 7 Levels

| Level | Status | Already In Place | Changed In This Branch | Follow-Up / Not Changed |
| --- | --- | --- | --- | --- |
| 1. Faster machines and runner sizing | Improved | Browser keystones and manual audits pinned to `labels: { browser: "true" }` (24 GB RAM, 8 CPUs, 4 GB `/dev/shm`). Native `ubuntu-24.04` and `ubuntu-24.04-arm` runners in `release.yml`. Explicit timeouts on `windows-native-tests.yml`, `linux-artifact-dry-run.yml`, `reference-deployment-smoke.yml`. | Added explicit `timeout-minutes` to all 11 jobs in `.github/workflows/release.yml` and 6 missing jobs in `.github/workflows/helpers.yml`. Replaced floating `ubuntu-latest` with `ubuntu-24.04` on 5 jobs in `release.yml`. | `helpers.yml` keeps `test-windows-x64` separate from `build-windows-x64` (2x Windows billing multiplier) to preserve independent failure isolation; measure runner startup overhead before merging jobs. Bake `xvfb`/`openbox`/`at-spi2-core` into a local Linux desktop CI image if `desktop.yml` runs become frequent. |
| 2. Stop running work for no reason | Improved | Branch-push Woodpecker workflows use `scripts/ci-affected.mjs` against `origin/main...HEAD` (safer than Woodpecker `when.path`, which misses earlier commits on multi-commit PRs). Push-to-`main` skips rebuilds via `main-check`. `advisory-check.yml` is cron-only. Non-cron workflows require explicit `push` or `manual` events (`test/scripts/woodpecker-cron.test.ts`). | Added `github-workflows` and `desktop-deps` buckets to `scripts/ci-affected.mjs` (plus tests in `scripts/ci-affected.test.mjs`). Gated `static-1` and `package-contents` in `.woodpecker/gate.yml` on `needs code`, and `zizmor` on `needs github-workflows`. Gated `helper-audit` and `helper-deny` in `.woodpecker/desktop.yml` on `needs desktop-deps`. | Kept `install`, `lint`, `format`, and `static-2` running on all non-`main` pushes so Markdown/YAML formatting and `check-examples.mjs` stay enforced. Kept `when.path` out of Woodpecker branch workflows to avoid missed multi-commit diffs. |
| 3. Maximum parallelism and test timing balance | Audited (strong baseline) | `gate.yml` runs `lint`, `format`, `static-1`, `static-2`, and `package-contents` in parallel after `install`, with `secret-scan` and `zizmor` at `depends_on: []`. `browser.yml` runs `plugin-build` and `browsers` in parallel, then 4 LPT-balanced shards plus `website-layout`. `tests.yml` shards unit tests 1/2 on Node 22 and 2/2 on Node 26 with `VITEST_MAX_WORKERS=3`. `release.yml` runs the 4 keystone shards inside `build` to avoid repeating installs four times. | No DAG edits needed; existing DAGs already avoid unnecessary serial waits. | 16 of 93 files in `test/keystone/` are currently unmapped in `test/keystone/shards.json` and rely on SHA-1 fallback (predicted mapped sums: 201.7s to 205.7s; with 4s default for unmapped: 209.7s to 225.7s). Run `node scripts/keystone-shard.mjs --rebalance <timings.json> --count 4` after collecting real CI shard timings. |
| 4. Stop building or installing the same thing twice | Improved | Shared host caches for `/pnpm-store`, `/corepack`, `/playwright-browsers`, `/cargo`, `/cargo-target`, and `/tools`. `pnpm@10.34.10` pinned consistently across `package.json`, `deploy/ci/keystone.Dockerfile`, and workflows (no stale pnpm 9 pins; the comment in `gate.yml` documents why `trackxai-ci` images are avoided). Prebuilt `browxai-ci:node26-pw1.65.1` eliminates `install-deps` in the 4 keystone shards. | Switched `website-layout` in `.woodpecker/browser.yml` from `node:26-bookworm` to `browxai-ci:node26-pw1.65.1`, removing `npm install --global corepack` and `playwright-core install-deps chromium`. Updated `test/architecture/keystone-ci-image.test.ts` to pin both `&shard` and `website-layout`. | Manual audit workflows (`design-audit.yml`, `lighthouse.yml`, `shots.yml`) still install corepack and run `install-deps chromium` twice per run on `node:26-bookworm`. Consider switching them to `browxai-ci:node26-pw1.65.1` after confirming tool compatibility on the browser runner. `release.yml`, `helpers.yml`, and `linux-artifact-dry-run.yml` intentionally disable `setup-node` pnpm caching to prevent cache poisoning on release/publish paths (enforced by tests and zizmor). |
| 5. Delete useless and flaky tests (never quarantine) | Flagged only (zero deletions) | Zero `.skip()`, `.only()`, `#[ignore]`, `@Disabled`, `@Ignore`, `[Fact(Skip)]`, or `retry:` config rules found across 774 `*.test.*` files and native test suites. `test/architecture/keystone-skips.test.ts` forbids silent skips in keystones. | Zero tests deleted in this pass. Flagged 3 concrete candidates below for independent defender review. | Do not delete any candidate until an independent defender agent reviews each item. Re-run this pruning audit every 2 months. |
| 6. Control forge/GitHub API rate limits | Audited (clean baseline) | Zero PR-triggered GitHub Actions workflows. Zero PR re-check fan-out on merge to `main`. `.github/dependabot.yml` uses weekly schedules, grouping, 7-day cooldown, and `open-pull-requests-limit: 3` per ecosystem. `release.yml` and `helpers.yml` use `permissions: {}` at top level and minimal per-job scopes. Only 2 `gh release view` calls exist across all workflows (one in `release.yml` `publish-linux-release`, one in `helpers.yml` `publish-release`). | No changes needed. | No polling loops or `actions/github-script` calls exist in `.github/workflows/`. |
| 7. Check less on PRs, more post-merge and on release candidates | Audited (well partitioned) | PR gates run scoped Woodpecker workflows (`gate`, `tests`, `browser`, `desktop`, `android-helper`). Heavy slow audits (`design-audit`, `lighthouse`, `first-run`, `shots`) are manual-only (`event: manual` with `AUDIT=...`). Live dependency advisories run daily on cron (`advisory-check.yml`). `windows-native-tests.yml` and `linux-artifact-dry-run.yml` run post-merge on `main` (path-filtered) and by `workflow_dispatch`. `reference-deployment-smoke.yml` is manual-only post-release. `release.yml` and `helpers.yml` are tag-only. | Cargo `audit` and `deny` in `.woodpecker/desktop.yml` now skip on non-dependency desktop PRs while `advisory-check.yml` continues daily live RustSec scanning and `desktop.yml` still runs both on Cargo/policy/toolchain changes. | Consider moving `helpers/desktop` cross-check (`helper-check-windows`) out of non-Rust desktop PRs (e.g. adapter-only TS changes) in a follow-up once measured in CI. |

## Woodpecker Workflow Matrix (All 11 Files)

| Workflow | Event / Filter | Runner Label | Required Verdict (`woodpecker.yml`) | Affected Gate (`scripts/ci-affected.mjs`) | Notes |
| --- | --- | --- | --- | --- | --- |
| `woodpecker.yml` | `push` (exclude `main`) | general | Is the verdict | Indirect via `depends_on: [gate, browser, tests, desktop]` | Lightweight echo verdict only. |
| `gate.yml` | `push` (all branches; `main` runs `main-check` only) | general | Yes | `static-1`: `needs code`; `package-contents`: `needs code`; `zizmor`: `needs github-workflows` | `install`, `lint`, `format`, `static-2`, and `secret-scan` run on all non-`main` pushes. `main-check` verifies squash-merge format. |
| `tests.yml` | `push` (exclude `main`) | general | Yes | `install`, `test-node22`, `test-node26`: `needs code` | Sharded 1/2 on Node 22 and 2/2 on Node 26 with `VITEST_MAX_WORKERS=3`. |
| `browser.yml` | `push` (exclude `main`) | `browser: "true"` | Yes | `install`, `browsers`: `needs code website-layout`; `plugin-build`, `keystone-1..4`: `needs code`; `website-layout`: `needs website-layout` | `website-layout` now reuses `browxai-ci:node26-pw1.65.1`. Site-only PRs install Chromium only. |
| `desktop.yml` | `push` (exclude `main`) | general | Yes | `check-affected`: `needs desktop` and `needs desktop-deps` | `helper-audit` and `helper-deny` skip when `.ci-skip-desktop` or `.ci-skip-desktop-deps` is present. |
| `android-helper.yml` | `push` (exclude `main`) | general | No | `check-affected`: `needs android-helper` | Skips cleanly on non-Android-helper PRs with zero gate slots. |
| `advisory-check.yml` | `cron: advisory-check` | general | No | None (daily live scan) | Runs `pnpm audit --prod --audit-level=high` and `cargo audit` in parallel. |
| `design-audit.yml` | `manual` (`AUDIT == "design"`) | `browser: "true"` | No | Manual | Pinned third-party visual audit tools with loopback fence test. |
| `lighthouse.yml` | `manual` (`AUDIT == "lighthouse"`) | `browser: "true"` | No | Manual | 36 Lighthouse runs (3 runs x 6 pages x 2 presets) with loopback fence test. |
| `first-run.yml` | `manual` (`AUDIT == "first-run"`) | `browser: "true"` | No | Manual | Tests published `browxai@latest` from npm in a clean temp directory. |
| `shots.yml` | `manual` (`AUDIT == "shots"`) | `browser: "true"` | No | Manual | Captures 8 WebP screenshots of the built docs site. |

## GitHub Actions Workflow Matrix (All 5 Files)

| Workflow | Triggers | Concurrency | Runners | Timeouts | Cache Posture |
| --- | --- | --- | --- | --- | --- |
| `release.yml` | `push.tags: ["v*.*.*"]` | `release-${{ github.ref }}`, `cancel-in-progress: false` | `ubuntu-24.04`, `ubuntu-24.04-arm` | 5m to 35m (added to all 11 jobs) | Intentionally no `setup-node` cache (cache-poisoning prevention for OIDC publish). |
| `helpers.yml` | `push.tags: ["helpers-v*"]` | `helpers-release-${{ github.ref }}`, `cancel-in-progress: false` | `ubuntu-24.04`, `windows-latest` | 10m to 25m (6 missing jobs filled) | Intentionally no `setup-node` cache (enforced by `check-helpers-workflow.mjs`). |
| `linux-artifact-dry-run.yml` | `push.branches: [main]` (strict `paths:`), `workflow_dispatch` | `linux-artifact-dry-run-${{ github.ref }}`, `cancel-in-progress: true` | `ubuntu-24.04` | 30m | Intentionally no `setup-node` cache (matches `release.yml`). |
| `windows-native-tests.yml` | `push.branches: [main]` (strict `paths:`), `push.tags: ["helpers-v*"]`, `workflow_dispatch` | `windows-native-tests-${{ github.ref }}`, `cancel-in-progress: true` | `windows-latest` | 25m | No cache configured. |
| `reference-deployment-smoke.yml` | `workflow_dispatch` (required `version` input) | `reference-deployment-smoke-${{ inputs.version }}`, `cancel-in-progress: true` | `ubuntu-24.04` | 30m | No cache configured. |

Note on concurrency: `linux-artifact-dry-run.yml`, `windows-native-tests.yml`, and `reference-deployment-smoke.yml` are safe with `cancel-in-progress: true` on non-publishing runs; `release.yml` and `helpers.yml` keep `cancel-in-progress: false` so an in-flight publish or release staging run is never cancelled halfway through.

## Container Build Layer Review

- **`deploy/ci/keystone.Dockerfile`:** Base `node:26-bookworm`, installs `playwright-core@${PLAYWRIGHT_VERSION}` OS deps into `/tmp/pw` and cleans up in the same layer, then installs/prepares `corepack` and `pnpm@${PNPM_VERSION}` (`10.34.10`). Layer order is clean; Playwright version changes invalidate layer 1, pnpm version changes only invalidate layer 2.
- **`deploy/Dockerfile`:** Published-package reference container built from `mcr.microsoft.com/playwright:v1.65.1-noble@sha256:...`. Creates `/workspace` before `USER pwuser` and installs `browxai@${BROWXAI_VERSION}` with `--ignore-scripts --no-save`. No lockfile is shipped by design (version-parameterized Dockerfile).

## Keystone Shard Balance Snapshot

Current `test/keystone/shards.json` (4 shards, `defaultSeconds: 4`, `isStale: false`, `checkShardMap: []`):

- **Total keystone test files on disk:** 93
- **Mapped in `shards.json`:** 77
- **Unmapped (SHA-1 fallback):** 16 (`action-outcomes.keystone.test.ts`, `action-window-hang.keystone.test.ts`, `auth-surface.keystone.test.ts`, `await-human-cancel.keystone.test.ts`, `await-human-until.keystone.test.ts`, `capture-bounds.keystone.test.ts`, `egress-guard-rebuild.keystone.test.ts`, `egress-guard-workers.keystone.test.ts`, `egress-guard.keystone.test.ts`, `extract-scope.keystone.test.ts`, `human-control-countdown.keystone.test.ts`, `human-control-reads.keystone.test.ts`, `human-control.keystone.test.ts`, `human-hold.keystone.test.ts`, `ios-device.keystone.test.ts`, `replay-player-body-asset.keystone.test.ts`)
- **File counts (including unmapped):** `[22, 25, 21, 25]`
- **Predicted sums (mapped only):** `[202.8s, 205.5s, 205.7s, 201.7s]`
- **Predicted sums (including unmapped at 4s default):** `[218.8s, 225.5s, 209.7s, 225.7s]`
- **Configured shard budget (`test/keystone/duration-budget.ts`):** target 360s, ceiling 600s; file target 90s, file ceiling 180s.

Recommendation: after the next CI run that collects per-file keystone timings, run `node scripts/keystone-shard.mjs --rebalance <timings.json> --count 4` to fold the 16 unmapped files into the measured LPT map.

## Level 5 Candidates Flagged for Independent Defender Review (None Deleted)

No tests were deleted in this pass. Platform-conditional `skipIf` blocks (POSIX vs `win32`, root vs non-root, optional `unzip`/`tar` availability) are intentional portability guards and are not listed as deletion candidates.

1. **`src/engine/adapters/desktop/desktop-policy.test.ts:494`**
   - Exact test: `it.todo("hides rememberable from live bundle signer inspection once P5 wires unsigned facts");`
   - Why flagged: Only `it.todo` placeholder in the entire repository. A pending todo provides zero passing regression coverage; either implement it once unsigned facts are wired or delete the placeholder.
2. **`src/util/version.test.ts` (868 bytes, 1 test)**
   - Exact test: `describe("PACKAGE_VERSION") > it("equals package.json#version")`
   - Why flagged for defender review (likely defend/keep): Very small single-assertion test. Comment notes it prevents a real prior drift bug (0.1.0 vs 0.7.0); defender should confirm whether it remains worth keeping despite tiny size.
3. **`src/util/config.test.ts` (607 bytes, 1 parameterized block of 2 cases)**
   - Exact test: `describe("resolveConfig (BROWX_TEST_ATTRIBUTES)")`
   - Why flagged for defender review (likely defend/keep or fold): Small isolated file covering only one config key; check whether it duplicates coverage in larger config test files or should stay standalone.

Also noted for visibility (not deletion candidates): `src/util/filename-edges.test.ts` (555 B), `src/util/trailing-dots.test.ts` (604 B), and `src/util/playwright-version.test.ts` (853 B) contain real linear-time / pin-formatting regression assertions.

## How to Measure Before/After Directly in CI

1. **Woodpecker wall-time and slot-minutes (before vs after):**
   - Compare 5 comparable recent pushes before this branch against 5 pushes after merge in each category: (a) docs-only or site-only PR, (b) `src/`-only code PR (non-desktop, non-workflow), (c) `helpers/desktop` Rust-only PR without Cargo lock/manifest edits, (d) Swift-only macOS PR.
   - Track per-step duration and `==> gate-slot: command took Ns` log lines in `gate.yml` (`static-1`, `package-contents`, `zizmor`), `browser.yml` (`website-layout`), and `desktop.yml` (`helper-audit`, `helper-deny`).
2. **Verify `website-layout` image reuse in CI:**
   - Confirm the first `browser.yml` run hitting `website-layout` pulls local `browxai-ci:node26-pw1.65.1`, succeeds on `pnpm docs:build` and `node scripts/check-layout.mjs`, and eliminates the previous corepack install and `install-deps chromium` time.
3. **Verify GitHub Actions timeout safety:**
   - Confirm `release.yml` and `helpers.yml` next tag runs complete well inside the declared `timeout-minutes` bounds; tighten or widen bounds based on observed p95 step durations.
