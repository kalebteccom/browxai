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
import { sha256Bytes } from "../sha256.js";
import {
  crc32,
  parseJsonObject,
  parseZipCentralDirectory,
  SCREENSHOT_FILE_RE,
  SHA256_HEX_RE,
  stripProtoReviver,
} from "../zip-parse.js";
import {
  decodeTextAssets,
  decompress,
  drain,
  entryStream,
  hex,
  limitStreamBytes,
  MAX_DECODED_ASSET_BYTES,
  MAX_DECODED_ASSETS,
  MAX_DECODED_ASSETS_TOTAL_BYTES,
  sha256HexBytes,
} from "./artifact-assets.js";

export { entryStream, MAX_DECODED_ASSET_BYTES, MAX_DECODED_ASSETS, MAX_DECODED_ASSETS_TOTAL_BYTES };

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_ENTRY_INFLATE_BYTES = ARTIFACT_LIMITS.entryBytes;
const MAX_LOG_INFLATE_BYTES = ARTIFACT_LIMITS.entryBytes;
/** When `crypto.subtle` is absent (e.g. non-secure `file://`), fall back to
 *  pure-JS SHA-256 only up to this size to avoid freezing the main thread. */
const PURE_JS_HASH_LIMIT = 16 * 1024 * 1024;

/** Above this the log is streamed but not hashed: `crypto.subtle.digest` has no
 *  incremental form, so verifying would mean holding a second full copy of the
 *  decoded log. Comfortably above `DEFAULT_MAX_BYTES` in `../log.ts`, so an
 *  artifact browxai actually wrote is always verified. */
export const DIGEST_VERIFY_LIMIT = 96 * 1024 * 1024;

/** Work budget between yields. Long enough that the per-yield overhead is
 *  noise, short enough that a frame still lands. */
const SLICE_MS = 12;

export class ArtifactOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactOpenError";
  }
}

export interface ZipEntryView {
  name: string;
  method: number;
  crc?: number;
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
   *  `crypto.subtle` for a log above the pure-JS fallback cap. A player that
   *  cannot verify says so instead of implying it did. */
  digestVerified: boolean | undefined;
  /** Why `digestVerified` was left `undefined`, when applicable. */
  digestSkippedReason?: "too-large" | "no-crypto";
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
      crc: entry.crc,
      compressedSize: entry.compressedSize,
      size: entry.size,
      bodyOffset: entry.bodyOffset,
    });
  }
  return entries;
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
  const data = await drain(
    entryStream(bytes, entry),
    maxBytes,
    (msg) => new ArtifactOpenError(msg),
  );
  if (data.byteLength !== entry.size) {
    throw new ArtifactOpenError(`corrupt zip entry size mismatch for "${name}"`);
  }
  if (entry.crc !== undefined && crc32(data) !== entry.crc) {
    throw new ArtifactOpenError(`CRC mismatch on "${name}"`);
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
  digestSkippedReason?: "too-large" | "no-crypto";
}

async function hashOf(parts: Uint8Array[], total: number): Promise<Uint8Array> {
  const joined = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.byteLength;
  }
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    return new Uint8Array(await subtle.digest("SHA-256", joined));
  }
  return sha256Bytes(joined);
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
  const hasSubtle = Boolean(globalThis.crypto?.subtle);
  const effectiveDigestLimit = hasSubtle ? digestLimit : Math.min(digestLimit, PURE_JS_HASH_LIMIT);
  let rawParts: Uint8Array[] | undefined = [];
  let digestSkippedReason: "too-large" | "no-crypto" | undefined;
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
      if (event) {
        if (events.length >= ARTIFACT_LIMITS.maxEvents) {
          throw new ArtifactOpenError(
            `events log exceeds maximum event count (${ARTIFACT_LIMITS.maxEvents})`,
          );
        }
        events.push(event);
      } else {
        if (malformed >= ARTIFACT_LIMITS.maxEvents) {
          throw new ArtifactOpenError(
            `events log exceeds maximum malformed line count (${ARTIFACT_LIMITS.maxEvents})`,
          );
        }
        malformed++;
      }
      if (Date.now() - sliceStart >= SLICE_MS) {
        onProgress({ phase: "events", bytes, events: events.length });
        await yieldToUi();
        sliceStart = Date.now();
      }
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_LOG_INFLATE_BYTES) {
        throw new ArtifactOpenError("events log exceeds maximum decompressed size");
      }
      if (rawParts && bytes > effectiveDigestLimit) {
        rawParts = undefined;
        digestSkippedReason = hasSubtle || bytes > digestLimit ? "too-large" : "no-crypto";
      } else if (digestSkippedReason === "no-crypto" && bytes > digestLimit) {
        digestSkippedReason = "too-large";
      }
      rawParts?.push(value);
      await takeLines(decoder.decode(value, { stream: true }), false);
    }
    await takeLines(decoder.decode(), true);
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally {
    reader.releaseLock();
  }
  onProgress({ phase: "events", bytes, events: events.length });

  return {
    events,
    malformed,
    bytes,
    digest: rawParts ? await hashOf(rawParts, bytes) : undefined,
    ...(digestSkippedReason ? { digestSkippedReason } : {}),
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
  if (logEntry.size > ARTIFACT_LIMITS.entryBytes) {
    throw new ArtifactOpenError("events log exceeds maximum decompressed size");
  }
  const boundedRawLog = limitStreamBytes(
    entryStream(bytes, logEntry),
    Math.min(logEntry.size, ARTIFACT_LIMITS.entryBytes),
    (msg) => new ArtifactOpenError(msg),
    "events log",
  );
  const logStream = logEntry.name.endsWith(".gz")
    ? decompress(boundedRawLog, "gzip")
    : boundedRawLog;
  const parsed = await parseLog(logStream, opts.digestLimit ?? DIGEST_VERIFY_LIMIT, onProgress);
  const { decoded: assets, integrityFailed: assetIntegrityFailed } = await decodeTextAssets(
    bytes,
    entries,
    opts,
  );

  onProgress({ phase: "verify", bytes: parsed.bytes, events: parsed.events.length });
  const eventsDigestVerified = parsed.digest
    ? hex(parsed.digest) === manifest.eventsDigest
    : undefined;
  const digestVerified = assetIntegrityFailed ? false : eventsDigestVerified;

  onProgress({ phase: "done", bytes: parsed.bytes, events: parsed.events.length });
  return {
    manifest,
    events: parsed.events,
    malformed: parsed.malformed,
    digestVerified,
    ...(parsed.digestSkippedReason && digestVerified === undefined
      ? { digestSkippedReason: parsed.digestSkippedReason }
      : {}),
    screenshotCount: countScreenshots(entries),
    assets,
    asset: async (digest) => {
      const data = await readEntry(bytes, entries, `assets/${digest}`);
      if (data && SHA256_HEX_RE.test(digest)) {
        const actual = await sha256HexBytes(data);
        if (actual !== digest) {
          throw new ArtifactOpenError(`asset digest mismatch for "assets/${digest}"`);
        }
      }
      return data;
    },
    screenshot: (index) => readEntry(bytes, entries, `screenshots/${index}.webp`),
    video: () => readEntry(bytes, entries, "video.webm"),
  };
}
