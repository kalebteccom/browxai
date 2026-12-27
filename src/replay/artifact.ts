// The `.browx` container (RFC 0007): a zip holding the manifest, the compressed
// event log, content-addressed assets, screenshots and an optional video.
//
// The zip reader/writer is hand-rolled because the alternative is a dependency
// for ~120 lines of stable, 30-year-old format. Store/deflate entries only, no
// zip64, no encryption — everything a `.browx` needs and nothing else.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createGzip, deflateRawSync, gunzipSync, inflateRawSync, type Gzip } from "node:zlib";

import { resolveWorkspaceReadPath, resolveWorkspaceWritePath } from "../util/workspace.js";
import { PRIVATE_FILE_MODE, tightenMode } from "../util/private-write.js";
import { capEventLines, type EventCapResult } from "./event-cap.js";
import { ARTIFACT_LIMITS, type ArtifactLimits } from "./limits.js";
import { limitsOf, withCut } from "./write-limits.js";
import { REPLAY_ARTIFACT_EXT, type ReplayEvent, type ReplayManifest } from "./schema.js";
import {
  parseJsonObject,
  parseZipCentralDirectory,
  SCREENSHOT_FILE_RE,
  stripProtoReviver,
  ZIP_FLAG_UTF8,
  ZIP_METHOD_DEFLATE,
} from "./zip-parse.js";

const TOOL = "replay_artifact";

export const MANIFEST_ENTRY = "manifest.json";
export const EVENTS_ENTRY = "events.jsonl.gz";
export const ASSET_PREFIX = "assets/";
export const SCREENSHOT_PREFIX = "screenshots/";
export const VIDEO_ENTRY = "video.webm";

const ZIP_MAX_ENTRIES = ARTIFACT_LIMITS.entries;
/** Room kept under the archive limit for the manifest. */
const MANIFEST_RESERVE_BYTES = 1024 * 1024;
const ZIP_MAX_OFFSET = 0xffffffff;

export class ArtifactIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactIntegrityError";
  }
}

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Content-addressed, deduplicating asset store. An SPA reloads the same bundle
 *  on every navigation; storing by hash is the difference between a 40MB
 *  artifact and a 400MB one. */
export class AssetStore {
  private readonly blobs = new Map<string, Buffer>();
  private addCount = 0;
  private rawBytes = 0;

  add(data: Uint8Array | string): string {
    const view = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const digest = sha256(view);
    this.addCount++;
    this.rawBytes += view.byteLength;
    if (!this.blobs.has(digest)) this.blobs.set(digest, Buffer.from(view));
    return digest;
  }

  get(digest: string): Buffer | undefined {
    return this.blobs.get(digest);
  }

  entries(): IterableIterator<[string, Buffer]> {
    return this.blobs.entries();
  }

  /** Assets actually stored, after dedup. */
  get distinct(): number {
    return this.blobs.size;
  }

  /** Calls to `add`, including the ones that hit an existing hash. */
  get added(): number {
    return this.addCount;
  }

  get storedBytes(): number {
    let total = 0;
    for (const blob of this.blobs.values()) total += blob.byteLength;
    return total;
  }

  get savedBytes(): number {
    return this.rawBytes - this.storedBytes;
  }
}

export type ReplayEventsInput = Uint8Array | string | AsyncIterable<Uint8Array | string>;

export interface WriteArtifactInput {
  workspaceRoot: string;
  /** Workspace-relative path. `.browx` is appended when missing. */
  path: string;
  /** `eventsDigest` is computed from `events`, so it is not an input. */
  manifest: Omit<ReplayManifest, "eventsDigest">;
  /** Raw `events.jsonl` bytes or async byte stream, before compression. */
  events: ReplayEventsInput;
  assets?: AssetStore;
  screenshots?: readonly Uint8Array[];
  video?: Uint8Array;
  /** Lower limits than the reader's, for tests. They cannot be raised. */
  limits?: Partial<ArtifactLimits>;
}

