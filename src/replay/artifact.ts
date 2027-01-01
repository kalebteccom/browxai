// The `.browx` container (RFC 0007): a zip holding the manifest, the compressed
// event log, content-addressed assets, screenshots and an optional video.
//
// The zip reader/writer is hand-rolled because the alternative is a dependency
// for ~120 lines of stable, 30-year-old format. Store/deflate entries only, no
// zip64, no encryption — everything a `.browx` needs and nothing else.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createGzip, gunzipSync, type Gzip } from "node:zlib";

import { resolveWorkspaceReadPath, resolveWorkspaceWritePath } from "../util/workspace.js";
import { PRIVATE_FILE_MODE, tightenMode } from "../util/private-write.js";
import { readZipEntries, zipBuild, type ZipEntry } from "./artifact-zip.js";
import { capEventLines, type EventCapResult } from "./event-cap.js";
import { ARTIFACT_LIMITS, type ArtifactLimits } from "./limits.js";
import { limitsOf, withCut } from "./write-limits.js";
import { REPLAY_ARTIFACT_EXT, type ReplayEvent, type ReplayManifest } from "./schema.js";
import {
  parseJsonObject,
  SCREENSHOT_FILE_RE,
  SHA256_HEX_RE,
  stripProtoReviver,
} from "./zip-parse.js";

const TOOL = "replay_artifact";

export const MANIFEST_ENTRY = "manifest.json";
export const EVENTS_ENTRY = "events.jsonl.gz";
export const ASSET_PREFIX = "assets/";
export const SCREENSHOT_PREFIX = "screenshots/";
export const VIDEO_ENTRY = "video.webm";

/** Room kept under the archive limit for the manifest. */
const MANIFEST_RESERVE_BYTES = 1024 * 1024;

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
  private heldBytes = 0;
  private readonly refused = new Set<string>();

  /** No archive holds more than `archiveBytes`, so bytes past that are not kept. */
  constructor(private readonly maxBytes = ARTIFACT_LIMITS.archiveBytes) {}

  add(data: Uint8Array | string): string {
    const view = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    const digest = sha256(view);
    this.addCount++;
    this.rawBytes += view.byteLength;
    if (this.blobs.has(digest)) return digest;
    if (this.heldBytes + view.byteLength > this.maxBytes) {
      this.refused.add(digest);
    } else {
      this.blobs.set(digest, Buffer.from(view));
      this.heldBytes += view.byteLength;
    }
    return digest;
  }

  /** Distinct assets that did not fit and were not kept. */
  get overLimit(): number {
    return this.refused.size;
  }

  /** Count what `from` could not keep, for a store rebuilt from it. */
  carryOverLimit(from: AssetStore): void {
    for (const digest of from.refused) this.refused.add(digest);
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
    return this.heldBytes;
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

export { zipBuild, type ZipEntry };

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
  const dropped = { assets: input.assets?.overLimit ?? 0, screenshots: 0, video: 0 };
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
    if (entryName.startsWith(ASSET_PREFIX)) {
      const digest = entryName.slice(ASSET_PREFIX.length);
      if (SHA256_HEX_RE.test(digest)) {
        const actualDigest = sha256(data);
        if (actualDigest !== digest) {
          throw new ArtifactIntegrityError(
            `${path}: asset digest mismatch for "${entryName}" — expected ${digest}, got ${actualDigest}`,
          );
        }
      }
      assets.set(digest, data);
    } else if (entryName.startsWith(SCREENSHOT_PREFIX)) {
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
export function parseEventLog(
  text: string,
  maxEvents = ARTIFACT_LIMITS.maxEvents,
): { events: ReplayEvent[]; malformed: string[] } {
  const events: ReplayEvent[] = [];
  const malformed: string[] = [];
  let start = 0;
  while (start <= text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(start, end);
    start = nl === -1 ? text.length + 1 : nl + 1;
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line, stripProtoReviver);
    } catch {
      if (malformed.length >= maxEvents) {
        throw new ArtifactIntegrityError(
          `replay artifact: event log exceeds maximum malformed line count (${maxEvents})`,
        );
      }
      malformed.push(line);
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      if (malformed.length >= maxEvents) {
        throw new ArtifactIntegrityError(
          `replay artifact: event log exceeds maximum malformed line count (${maxEvents})`,
        );
      }
      malformed.push(line);
      continue;
    }
    if (events.length >= maxEvents) {
      throw new ArtifactIntegrityError(
        `replay artifact: event log exceeds maximum event count (${maxEvents})`,
      );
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

export function zipRead(buf: Buffer): Map<string, Buffer> {
  return readZipEntries(buf, (message) => new ArtifactIntegrityError(message));
}
