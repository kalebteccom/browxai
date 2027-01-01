// The pure parts of scripts/keystone-shard.mjs: the duration-balanced
// assignment, the sha256 fallback for a file the map does not name, and the map
// checks the architecture test runs against test/keystone/shards.json.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assignShards,
  checkShardMap,
  fallbackShard,
  isStale,
  rebalance,
  shardFiles,
  shardSums,
  type ShardMap,
} from "../../scripts/keystone-shard.mjs";

describe("assignShards", () => {
  it("puts the slowest file first on the emptiest shard, unlisted files at the default", () => {
    const times = { a: 10, b: 7, c: 6, d: 5 };
    const shards = assignShards(["e", "d", "c", "b", "a"], times, 2, 4);
    expect(shards).toEqual([
      ["a", "d"],
      ["b", "c", "e"],
    ]);
    expect(shardSums(shards, times, 4)).toEqual([15, 17]);
  });

  it("breaks equal times by name and equal sums toward the lower shard", () => {
    expect(assignShards(["z", "x", "y"], {}, 3, 4)).toEqual([["x"], ["y"], ["z"]]);
  });

  it("gives the same answer for any input order and ignores repeats", () => {
    const times = { a: 3, b: 3, c: 1 };
    expect(assignShards(["c", "b", "a", "a"], times, 2)).toEqual(
      assignShards(["a", "b", "c"], times, 2),
    );
  });

  it("leaves a shard empty when there are fewer files than shards", () => {
    expect(assignShards(["a"], {}, 3)).toEqual([["a"], [], []]);
  });
});

describe("fallbackShard", () => {
  it("is the sha256 of the repo path mod the count, 1-based", () => {
    const file = "new.keystone.test.ts";
    const hex = createHash("sha256").update(`test/keystone/${file}`).digest("hex");
    expect(fallbackShard(file, 4)).toBe((Number.parseInt(hex.slice(0, 8), 16) % 4) + 1);
    for (const count of [1, 2, 3, 4, 7]) {
      const n = fallbackShard(file, count);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(count);
    }
  });
});

describe("shardFiles", () => {
  const map: ShardMap = { defaultSeconds: 4, times: {}, shards: [["a"], ["b"]] };

  it("adds a file the map does not name to exactly its fallback shard", () => {
    const existing = ["a", "b", "new.keystone.test.ts"];
    const home = fallbackShard("new.keystone.test.ts", 2);
    expect(shardFiles(map, existing, home)).toContain("new.keystone.test.ts");
    expect(shardFiles(map, existing, 3 - home)).not.toContain("new.keystone.test.ts");
    const all = [...shardFiles(map, existing, 1), ...shardFiles(map, existing, 2)].sort();
    expect(all).toEqual(existing);
  });
});

describe("checkShardMap and isStale", () => {
  it("names a file mapped twice and a mapped file that is gone", () => {
    const map: ShardMap = { defaultSeconds: 4, times: {}, shards: [["a", "gone"], ["a"]] };
    expect(checkShardMap(map, ["a"])).toEqual([
      "gone: mapped to shard 1 but not on disk",
      "a: mapped twice (shard 1 and 2)",
    ]);
  });

  it("is stale when the lists differ from the assignment of the times", () => {
    const fresh: ShardMap = { defaultSeconds: 4, times: { a: 9 }, shards: [["a"], ["b", "c"]] };
    expect(isStale(fresh)).toBe(false);
    expect(isStale({ ...fresh, shards: [["b"], ["a", "c"]] })).toBe(true);
    expect(isStale({ ...fresh, times: { a: 1 } })).toBe(true);
  });
});

describe("rebalance", () => {
  it("strips the test/keystone/ prefix and keeps only the times of files on disk", () => {
    const map = rebalance({ "test/keystone/a": 9, b: 2, gone: 50 }, ["a", "b", "c"], 2, 4);
    expect(map).toEqual({ defaultSeconds: 4, times: { a: 9, b: 2 }, shards: [["a"], ["b", "c"]] });
    expect(isStale(map)).toBe(false);
  });
});