export interface WriteArtifactResult {
  path: string;
  bytes: number;
  entries: number;
  eventsDigest: string;
  truncated?: ReplayManifest["truncated"];
  dropped?: ReplayManifest["dropped"];
}

export interface ReplayArtifact {
  manifest: ReplayManifest;
  events: ReplayEvent[];
  /** Lines that were not parseable JSON, kept verbatim so nothing is lost. */
  malformed: string[];
  assets: Map<string, Uint8Array>;
  screenshots: Uint8Array[];
  video?: Uint8Array;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** When true, store uncompressed without running deflate (e.g. already-gzipped entries). */
  store?: boolean;
}

function isAsyncIterable(v: ReplayEventsInput): v is AsyncIterable<Uint8Array | string> {
  return typeof v === "object" && v !== null && Symbol.asyncIterator in v;
}

function toEventBuffer(chunk: Uint8Array | string): Buffer {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  return Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

async function writeGzipChunk(gz: Gzip, chunk: Buffer): Promise<void> {
  if (gz.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      gz.off("error", onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      gz.off("drain", onDrain);
      reject(err);
    };
    gz.once("drain", onDrain);
    gz.once("error", onErr);
  });
}

async function* eventBuffers(input: ReplayEventsInput): AsyncGenerator<Buffer> {
  if (!isAsyncIterable(input)) yield toEventBuffer(input);
  else for await (const raw of input) yield toEventBuffer(raw);
}

async function compressAndHashEvents(
  input: ReplayEventsInput,
  maxBytes: number,
  cut: EventCapResult,
): Promise<{ compressed: Buffer; eventsDigest: string }> {
  const hash = createHash("sha256");
  const gz = createGzip({ level: 9 });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    gz.on("data", (c: Buffer) => chunks.push(c));
    gz.once("end", () => resolve(Buffer.concat(chunks)));
    gz.once("error", reject);
  });
  try {
    for await (const buf of capEventLines(eventBuffers(input), maxBytes, cut)) {
      hash.update(buf);
      await writeGzipChunk(gz, buf);
    }
    gz.end();
  } catch (err) {
    gz.destroy(err instanceof Error ? err : new Error(String(err)));
    await done.catch(() => undefined);
    throw err;
  }
  const compressed = await done;
  return { compressed, eventsDigest: hash.digest("hex") };
}

/** The asset, screenshot and video entries that fit the limits, and a count of
 *  each kind that did not. */
function fittingEntries(
  input: WriteArtifactInput,
  limits: ArtifactLimits,
  usedBytes: number,
): { entries: ZipEntry[]; dropped: NonNullable<ReplayManifest["dropped"]> } {
  const entries: ZipEntry[] = [];
  const dropped = { assets: 0, screenshots: 0, video: 0 };
  let total = usedBytes;
  const add = (kind: keyof typeof dropped, name: string, data: Uint8Array): void => {
    const fits =
      data.byteLength <= limits.entryBytes &&
      total + data.byteLength <= limits.archiveBytes &&
      // The manifest and the event log take two of the entries.
      entries.length + 2 < limits.entries;
    if (!fits) {
      dropped[kind]++;
      return;
    }
    total += data.byteLength;
    entries.push({ name, data });
  };
  for (const [digest, blob] of sortedAssets(input.assets))
    add("assets", ASSET_PREFIX + digest, blob);
  (input.screenshots ?? []).forEach((shot, i) =>
    add("screenshots", `${SCREENSHOT_PREFIX}${i}.webp`, shot),
  );
  if (input.video) add("video", VIDEO_ENTRY, input.video);
  return { entries, dropped };
}

