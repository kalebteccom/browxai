// Keystone files that must not skip in CI. Every one runs against a Playwright
// Chromium on the browser shards, so a skip there means the browser or a build
// step went missing and the file proved nothing. The skip reporter
// (skip-reporter.ts) fails the run when any of them skipped a test and the CI
// environment variable is set.
//
// A file only belongs here if its sole skip is the Chromium engine gate. Files
// that skip for the host (an Android device, a Unix-only socket, real Chrome,
// the Linux desktop helper) stay out: those skip on the browser shards by design.
// Paths are relative to the repository root, the way vitest names a module. A
// file in another shard is not checked in this shard's run, so each shard
// checks the files of its own slice.

export const MUST_RUN_KEYSTONES: readonly string[] = [
  "test/keystone/action-row-evidence.keystone.test.ts",
  "test/keystone/attached-pool.keystone.test.ts",
  "test/keystone/auth-surface.keystone.test.ts",
  "test/keystone/await-human-until.keystone.test.ts",
  "test/keystone/byob-hold.keystone.test.ts",
  "test/keystone/caches-put-sw.keystone.test.ts",
  "test/keystone/capture-bounds.keystone.test.ts",
  "test/keystone/egress-guard-workers.keystone.test.ts",
  "test/keystone/egress-guard.keystone.test.ts",
  "test/keystone/human-control-countdown.keystone.test.ts",
  "test/keystone/human-control-reads.keystone.test.ts",
  "test/keystone/human-control.keystone.test.ts",
  "test/keystone/navigate-scheme.keystone.test.ts",
  "test/keystone/replay-dom.keystone.test.ts",
  "test/keystone/replay-player.keystone.test.ts",
  "test/keystone/secret-cut-masking.keystone.test.ts",
  "test/keystone/workers.keystone.test.ts",
];
