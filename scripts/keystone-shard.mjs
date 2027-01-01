#!/usr/bin/env node
// Lists the keystone files of one CI shard, from the duration-balanced map in
// test/keystone/shards.json. No dependencies, no browser.
//
//   node scripts/keystone-shard.mjs <N> [--count C]
//       One path per line (test/keystone/<file>): the files the map gives
//       shard N, then each keystone file the map does not name whose sha256
//       falls on N (sha256 of the path mod C), so a new file always runs in
//       some shard before the map is regenerated. C must equal the number of
//       shards in the map. Exit 1 with a message on a bad argument, a mapped
//       file that is gone, or an empty list.
//
//   node scripts/keystone-shard.mjs --rebalance <timings.json> [--count C]
//       Rewrites the map from per-file seconds ({"<file>": seconds}, keys with
//       or without the test/keystone/ prefix) and prints the predicted
//       seconds per shard. A file without a time counts DEFAULT_SECONDS. C
//       defaults to the map's count.
//
// The map is the greedy longest-processing-time assignment of the times kept in
// it: slowest file first (ties by name), each to the shard with the smallest
// sum so far (ties to the lowest shard). test/architecture/keystone-shards.test.ts
// fails when the map names a file that is gone, names a file twice, or differs
// from that assignment.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const KEYSTONE_DIR = "test/keystone";
export const SHARDS_FILE = join(KEYSTONE_DIR, "shards.json");
export const DEFAULT_SECONDS = 4;

/** Keystone test files under test/keystone, relative to it, sorted. */
export function listKeystoneFiles(root = ROOT) {
  const base = join(root, KEYSTONE_DIR);
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".test.ts")) out.push(relative(base, full).split(sep).join("/"));
    }
  };
  walk(base);
  return out.sort();
}

/** The 1-based shard of a file the map does not name: sha256 of its repo path mod count. */
export function fallbackShard(file, count) {
  const hex = createHash("sha256").update(`${KEYSTONE_DIR}/${file}`).digest("hex");
  return (Number.parseInt(hex.slice(0, 8), 16) % count) + 1;
}

/** Greedy longest-processing-time assignment. Returns one sorted file list per shard. */
export function assignShards(files, times, count, defaultSeconds = DEFAULT_SECONDS) {
  const secs = (f) => (Object.hasOwn(times, f) ? times[f] : defaultSeconds);
  const order = [...new Set(files)].sort((a, b) => secs(b) - secs(a) || (a < b ? -1 : 1));
  const shards = Array.from({ length: count }, () => []);
  const loads = new Array(count).fill(0);
  for (const f of order) {
    let best = 0;
    for (let i = 1; i < count; i++) if (loads[i] < loads[best]) best = i;
    shards[best].push(f);
    loads[best] += secs(f);
  }
  return shards.map((s) => s.sort());
}

/** Predicted seconds per shard. */
export function shardSums(shards, times, defaultSeconds = DEFAULT_SECONDS) {
  return shards.map((s) =>
    s.reduce((sum, f) => sum + (Object.hasOwn(times, f) ? times[f] : defaultSeconds), 0),
  );
}

/** Mapping problems against the files on disk, one line each: a file mapped twice or gone. */
export function checkShardMap(map, existing) {
  const problems = [];
  const present = new Set(existing);
  const seen = new Map();
  map.shards.forEach((files, i) => {
    for (const f of files) {
      if (seen.has(f)) problems.push(`${f}: mapped twice (shard ${seen.get(f)} and ${i + 1})`);
      else seen.set(f, i + 1);
      if (!present.has(f)) problems.push(`${f}: mapped to shard ${i + 1} but not on disk`);
    }
  });
  return problems;
}

/** Whether the map differs from the assignment of its own times. */
export function isStale(map) {
  const files = map.shards.flat();
  const expected = assignShards(files, map.times, map.shards.length, map.defaultSeconds);
  return JSON.stringify(expected) !== JSON.stringify(map.shards);
}

/** The files of shard n (1-based): the mapped ones, then the unmapped ones that fall back to n. */
export function shardFiles(map, existing, n) {
  const count = map.shards.length;
  const mapped = new Set(map.shards.flat());
  const extra = existing.filter((f) => !mapped.has(f) && fallbackShard(f, count) === n);
  return [...map.shards[n - 1], ...extra];
}

/** The map for the files on disk from per-file seconds. */
export function rebalance(timings, existing, count, defaultSeconds = DEFAULT_SECONDS) {
  const present = new Set(existing);
  const times = {};
  for (const [k, v] of Object.entries(timings)) {
    const f = k.startsWith(`${KEYSTONE_DIR}/`) ? k.slice(KEYSTONE_DIR.length + 1) : k;
    if (present.has(f)) times[f] = v;
  }
  const sorted = Object.fromEntries(Object.entries(times).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    defaultSeconds,
    times: sorted,
    shards: assignShards(existing, sorted, count, defaultSeconds),
  };
}

export function readShardMap(root = ROOT) {
  return JSON.parse(readFileSync(join(root, SHARDS_FILE), "utf8"));
}

class ShardError extends Error {}

function fail(msg) {
  throw new ShardError(msg);
}

function main(argv) {
  const countAt = argv.indexOf("--count");
  const countArg = countAt < 0 ? undefined : argv[countAt + 1];
  const rest = countAt < 0 ? argv : argv.filter((_, i) => i !== countAt && i !== countAt + 1);
  const rebalancing = rest[0] === "--rebalance";
  // A rebalance may create the map; every other use needs it.
  let map;
  try {
    map = readShardMap();
  } catch (e) {
    if (!rebalancing) fail(`cannot read ${SHARDS_FILE}: ${e.message}`);
  }
  const count = countAt < 0 ? (map?.shards.length ?? 4) : Number(countArg);
  if (!Number.isInteger(count) || count < 1)
    fail(`--count must be a positive integer, got "${countArg}"`);
  const existing = listKeystoneFiles();

  if (rebalancing) {
    if (!rest[1]) fail("--rebalance needs a timings JSON file");
    const timings = JSON.parse(readFileSync(resolve(rest[1]), "utf8"));
    const next = rebalance(timings, existing, count);
    writeFileSync(join(ROOT, SHARDS_FILE), `${JSON.stringify(next, null, 2)}\n`);
    shardSums(next.shards, next.times, next.defaultSeconds).forEach((s, i) =>
      console.log(`shard ${i + 1}: ${next.shards[i].length} files, ${s.toFixed(1)}s`),
    );
    return;
  }

  if (count !== map.shards.length) {
    fail(
      `--count ${count} but ${SHARDS_FILE} has ${map.shards.length} shards; rebalance with --count ${count}`,
    );
  }
  const n = Number(rest[0]);
  if (rest.length !== 1 || !Number.isInteger(n) || n < 1 || n > count) {
    fail(`usage: keystone-shard.mjs <1..${count}> [--count ${count}]`);
  }
  const problems = checkShardMap(map, existing);
  if (problems.length > 0) fail(problems.join("\n"));
  const files = shardFiles(map, existing, n);
  if (files.length === 0) fail(`shard ${n} has no files`);
  for (const f of files) console.log(`${KEYSTONE_DIR}/${f}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    // Set the exit code and let Node flush stderr: process.exit can cut a pipe write short.
    process.stderr.write(`keystone-shard: ${e instanceof ShardError ? e.message : e.stack}\n`);
    process.exitCode = 1;
  }
}
