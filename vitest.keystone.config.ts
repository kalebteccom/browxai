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
    // Pin minWorkers alongside maxWorkers: in Vitest 2.1.x, omitting minWorkers
    // lets createForksPool default minThreads to max(numCpus - 1, 1), which
    // equals 1 on 1-2 vCPU CI runners but exceeds maxWorkers=1 on >= 3-core
    // hosts and makes Tinypool throw RangeError (minThreads > maxThreads).
    minWorkers: 1,
    maxWorkers: 1,
    // The skip reporter prints `keystone: N run, M skipped` and each skipped
    // file's reason after the default output.
    reporters: ["default", "./test/keystone/skip-reporter.ts"],
  },
});
