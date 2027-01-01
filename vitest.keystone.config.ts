import { defineConfig } from "vitest/config";

// Headless-CI keystone only — a real headless Chromium drives the actual MCP
// tool handlers end-to-end. Slow + heavyweight by nature, so it is isolated
// from the unit run and given generous timeouts. Single-threaded: it owns a
// browser + a fixture http server and asserts cross-session isolation.
export default defineConfig({
  test: {
    include: ["test/keystone/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    pool: "forks",
    maxWorkers: 1,
    // Files run one at a time. Inside a file only the cases marked
    // `it.concurrent` overlap, this many at once: they wait more than they compute.
    maxConcurrency: 4,
    // The skip reporter prints `keystone: N run, M skipped` and each skipped
    // file's reason after the default output.
    reporters: ["default", "./test/keystone/skip-reporter.ts"],
  },
});
