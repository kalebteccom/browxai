// Browser-side reader for the `.browx` container. `../artifact.ts` is the Node
// writer/reader and leans on `node:zlib` + `node:crypto`; this is the same
// format read through Web APIs only (`DecompressionStream`, `crypto.subtle`,
// `TextDecoder`), so it runs from `file://` with no server and no bundled
// inflate library — and still runs under Node, which is what lets the unit
// tests drive it against an artifact `writeArtifact` actually produced.
//
// Everything past the central directory is streamed. A 200MB log is inflated,
// decoded and parsed in chunks with a yield between them, so the main thread
// keeps painting instead of freezing on one synchronous parse.

import { ARTIFACT_LIMITS } from "../limits.js";
import type { ReplayEvent, ReplayManifest } from "../schema.js";
import {
  parseJsonObject,
  parseZipCentralDirectory,
  SCREENSHOT_FILE_RE,
  stripProtoReviver,
  ZIP_METHOD_DEFLATE,
} from "../zip-parse.js";

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_ENTRY_INFLATE_BYTES = ARTIFACT_LIMITS.entryBytes;
const MAX_LOG_INFLATE_BYTES = ARTIFACT_LIMITS.archiveBytes;

/** Above this the log is streamed but not hashed: `crypto.subtle.digest` has no
 *  incremental form, so verifying would mean holding a second full copy of the
 *  decoded log. Comfortably above `DEFAULT_MAX_BYTES` in `../log.ts`, so an
 *  artifact browxai actually wrote is always verified. */
export const DIGEST_VERIFY_LIMIT = 96 * 1024 * 1024;

/** Work budget between yields. Long enough that the per-yield overhead is
 *  noise, short enough that a frame still lands. */
const SLICE_MS = 12;

/** Bounds for eager UTF-8 decoding of `assets/<sha256>` response bodies. */
export const MAX_DECODED_ASSETS = 512;
export const MAX_DECODED_ASSET_BYTES = 256 * 1024;
export const MAX_DECODED_ASSETS_TOTAL_BYTES = 8 * 1024 * 1024;

export class ArtifactOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactOpenError";
  }
}

export interface ZipEntryView {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  bodyOffset: number;
}

export type OpenPhase = "directory" | "manifest" | "events" | "verify" | "done";

export interface OpenProgress {
  phase: OpenPhase;
  /** Uncompressed event bytes decoded so far. */
  bytes: number;
  events: number;
}

export interface OpenArtifactOptions {
  onProgress?: (p: OpenProgress) => void;
  /** Overridable so a test can force the unhashed path without a 256MB fixture. */
  digestLimit?: number;
  /** Overridable bounds for decoding `assets/<sha256>` UTF-8 text entries. */
  maxAssetCount?: number;
  maxAssetBytes?: number;
  maxAssetsTotalBytes?: number;
}

export interface OpenedArtifact {
  manifest: ReplayManifest;
  events: ReplayEvent[];
  /** Lines that were not parseable JSON. Counted, never dropped silently. */
  malformed: number;
  /** `undefined` when the log was too large to hash, or the platform has no
   *  `crypto.subtle` (a `file://` page in a browser that is not a secure
   *  context). A player that cannot verify says so instead of implying it did. */
  digestVerified: boolean | undefined;
  screenshotCount: number;
  /** Bounded UTF-8 text map for `assets/<digest>` entries (for network bodyAsset fallback). */
  assets: ReadonlyMap<string, string>;
  asset(digest: string): Promise<Uint8Array | undefined>;
  screenshot(index: number): Promise<Uint8Array | undefined>;
  video(): Promise<Uint8Array | undefined>;
}

/** The central directory only. Entry bodies stay untouched on disk until
 *  something asks for them, so opening a 200MB artifact costs one directory
 *  walk, not 200MB of inflate. */
export function readCentralDirectory(bytes: Uint8Array): Map<string, ZipEntryView> {
  const parsed = parseZipCentralDirectory(bytes, (msg) => new ArtifactOpenError(msg));
  const entries = new Map<string, ZipEntryView>();
  for (const [name, entry] of parsed) {
    entries.set(name, {
      name: entry.name,
      method: entry.method,
      compressedSize: entry.compressedSize,
      size: entry.size,
      bodyOffset: entry.bodyOffset,
    });
  }
  return entries;
}

