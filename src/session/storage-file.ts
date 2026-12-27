// Bounded, prototype-safe reading and validation of storage-state files.
// Shared by `dump_storage_state` / `inject_storage_state` and named `auth_*` slots.

import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { openFromDisk } from "../util/at-rest.js";
import type { StorageStateBlob } from "./storage-types.js";

/** Maximum storage-state file size read into memory (32 MiB). */
export const MAX_STORAGE_STATE_BYTES = 32 * 1024 * 1024;

function stripProtoReviver(key: string, value: unknown): unknown {
  return key === "__proto__" ? undefined : value;
}

/** Read a regular file into memory up to `MAX_STORAGE_STATE_BYTES`.
 *  Uses a single open descriptor so type and size checks bind to the read. */
export function readBoundedStateFile(path: string, tool: string, noFollow = false): Buffer {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NONBLOCK ?? 0) |
    (noFollow ? (fsConstants.O_NOFOLLOW ?? 0) : 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (err) {
    if (noFollow && (err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`${tool}: refusing to read "${path}": it is a symbolic link`);
    }
    throw err;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${tool}: "${path}" is not a regular file`);
    if (info.size > MAX_STORAGE_STATE_BYTES) {
      throw new Error(`${tool}: "${path}" exceeds the ${MAX_STORAGE_STATE_BYTES}-byte limit`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    // cap: stops at MAX_STORAGE_STATE_BYTES or EOF.
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, MAX_STORAGE_STATE_BYTES + 1 - total));
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_STORAGE_STATE_BYTES) {
        throw new Error(`${tool}: "${path}" exceeds the ${MAX_STORAGE_STATE_BYTES}-byte limit`);
      }
      chunks.push(buf.subarray(0, n));
    }
    return Buffer.concat(chunks);
  } finally {
    closeSync(fd);
  }
}

/** Decrypt an optional at-rest envelope and parse JSON without `__proto__`. */
export function parseStateBytes(
  raw: Buffer,
  at: { purpose: string; label: string; remedy?: string },
  onBadJson: (detail: string) => Error,
): unknown {
  const { bytes, encrypted } = openFromDisk(raw, at.purpose, at.label, undefined, at.remedy);
  try {
    return JSON.parse(bytes.toString("utf8"), stripProtoReviver) as unknown;
  } catch (err) {
    if (encrypted) throw onBadJson("decrypted contents are not JSON");
    throw onBadJson(err instanceof Error ? err.message : String(err));
  }
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

/** Validate that a parsed JSON value has the `StorageStateBlob` shape. */
export function validateStorageStateShape(
  value: unknown,
  tool: string,
): asserts value is StorageStateBlob {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `${tool}: storage-state must be an object with \`cookies\` and \`origins\` arrays, the shape dump_storage_state writes`,
    );
  }
  const v = value as Record<string, unknown>;
  if (!isUnknownArray(v.cookies)) {
    throw new Error(`${tool}: storage-state.\`cookies\` must be an array`);
  }
  if (!isUnknownArray(v.origins)) {
    throw new Error(`${tool}: storage-state.\`origins\` must be an array`);
  }
  for (const c of v.cookies) {
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      throw new Error(`${tool}: storage-state.\`cookies\` entries must be objects`);
    }
  }
  for (const o of v.origins) {
    if (!o || typeof o !== "object" || Array.isArray(o)) {
      throw new Error(
        `${tool}: storage-state.\`origins\` entries must have string \`origin\` and array \`localStorage\``,
      );
    }
    const rec = o as Record<string, unknown>;
    if (typeof rec.origin !== "string" || !isUnknownArray(rec.localStorage)) {
      throw new Error(
        `${tool}: storage-state.\`origins\` entries must have string \`origin\` and array \`localStorage\``,
      );
    }
    for (const item of rec.localStorage) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(
          `${tool}: storage-state.\`origins[].localStorage\` entries must have string \`name\` and \`value\``,
        );
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.name !== "string" || typeof entry.value !== "string") {
        throw new Error(
          `${tool}: storage-state.\`origins[].localStorage\` entries must have string \`name\` and \`value\``,
        );
      }
    }
  }
}
