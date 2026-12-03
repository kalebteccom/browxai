// Types for scripts/keystone-shard.mjs, for the TypeScript tests that import it.

/** test/keystone/shards.json: per-file seconds and one sorted file list per shard. */
export interface ShardMap {
  defaultSeconds: number;
  times: Record<string, number>;
  shards: string[][];
}

export const KEYSTONE_DIR: string;
export const SHARDS_FILE: string;
export const DEFAULT_SECONDS: number;
export function listKeystoneFiles(root?: string): string[];
export function fallbackShard(file: string, count: number): number;
export function assignShards(
  files: readonly string[],
  times: Readonly<Record<string, number>>,
  count: number,
  defaultSeconds?: number,
): string[][];
export function shardSums(
  shards: readonly (readonly string[])[],
  times: Readonly<Record<string, number>>,
  defaultSeconds?: number,
): number[];
export function checkShardMap(map: ShardMap, existing: readonly string[]): string[];
export function isStale(map: ShardMap): boolean;
export function shardFiles(map: ShardMap, existing: readonly string[], n: number): string[];
export function rebalance(
  timings: Readonly<Record<string, number>>,
  existing: readonly string[],
  count: number,
  defaultSeconds?: number,
): ShardMap;
export function readShardMap(root?: string): ShardMap;