export async function writeArtifact(input: WriteArtifactInput): Promise<WriteArtifactResult> {
  const limits = limitsOf(input.limits);
  const cut: EventCapResult = { droppedEvents: 0 };
  const { compressed: compressedEvents, eventsDigest } = await compressAndHashEvents(
    input.events,
    limits.entryBytes,
    cut,
  );
  const reserve = Math.min(MANIFEST_RESERVE_BYTES, limits.archiveBytes / 4);
  const rest = fittingEntries(input, limits, reserve + compressedEvents.byteLength);
  const truncated = withCut(input.manifest.truncated, cut);
  const manifest: ReplayManifest = {
    ...input.manifest,
    ...(truncated ? { truncated } : {}),
    ...(Object.values(rest.dropped).some((n) => n > 0) ? { dropped: rest.dropped } : {}),
    eventsDigest,
  };

  const entries: ZipEntry[] = [
    { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") },
    { name: EVENTS_ENTRY, data: compressedEvents, store: true },
    ...rest.entries,
  ];

  const name = input.path.endsWith(REPLAY_ARTIFACT_EXT)
    ? input.path
    : input.path + REPLAY_ARTIFACT_EXT;
  const abs = resolveWorkspaceWritePath(input.workspaceRoot, name, TOOL);
  // `abs` is inside $BROWX_WORKSPACE by construction — resolveWorkspacePath
  // throws on anything that escapes the root, so both writes below are rooted.
  await mkdir(dirname(abs), { recursive: true });
  const zip = zipBuild(entries);
  // The archive holds the session's real page content, so it is owner-only.
  tightenMode(abs, PRIVATE_FILE_MODE);
  await writeFile(abs, zip, { mode: PRIVATE_FILE_MODE });
  tightenMode(abs, PRIVATE_FILE_MODE);
  return {
    path: abs,
    bytes: zip.byteLength,
    entries: entries.length,
    eventsDigest,
    ...(truncated ? { truncated } : {}),
    ...(manifest.dropped ? { dropped: manifest.dropped } : {}),
  };
}

export async function readArtifact(workspaceRoot: string, path: string): Promise<ReplayArtifact> {
  const abs = resolveWorkspaceReadPath(workspaceRoot, path, TOOL);
  const files = zipRead(await readFile(abs));

  const manifestRaw = files.get(MANIFEST_ENTRY);
  if (!manifestRaw) throw new ArtifactIntegrityError(`${path}: missing ${MANIFEST_ENTRY}`);
  const manifest = parseJsonObject(
    manifestRaw.toString("utf8"),
    (msg) => new ArtifactIntegrityError(`${path}: ${msg}`),
    MANIFEST_ENTRY,
  ) as unknown as ReplayManifest;

  const eventsName = [...files.keys()].find(
    (k) => k === EVENTS_ENTRY || k === "events.jsonl" || k === "events.jsonl.zst",
  );
  const eventsRaw = eventsName ? files.get(eventsName) : undefined;
  if (!eventsName || !eventsRaw) throw new ArtifactIntegrityError(`${path}: missing events.jsonl`);
  const events = decompressEvents(eventsName, eventsRaw);

  const actual = sha256(events);
  if (actual !== manifest.eventsDigest) {
    throw new ArtifactIntegrityError(
      `${path}: events.jsonl digest mismatch — manifest says ${manifest.eventsDigest}, ` +
        `the log hashes to ${actual}. The artifact is corrupt; refusing to open it.`,
    );
  }

  const assets = new Map<string, Uint8Array>();
  const shots: { index: number; data: Uint8Array }[] = [];
  for (const [entryName, data] of files) {
    if (entryName.startsWith(ASSET_PREFIX)) assets.set(entryName.slice(ASSET_PREFIX.length), data);
    else if (entryName.startsWith(SCREENSHOT_PREFIX)) {
      const match = SCREENSHOT_FILE_RE.exec(entryName.slice(SCREENSHOT_PREFIX.length));
      if (match?.[1] !== undefined) shots.push({ index: Number.parseInt(match[1], 10), data });
    }
  }
  shots.sort((a, b) => a.index - b.index);

  const parsed = parseEventLog(events.toString("utf8"));
  const video = files.get(VIDEO_ENTRY);
  return {
    manifest,
    events: parsed.events,
    malformed: parsed.malformed,
    assets,
    screenshots: shots.map((s) => s.data),
    ...(video ? { video } : {}),
  };
}

/** Forward compatibility, the rule the format rests on: every line that is an
 *  object becomes an event, whatever its `type`, and the parsed record is spread
 *  through so unknown payload AND envelope fields survive verbatim. Nothing is
 *  validated away. */
export function parseEventLog(text: string): { events: ReplayEvent[]; malformed: string[] } {
  const events: ReplayEvent[] = [];
  const malformed: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line, stripProtoReviver);
    } catch {
      malformed.push(line);
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      malformed.push(line);
      continue;
    }
    const rec = raw as Record<string, unknown>;
    events.push({
      ...rec,
      t: typeof rec.t === "number" ? rec.t : 0,
      type: typeof rec.type === "string" ? rec.type : "unknown",
      v: typeof rec.v === "number" ? rec.v : 0,
      payload: rec.payload,
    });
  }
  return { events, malformed };
}