/** `DecompressionStream` is typed `BufferSource` in, `Uint8Array` out, which
 *  does not unify with a `ReadableStream<Uint8Array>` pipe. The cast is the
 *  whole disagreement: the values are already byte chunks. */
function decompress(
  stream: ReadableStream<Uint8Array>,
  format: "gzip" | "deflate-raw",
): ReadableStream<Uint8Array> {
  const pair = new DecompressionStream(format) as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >;
  return stream.pipeThrough(pair);
}

function chunkStream(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** Raw body bytes of one entry, inflated if the entry was deflated. */
export function entryStream(bytes: Uint8Array, entry: ZipEntryView): ReadableStream<Uint8Array> {
  const body = bytes.subarray(entry.bodyOffset, entry.bodyOffset + entry.compressedSize);
  const raw = chunkStream(body);
  return entry.method === ZIP_METHOD_DEFLATE ? decompress(raw, "deflate-raw") : raw;
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  maxBytes = MAX_ENTRY_INFLATE_BYTES,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ArtifactOpenError("archive entry exceeds maximum decompressed size");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export async function readEntry(
  bytes: Uint8Array,
  entries: Map<string, ZipEntryView>,
  name: string,
  maxBytes = MAX_ENTRY_INFLATE_BYTES,
): Promise<Uint8Array | undefined> {
  const entry = entries.get(name);
  if (!entry) return undefined;
  if (entry.size > maxBytes) {
    throw new ArtifactOpenError("archive entry exceeds maximum decompressed size");
  }
  const data = await drain(entryStream(bytes, entry), maxBytes);
  if (data.byteLength !== entry.size) {
    throw new ArtifactOpenError(`corrupt zip entry size mismatch for "${name}"`);
  }
  return data;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Reader-side forward compatibility (`../schema.ts`): every object line becomes
 *  an event whatever its `type`, and the record is spread through so unknown
 *  envelope AND payload fields survive. Mirrors `parseEventLog` in
 *  `../artifact.ts` — the two must agree or a log would read differently
 *  depending on which side opened it. */
export function parseEventLine(line: string): ReplayEvent | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line, stripProtoReviver);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  return {
    ...rec,
    t: typeof rec.t === "number" ? rec.t : 0,
    type: typeof rec.type === "string" ? rec.type : "unknown",
    v: typeof rec.v === "number" ? rec.v : 0,
    payload: rec.payload,
  };
}

interface ParsedLog {
  events: ReplayEvent[];
  malformed: number;
  bytes: number;
  digest: Uint8Array | undefined;
}

async function hashOf(parts: Uint8Array[], total: number): Promise<Uint8Array | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  const joined = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  return new Uint8Array(await subtle.digest("SHA-256", joined));
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * Stream `events.jsonl.gz` into parsed events, yielding to the UI between
 * slices. The whole point of this function: a synchronous `JSON.parse` per line
 * over a 200MB log locks the tab for minutes, and a reviewer decides the
 * artifact is broken long before it finishes.
 */
async function parseLog(
  stream: ReadableStream<Uint8Array>,
  digestLimit: number,
  onProgress: (p: OpenProgress) => void,
): Promise<ParsedLog> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const events: ReplayEvent[] = [];
  let rawParts: Uint8Array[] | undefined = [];
  let malformed = 0;
  let bytes = 0;
  let tail = "";
  let sliceStart = Date.now();

  const takeLines = async (text: string, last: boolean): Promise<void> => {
    tail += text;
    const lines = tail.split("\n");
    tail = last ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (line.trim() === "") continue;
      const event = parseEventLine(line);
      if (event) events.push(event);
      else malformed++;
      if (Date.now() - sliceStart >= SLICE_MS) {
        onProgress({ phase: "events", bytes, events: events.length });
        await yieldToUi();
        sliceStart = Date.now();
      }
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_LOG_INFLATE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ArtifactOpenError("events log exceeds maximum decompressed size");
    }
    if (rawParts && bytes > digestLimit) rawParts = undefined;
    rawParts?.push(value);
    await takeLines(decoder.decode(value, { stream: true }), false);
  }
  await takeLines(decoder.decode(), true);
  onProgress({ phase: "events", bytes, events: events.length });

  return {
    events,
    malformed,
    bytes,
    digest: rawParts ? await hashOf(rawParts, bytes) : undefined,
  };
}

