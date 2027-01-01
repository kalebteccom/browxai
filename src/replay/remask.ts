// The end-of-recording mask pass over `events.jsonl`.
//
// Each event is masked when it is captured, with the registry as it stands at
// that moment. A value registered later is not in the events captured before
// it: a page that renders an API token, which the agent then reads and
// registers, has the token in its DOM snapshot already. So before the archive
// is written the whole log is masked once more with the registry as it stands
// at `end()`.
//
// The pass processes the log one line at a time, either from a Buffer or as an
// async byte stream. It is a passthrough when the registry is empty, so a
// recording with no registered secret keeps its log byte for byte.

import { open as openFile } from "node:fs/promises";
import { AssetStore } from "./artifact.js";
import { maskPostDataEntries } from "./net-fields.js";
import type { Redactor } from "./redact.js";
import { stripProtoReviver } from "./zip-parse.js";

const STREAM_BATCH_BYTES = 64 * 1024;
const FILE_CHUNK_BYTES = 64 * 1024;

/** Maximum byte length buffered for a single JSONL line during streaming remask (128 MiB). */
export const MAX_REMASK_LINE_BYTES = 128 * 1024 * 1024;

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The base64 request body parts of a `net/request` event are opaque to the
 *  text mask, so they are decoded and masked again here. Changes `event` in
 *  place, which is the caller's own parsed copy of the line. */
function remaskRequestBodyParts(event: Rec, redact: Redactor): void {
  if (event.type !== "net/request" || !isRec(event.payload)) return;
  const request = event.payload.request;
  if (!isRec(request) || request.postDataEntries === undefined) return;
  const entries = maskPostDataEntries(request.postDataEntries, (text) => redact.mask(text));
  if (entries) request.postDataEntries = entries;
}

/** Re-mask UTF-8 text blobs in an AssetStore with late-registered secrets,
 *  returning the updated store and any old-to-new SHA-256 digest mappings. */
export function remaskAssetStore(
  assets: AssetStore,
  redact?: Redactor,
): { assets: AssetStore; digestRemap: ReadonlyMap<string, string> } {
  if (!redact?.hasSecrets || assets.distinct === 0) {
    return { assets, digestRemap: new Map() };
  }
  const out = new AssetStore();
  const digestRemap = new Map<string, string>();
  for (const [digest, blob] of assets.entries()) {
    const text = blob.toString("utf8");
    if (Buffer.from(text, "utf8").equals(blob)) {
      const masked = redact.mask(text);
      const nextDigest = out.add(Buffer.from(masked, "utf8"));
      if (nextDigest !== digest) digestRemap.set(digest, nextDigest);
    } else {
      out.add(blob);
    }
  }
  out.carryOverLimit(assets);
  return { assets: out, digestRemap };
}

function remapResponseBodyAsset(event: Rec, digestRemap?: ReadonlyMap<string, string>): void {
  if (!digestRemap || digestRemap.size === 0) return;
  if (event.type !== "net/response" || !isRec(event.payload)) return;
  const digest = event.payload.bodyAsset;
  if (typeof digest === "string") {
    const next = digestRemap.get(digest);
    if (next !== undefined) event.payload.bodyAsset = next;
  }
}

function remaskLine(
  line: string,
  redact: Redactor,
  digestRemap?: ReadonlyMap<string, string>,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line, stripProtoReviver);
  } catch {
    // Not JSON: mask it as plain text so the line is still covered.
    return redact.mask(line);
  }
  if (!isRec(parsed)) return redact.mask(line);
  // The body parts go first. The registry also matches a value's own base64,
  // which can sit whole inside the base64 of a body. Masking the event first
  // would write the alias into that base64 text and leave bytes that no longer
  // decode to the body.
  remaskRequestBodyParts(parsed, redact);
  remapResponseBodyAsset(parsed, digestRemap);
  return JSON.stringify(redact.mask(parsed));
}

