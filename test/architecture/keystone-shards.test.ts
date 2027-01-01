// test/keystone/shards.json assigns each keystone file to one CI shard by its
// measured time (scripts/keystone-shard.mjs). A file the map does not name still
// runs through the sha256 fallback, so a stale map costs balance, never coverage.
// This file fails when the map names a file that is gone or names a file twice,
// when the lists are not the assignment of the times kept beside them, and when
// the shard count differs from the keystone-N steps in .woodpecker/browser.yml,
// and when the release workflow runs a different set of shards.
//
// Regenerate: node scripts/keystone-shard.mjs --rebalance <timings.json>

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCachedFile } from "./_source-cache.js";
import {
  checkShardMap,
  isStale,
  listKeystoneFiles,
  readShardMap,
} from "../../scripts/keystone-shard.mjs";

const map = readShardMap();
const mapped = new Set(map.shards.flat());

describe("keystone shard map", () => {
  it("names only files on disk, each once", () => {
    expect(checkShardMap(map, listKeystoneFiles())).toEqual([]);
  });

  it("keeps times only for mapped files", () => {
    expect(Object.keys(map.times).filter((f) => !mapped.has(f))).toEqual([]);
  });

  it("is the assignment of its own times (rerun --rebalance when this fails)", () => {
    expect(isStale(map)).toBe(false);
  });

  it("has as many shards as browser.yml has keystone-N steps, and the steps pass that count", () => {
    const yml = readCachedFile(join(__dirname, "..", "..", ".woodpecker", "browser.yml"));
    const steps = [...yml.matchAll(/^\s*name: keystone-(\d+)$/gm)].map((m) => Number(m[1]));
    expect(steps).toEqual(map.shards.map((_, i) => i + 1));
    const counts = [...yml.matchAll(/^\s*- .*keystone-shard\.mjs .*--count (\d+)/gm)].map(
      (m) => m[1],
    );
    expect(counts).toEqual([String(map.shards.length)]);
  });

  it("runs every shard in the release workflow, with the same count", () => {
    const yml = readCachedFile(join(__dirname, "..", "..", ".github", "workflows", "release.yml"));
    const loop = /^\s*for shard in ([\d ]+); do$/m.exec(yml);
    expect(loop?.[1].split(" ").map(Number)).toEqual(map.shards.map((_, i) => i + 1));
    const counts = [...yml.matchAll(/keystone-shard\.mjs .*--count (\d+)/g)].map((m) => m[1]);
    expect(counts).toEqual([String(map.shards.length)]);
    expect(yml).not.toMatch(/BROWX_KEYSTONE_SHARD_(TARGET|CEILING)_S/);
  });
});
