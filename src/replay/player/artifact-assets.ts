// Pure Web/TS stream, incremental hashing (CRC-32 + SHA-256), and bounded
// `assets/<sha256>` decoding helpers for the browser-side `.browx` reader.
// Zero Node imports: bundled directly into the offline replay player.

import { createSha256, sha256Bytes, type IncrementalSha256 } from "../sha256.js";
import { crc32Finish, crc32Update, SHA256_HEX_RE, ZIP_METHOD_DEFLATE } from "../zip-parse.js";

export { crc32Finish, crc32Update, createSha256, type IncrementalSha256 };

/** Bounds for eager UTF-8 decoding of `assets/<sha256>` response bodies. */
export const MAX_DECODED_ASSETS = 512;
export const MAX_DECODED_ASSET_BYTES = 256 * 1024;
export const MAX_DECODED_ASSETS_TOTAL_BYTES = 8 * 1024 * 1024;

export interface ZipEntryViewLike {
  name: string;
  method: number;
  crc?: number;
  compressedSize: number;
  size: number;
  bodyOffset: number;
}

export interface AssetDecodeOptions {
  maxAssetCount?: number;
  maxAssetBytes?: number;
  maxAssetsTotalBytes?: number;
}

export function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256HexBytes(data: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    return hex(new Uint8Array(await subtle.digest("SHA-256", data.slice())));
  }
  return hex(sha256Bytes(data));
}

/** `DecompressionStream` is typed `BufferSource` in, `Uint8Array` out, which
 *  does not unify with a `ReadableStream<Uint8Array>` pipe. The cast is the
 *  whole disagreement: the values are already byte chunks. */
export function decompress(
  stream: ReadableStream<Uint8Array>,
  format: "gzip" | "deflate-raw",
): ReadableStream<Uint8Array> {
  const pair = new DecompressionStream(format) as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >;
  return stream.pipeThrough(pair);
}

export function chunkStream(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** Enforce an upper bound on bytes emitted by a stream before downstream decompression. */
export function limitStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  makeError: (message: string) => Error,
  label: string,
): ReadableStream<Uint8Array> {
  let total = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          controller.error(makeError(`${label} exceeds maximum decompressed size`));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** Raw body bytes of one entry, inflated if the entry was deflated. */
export function entryStream(
  bytes: Uint8Array,
  entry: ZipEntryViewLike,
): ReadableStream<Uint8Array> {
  const body = bytes.subarray(entry.bodyOffset, entry.bodyOffset + entry.compressedSize);
  const raw = chunkStream(body);
  return entry.method === ZIP_METHOD_DEFLATE ? decompress(raw, "deflate-raw") : raw;
}

export async function drain(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  makeError: (message: string) => Error,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw makeError("archive entry exceeds maximum decompressed size");
    }
    parts.push(value);
  }
  return concatChunks(parts, total);
}

function concatChunks(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export interface BoundedDrainResult {
  bytes: Uint8Array;
  truncated: boolean;
  totalBytes: number;
  exceededVerifyLimit: boolean;
  crc: number;
  sha256Hex?: string;
}

export async function drainBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  opts?: { verifyLimit?: number; computeSha256?: boolean },
): Promise<BoundedDrainResult> {
  const verifyLimit = opts?.verifyLimit;
  const verifyTruncated = verifyLimit !== undefined;
  const hasher = opts?.computeSha256 ? createSha256() : undefined;
  const parts: Uint8Array[] = [];
  let buffered = 0;
  let totalBytes = 0;
  let truncated = false;
  let exceededVerifyLimit = false;
  let crc = 0xffffffff;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      const nextTotal = totalBytes + value.byteLength;
      if (!verifyTruncated && nextTotal > maxBytes) {
        const remaining = maxBytes - buffered;
        if (remaining > 0) {
          parts.push(value.subarray(0, remaining));
          buffered += remaining;
        }
        totalBytes = nextTotal;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      if (verifyTruncated && nextTotal > verifyLimit) {
        totalBytes = nextTotal;
        truncated = true;
        exceededVerifyLimit = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      totalBytes = nextTotal;
      crc = crc32Update(crc, value);
      hasher?.update(value);
      const remaining = maxBytes - buffered;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          parts.push(value.subarray(0, remaining));
          buffered += remaining;
        }
        truncated = true;
      } else {
        parts.push(value);
        buffered += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return {
    bytes: concatChunks(parts, buffered),
    truncated,
    totalBytes,
    exceededVerifyLimit,
    crc: crc32Finish(crc),
    ...(hasher && !exceededVerifyLimit ? { sha256Hex: hasher.hex() } : {}),
  };
}

export async function decodeTextAssets(
  bytes: Uint8Array,
  entries: Map<string, ZipEntryViewLike>,
  opts: AssetDecodeOptions,
): Promise<{ decoded: Map<string, string>; integrityFailed: boolean }> {
  const maxCount = opts.maxAssetCount ?? MAX_DECODED_ASSETS;
  const maxPerAsset = opts.maxAssetBytes ?? MAX_DECODED_ASSET_BYTES;
  const maxTotal = opts.maxAssetsTotalBytes ?? MAX_DECODED_ASSETS_TOTAL_BYTES;
  const maxAttempted = Math.max(maxCount * 4, 2048);
  const maxInflated = maxTotal * 2;
  const decoded = new Map<string, string>();
  let totalBytes = 0;
  let attemptedAssets = 0;
  let inflatedBytes = 0;
  let integrityFailed = false;

  for (const [name, entry] of entries) {
    if (!name.startsWith("assets/")) continue;
    const digest = name.slice("assets/".length);
    if (!digest) continue;
    if (
      decoded.size >= maxCount ||
      totalBytes >= maxTotal ||
      attemptedAssets >= maxAttempted ||
      inflatedBytes >= maxInflated
    ) {
      break;
    }
    const verifyLimit = maxInflated - inflatedBytes;
    const budget = Math.min(maxPerAsset, maxTotal - totalBytes, verifyLimit);
    if (budget <= 0) break;
    const isContentAddressed = SHA256_HEX_RE.test(digest);
    attemptedAssets++;
    try {
      const result = await drainBounded(entryStream(bytes, entry), budget, {
        ...(isContentAddressed ? { verifyLimit, computeSha256: true } : {}),
      });
      inflatedBytes += result.totalBytes;
      if (result.totalBytes > entry.size) {
        integrityFailed = true;
        continue;
      }
      if (isContentAddressed && result.exceededVerifyLimit) {
        // Cannot finish verifying within maxInflated; never cache unverified content.
        continue;
      }
      if (!result.truncated || isContentAddressed) {
        if (
          result.totalBytes !== entry.size ||
          (entry.crc !== undefined && result.crc !== entry.crc)
        ) {
          integrityFailed = true;
          continue;
        }
        if (isContentAddressed && result.sha256Hex !== digest) {
          integrityFailed = true;
          continue;
        }
      }
      if (result.bytes.includes(0)) continue;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(result.bytes, {
        stream: result.truncated,
      });
      totalBytes += result.bytes.byteLength;
      decoded.set(digest, text);
    } catch {
      /* Skip binary, non-UTF-8, or corrupt assets without consuming text decode budget. */
    }
  }
  return { decoded, integrityFailed };
}
