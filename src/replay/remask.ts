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
import { maskPostDataEntries } from "./net-fields.js";
import type { Redactor } from "./redact.js";

const STREAM_BATCH_BYTES = 64 * 1024;
const FILE_CHUNK_BYTES = 64 * 1024;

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

function remaskLine(line: string, redact: Redactor): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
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
export function remaskEventLog(jsonl: Buffer, redact: Redactor): Buffer {
  if (!redact.hasSecrets || jsonl.byteLength === 0) return jsonl;
  const out: Buffer[] = [];
  const nl = Buffer.from("\n", "utf8");
  let offset = 0;
  // cap: offset advances strictly past each newline up to jsonl.byteLength.
  while (offset < jsonl.byteLength) {
    const end = jsonl.indexOf(0x0a, offset);
    const sliceEnd = end === -1 ? jsonl.byteLength : end;
    if (sliceEnd > offset) {
      const line = jsonl.subarray(offset, sliceEnd).toString("utf8");
      out.push(Buffer.from(remaskLine(line, redact), "utf8"), nl);
    }
    if (end === -1) break;
    offset = end + 1;
  }
  return out.length > 0 ? Buffer.concat(out) : Buffer.alloc(0);
}

function maskLineBuffer(lineBuf: Buffer, redact: Redactor): Buffer {
  return Buffer.from(`${remaskLine(lineBuf.toString("utf8"), redact)}\n`, "utf8");
}

function splitAndRemaskChunk(
  chunk: Buffer,
  carry: Buffer,
  redact: Redactor,
  batch: Buffer[],
): { carry: Buffer; addedBytes: number } {
  let rem = carry;
  let offset = 0;
  let addedBytes = 0;
  while (offset < chunk.byteLength) {
    const nl = chunk.indexOf(0x0a, offset);
    if (nl === -1) {
      const tail = chunk.subarray(offset);
      rem = rem.byteLength > 0 ? Buffer.concat([rem, tail]) : Buffer.from(tail);
      break;
    }
    const seg = chunk.subarray(offset, nl);
    const lineBuf = rem.byteLength > 0 ? Buffer.concat([rem, seg]) : seg;
    rem = Buffer.alloc(0);
    if (lineBuf.byteLength > 0) {
      const masked = maskLineBuffer(lineBuf, redact);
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
): AsyncGenerator<Buffer> {
  if (!redact?.hasSecrets) {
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
    const step = splitAndRemaskChunk(chunk, carry, redact, batch);
    carry = step.carry;
    batchBytes += step.addedBytes;
    if (batchBytes >= STREAM_BATCH_BYTES) {
      yield Buffer.concat(batch);
      batch = [];
      batchBytes = 0;
    }
  }
  if (carry.byteLength > 0) {
    batch.push(maskLineBuffer(carry, redact));
  }
  if (batch.length > 0) {
    yield Buffer.concat(batch);
  }
}

/** Stream-remask an on-disk JSONL file line-by-line, closing the file handle
 *  deterministically in `finally` before returning. */
export function remaskEventLogFile(filePath: string, redact?: Redactor): AsyncGenerator<Buffer> {
  return remaskEventLogStream(streamFileChunks(filePath), redact);
}