function toBuffer(chunk: Uint8Array | string): Buffer {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  return Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Mask every event of a captured log with the registry as it stands now.
 * Scans line-by-line by newline byte offset so large logs never materialize a
 * single multi-hundred-MB UTF-8 string. Returns the input itself when the
 * registry holds no value.
 */
export function remaskEventLog(
  jsonl: Buffer,
  redact: Redactor,
  digestRemap?: ReadonlyMap<string, string>,
): Buffer {
  if ((!redact.hasSecrets && (!digestRemap || digestRemap.size === 0)) || jsonl.byteLength === 0) {
    return jsonl;
  }
  const out: Buffer[] = [];
  const nl = Buffer.from("\n", "utf8");
  let offset = 0;
  // cap: offset advances strictly past each newline up to jsonl.byteLength.
  while (offset < jsonl.byteLength) {
    const end = jsonl.indexOf(0x0a, offset);
    const sliceEnd = end === -1 ? jsonl.byteLength : end;
    if (sliceEnd > offset) {
      const line = jsonl.subarray(offset, sliceEnd).toString("utf8");
      out.push(Buffer.from(remaskLine(line, redact, digestRemap), "utf8"), nl);
    }
    if (end === -1) break;
    offset = end + 1;
  }
  return out.length > 0 ? Buffer.concat(out) : Buffer.alloc(0);
}

function maskLineBuffer(
  lineBuf: Buffer,
  redact: Redactor,
  digestRemap?: ReadonlyMap<string, string>,
): Buffer {
  return Buffer.from(`${remaskLine(lineBuf.toString("utf8"), redact, digestRemap)}\n`, "utf8");
}

function splitAndRemaskChunk(
  chunk: Buffer,
  carry: Buffer,
  redact: Redactor,
  batch: Buffer[],
  digestRemap?: ReadonlyMap<string, string>,
  maxLineBytes = MAX_REMASK_LINE_BYTES,
): { carry: Buffer; addedBytes: number } {
  let rem = carry;
  let offset = 0;
  let addedBytes = 0;
  while (offset < chunk.byteLength) {
    const nl = chunk.indexOf(0x0a, offset);
    if (nl === -1) {
      const tail = chunk.subarray(offset);
      if (rem.byteLength + tail.byteLength > maxLineBytes) {
        throw new Error(`remask: line exceeds maximum length (${maxLineBytes} bytes)`);
      }
      rem = rem.byteLength > 0 ? Buffer.concat([rem, tail]) : Buffer.from(tail);
      break;
    }
    const seg = chunk.subarray(offset, nl);
    if (rem.byteLength + seg.byteLength > maxLineBytes) {
      throw new Error(`remask: line exceeds maximum length (${maxLineBytes} bytes)`);
    }
    const lineBuf = rem.byteLength > 0 ? Buffer.concat([rem, seg]) : seg;
    rem = Buffer.alloc(0);
    if (lineBuf.byteLength > 0) {
      const masked = maskLineBuffer(lineBuf, redact, digestRemap);
      batch.push(masked);
      addedBytes += masked.byteLength;
    }
    offset = nl + 1;
  }
  return { carry: rem, addedBytes };
}

async function* streamFileChunks(
  filePath: string,
  chunkBytes = FILE_CHUNK_BYTES,
): AsyncGenerator<Buffer> {
  const fh = await openFile(filePath, "r");
  try {
    let buf = Buffer.allocUnsafe(chunkBytes);
    // cap: terminates when fh.read returns 0 bytes at EOF.
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      yield buf.subarray(0, bytesRead);
      buf = Buffer.allocUnsafe(chunkBytes);
    }
  } finally {
    await fh.close();
  }
}

/**
 * Stream-remask a JSONL byte stream line-by-line so large logs are never
 * buffered whole in memory. Passes chunks through unchanged when no secrets
 * are registered.
 */
export async function* remaskEventLogStream(
  source: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
  redact?: Redactor,
  digestRemap?: ReadonlyMap<string, string>,
  maxLineBytes = MAX_REMASK_LINE_BYTES,
): AsyncGenerator<Buffer> {
  if (!redact || (!redact.hasSecrets && (!digestRemap || digestRemap.size === 0))) {
    for await (const raw of source) {
      const buf = toBuffer(raw);
      if (buf.byteLength > 0) yield buf;
    }
    return;
  }

  let carry: Buffer = Buffer.alloc(0);
  let batch: Buffer[] = [];
  let batchBytes = 0;
  for await (const raw of source) {
    const chunk = toBuffer(raw);
    if (chunk.byteLength === 0) continue;
    const step = splitAndRemaskChunk(chunk, carry, redact, batch, digestRemap, maxLineBytes);
    carry = step.carry;
    batchBytes += step.addedBytes;
    if (batchBytes >= STREAM_BATCH_BYTES) {
      yield Buffer.concat(batch);
      batch = [];
      batchBytes = 0;
    }
  }
  if (carry.byteLength > 0) {
    batch.push(maskLineBuffer(carry, redact, digestRemap));
  }
  if (batch.length > 0) {
    yield Buffer.concat(batch);
  }
}

/** Stream-remask an on-disk JSONL file line-by-line, closing the file handle
 *  deterministically in `finally` before returning. */
export function remaskEventLogFile(
  filePath: string,
  redact?: Redactor,
  digestRemap?: ReadonlyMap<string, string>,
): AsyncGenerator<Buffer> {
  return remaskEventLogStream(streamFileChunks(filePath), redact, digestRemap);
}