function sortedAssets(store: AssetStore | undefined): [string, Buffer][] {
  return store ? [...store.entries()].sort((a, b) => a[0].localeCompare(b[0])) : [];
}

const MAX_ENTRY_DECOMPRESSED_BYTES = ARTIFACT_LIMITS.entryBytes;
const MAX_ARCHIVE_DECOMPRESSED_BYTES = ARTIFACT_LIMITS.archiveBytes;

function decompressEvents(name: string, data: Buffer): Buffer {
  if (name.endsWith(".gz")) {
    try {
      return gunzipSync(data, { maxOutputLength: MAX_ENTRY_DECOMPRESSED_BYTES });
    } catch (err) {
      throw new ArtifactIntegrityError(
        `replay artifact: "${name}" exceeds decompression cap or is corrupt: ${String(err)}`,
      );
    }
  }
  if (name.endsWith(".zst")) {
    throw new ArtifactIntegrityError(
      `replay artifact: ${name} is zstd-compressed, which this build cannot read. ` +
        `browxai writes ${EVENTS_ENTRY}.`,
    );
  }
  return data;
}

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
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

export function zipRead(buf: Buffer): Map<string, Buffer> {
  const entries = parseZipCentralDirectory(
    buf,
    (msg) => new ArtifactIntegrityError(`replay artifact: ${msg}`),
  );
  const files = new Map<string, Buffer>();
  let totalDecompressed = 0;
  for (const [name, entry] of entries) {
    const remainingBudget = MAX_ARCHIVE_DECOMPRESSED_BYTES - totalDecompressed;
    const entryBudget = Math.min(MAX_ENTRY_DECOMPRESSED_BYTES, remainingBudget);
    if (entry.size > entryBudget) {
      throw new ArtifactIntegrityError(`replay artifact: "${name}" exceeds decompression limit`);
    }
    const body = buf.subarray(entry.bodyOffset, entry.bodyOffset + entry.compressedSize);
    let data: Buffer;
    try {
      data =
        entry.method === ZIP_METHOD_DEFLATE
          ? inflateRawSync(body, { maxOutputLength: Math.max(1, entryBudget) })
          : Buffer.from(body);
    } catch (err) {
      throw new ArtifactIntegrityError(
        `replay artifact: "${name}" failed to decompress: ${String(err)}`,
      );
    }
    if (data.byteLength !== entry.size) {
      throw new ArtifactIntegrityError(`replay artifact: corrupt entry size mismatch on "${name}"`);
    }
    totalDecompressed += data.byteLength;
    if (totalDecompressed > MAX_ARCHIVE_DECOMPRESSED_BYTES) {
      throw new ArtifactIntegrityError("replay artifact: archive exceeds decompression limit");
    }
    if (crc32(data) !== entry.crc) {
      throw new ArtifactIntegrityError(`replay artifact: CRC mismatch on "${name}"`);
    }
    files.set(name, data);
  }
  return files;
}
