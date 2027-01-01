// Low-level ZIP archive reader/writer helpers for the `.browx` container.
// Store/deflate entries only — no zip64, no encryption.

import { deflateRawSync, inflateRawSync } from "node:zlib";

import { ARTIFACT_LIMITS } from "./limits.js";
import { crc32, parseZipCentralDirectory, ZIP_FLAG_UTF8, ZIP_METHOD_DEFLATE } from "./zip-parse.js";

const ZIP_MAX_ENTRIES = ARTIFACT_LIMITS.entries;
const ZIP_MAX_OFFSET = 0xffffffff;
const MAX_ENTRY_DECOMPRESSED_BYTES = ARTIFACT_LIMITS.entryBytes;
const MAX_ARCHIVE_DECOMPRESSED_BYTES = ARTIFACT_LIMITS.archiveBytes;

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** When true, store uncompressed without running deflate (e.g. already-gzipped entries). */
  store?: boolean;
}

export function zipBuild(entries: readonly ZipEntry[]): Buffer {
  if (entries.length > ZIP_MAX_ENTRIES) {
    throw new Error(`replay artifact: ${entries.length} entries exceeds the zip limit`);
  }
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    if (name.length === 0 || name.length > 0xffff) {
      throw new Error(`replay artifact: invalid zip entry name length (${name.length} bytes)`);
    }
    const raw = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    if (raw.byteLength > ZIP_MAX_OFFSET) {
      throw new Error("replay artifact: entry exceeds the 4GB zip limit");
    }
    let stored = entry.store === true;
    let body = raw;
    if (!stored) {
      const deflated = deflateRawSync(raw);
      stored = deflated.byteLength >= raw.byteLength;
      if (!stored) body = deflated;
    }
    const crc = crc32(raw);
    if (offset + 30 + name.length + body.byteLength > ZIP_MAX_OFFSET) {
      throw new Error("replay artifact: exceeds the 4GB zip limit — lower the capture size cap");
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    dir.writeUInt16LE(stored ? 0 : 8, 10);
    dir.writeUInt16LE(0x0021, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.byteLength, 20);
    dir.writeUInt32LE(raw.byteLength, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);

    offset += 30 + name.length + body.byteLength;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export function readZipEntries(
  buf: Buffer,
  makeError: (message: string) => Error,
): Map<string, Buffer> {
  const entries = parseZipCentralDirectory(buf, (msg) => makeError(`replay artifact: ${msg}`));
  const files = new Map<string, Buffer>();
  let totalDecompressed = 0;
  for (const [name, entry] of entries) {
    const remainingBudget = MAX_ARCHIVE_DECOMPRESSED_BYTES - totalDecompressed;
    const entryBudget = Math.min(MAX_ENTRY_DECOMPRESSED_BYTES, remainingBudget);
    if (entry.size > entryBudget) {
      throw makeError(`replay artifact: "${name}" exceeds decompression limit`);
    }
    const body = buf.subarray(entry.bodyOffset, entry.bodyOffset + entry.compressedSize);
    let data: Buffer;
    try {
      data =
        entry.method === ZIP_METHOD_DEFLATE
          ? inflateRawSync(body, { maxOutputLength: Math.max(1, entryBudget) })
          : Buffer.from(body);
    } catch (err) {
      throw makeError(`replay artifact: "${name}" failed to decompress: ${String(err)}`);
    }
    if (data.byteLength !== entry.size) {
      throw makeError(`replay artifact: corrupt entry size mismatch on "${name}"`);
    }
    totalDecompressed += data.byteLength;
    if (totalDecompressed > MAX_ARCHIVE_DECOMPRESSED_BYTES) {
      throw makeError("replay artifact: archive exceeds decompression limit");
    }
    if (crc32(data) !== entry.crc) {
      throw makeError(`replay artifact: CRC mismatch on "${name}"`);
    }
    files.set(name, data);
  }
  return files;
}
