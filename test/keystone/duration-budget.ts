// Time budgets for one keystone shard. The skip reporter (skip-reporter.ts)
// prints the slowest files of each shard run. With the CI environment variable
// set it checks each budget in two tiers:
//
//   target   a file or the shard total above it prints a
//            `keystone-over-target:` line and the run goes on
//   ceiling  a file or the shard total above it fails the run
//
// A file's time is its environment setup, prepare, setup files, collection and
// tests and hooks, as vitest reports them. The shard total is the sum of the
// file times of the shard.
//
// To change a budget for every run, edit the number here. To try another value
// on one run, set the matching BROWX_KEYSTONE_* variable below to a positive
// number of seconds; only the reporter reads them. A target above its ceiling
// fails the run.
//
// A file that is known to take longer than the file ceiling goes in
// KEYSTONE_SLOW_ALLOW with its path relative to the repository root and the
// reason it is slow. A listed file is exempt from the file ceiling, still
// prints its over-target line and still counts toward the shard total.

export const KEYSTONE_FILE_TARGET_S = 90;
export const KEYSTONE_FILE_CEILING_S = 180;
export const KEYSTONE_SHARD_TARGET_S = 360;
export const KEYSTONE_SHARD_CEILING_S = 600;

export const FILE_TARGET_ENV = "BROWX_KEYSTONE_FILE_TARGET_S";
export const FILE_CEILING_ENV = "BROWX_KEYSTONE_FILE_CEILING_S";
export const SHARD_TARGET_ENV = "BROWX_KEYSTONE_SHARD_TARGET_S";
export const SHARD_CEILING_ENV = "BROWX_KEYSTONE_SHARD_CEILING_S";

export const KEYSTONE_SLOW_ALLOW: Readonly<Record<string, string>> = {
  "test/keystone/replay-player.keystone.test.ts":
    "records a real capture, then opens the packed player in about 25 cases, and every no-leak case holds a 2 to 3 second window on the leak server so a late request is seen",
};