function eventsEntry(entries: Map<string, ZipEntryView>): ZipEntryView {
  const gz = entries.get("events.jsonl.gz");
  if (gz) return gz;
  const plain = entries.get("events.jsonl");
  if (plain) return plain;
  if (entries.has("events.jsonl.zst")) {
    throw new ArtifactOpenError(
      "events.jsonl.zst is zstd-compressed, which this player cannot read. browxai writes events.jsonl.gz.",
    );
  }
  throw new ArtifactOpenError("the archive carries no events.jsonl");
}

function countScreenshots(entries: Map<string, ZipEntryView>): number {
  let highest = -1;
  for (const name of entries.keys()) {
    if (!name.startsWith("screenshots/")) continue;
    const match = SCREENSHOT_FILE_RE.exec(name.slice("screenshots/".length));
    if (match?.[1] === undefined) continue;
    const n = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(n) && n < entries.size) highest = Math.max(highest, n);
  }
  return highest + 1;
}

async function drainBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const parts: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          parts.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      parts.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return { bytes: out, truncated };
}

async function decodeTextAssets(
  bytes: Uint8Array,
  entries: Map<string, ZipEntryView>,
  opts: OpenArtifactOptions,
): Promise<Map<string, string>> {
  const maxCount = opts.maxAssetCount ?? MAX_DECODED_ASSETS;
  const maxPerAsset = opts.maxAssetBytes ?? MAX_DECODED_ASSET_BYTES;
  const maxTotal = opts.maxAssetsTotalBytes ?? MAX_DECODED_ASSETS_TOTAL_BYTES;
  const decoded = new Map<string, string>();
  let totalBytes = 0;

  for (const [name, entry] of entries) {
    if (!name.startsWith("assets/")) continue;
    const digest = name.slice("assets/".length);
    if (!digest) continue;
    if (decoded.size >= maxCount || totalBytes >= maxTotal) break;
    const budget = Math.min(maxPerAsset, maxTotal - totalBytes);
    if (budget <= 0) break;
    try {
      const { bytes: raw, truncated } = await drainBounded(entryStream(bytes, entry), budget);
      if (raw.includes(0)) continue;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw, { stream: truncated });
      totalBytes += raw.byteLength;
      decoded.set(digest, text);
    } catch {
      /* Skip binary, non-UTF-8, or corrupt assets without consuming text decode budget. */
    }
  }
  return decoded;
}

export async function openArtifact(
  bytes: Uint8Array,
  opts: OpenArtifactOptions = {},
): Promise<OpenedArtifact> {
  const onProgress = opts.onProgress ?? ((): void => undefined);
  onProgress({ phase: "directory", bytes: 0, events: 0 });
  const entries = readCentralDirectory(bytes);

  onProgress({ phase: "manifest", bytes: 0, events: 0 });
  const manifestRaw = await readEntry(bytes, entries, "manifest.json", MAX_MANIFEST_BYTES);
  if (!manifestRaw) throw new ArtifactOpenError("the archive carries no manifest.json");
  const manifest = parseJsonObject(
    new TextDecoder().decode(manifestRaw),
    (msg) => new ArtifactOpenError(msg),
    "manifest.json",
  ) as unknown as ReplayManifest;

  const logEntry = eventsEntry(entries);
  const rawLog = entryStream(bytes, logEntry);
  const logStream = logEntry.name.endsWith(".gz") ? decompress(rawLog, "gzip") : rawLog;
  const parsed = await parseLog(logStream, opts.digestLimit ?? DIGEST_VERIFY_LIMIT, onProgress);
  const assets = await decodeTextAssets(bytes, entries, opts);

  onProgress({ phase: "verify", bytes: parsed.bytes, events: parsed.events.length });
  const digestVerified = parsed.digest ? hex(parsed.digest) === manifest.eventsDigest : undefined;

  onProgress({ phase: "done", bytes: parsed.bytes, events: parsed.events.length });
  return {
    manifest,
    events: parsed.events,
    malformed: parsed.malformed,
    digestVerified,
    screenshotCount: countScreenshots(entries),
    assets,
    asset: (digest) => readEntry(bytes, entries, `assets/${digest}`),
    screenshot: (index) => readEntry(bytes, entries, `screenshots/${index}.webp`),
    video: () => readEntry(bytes, entries, "video.webm"),
  };
}
