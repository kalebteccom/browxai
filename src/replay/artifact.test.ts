import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

import {
  ArtifactIntegrityError,
  AssetStore,
  EVENTS_ENTRY,
  MANIFEST_ENTRY,
  parseEventLog,
  readArtifact,
  sha256,
  writeArtifact,
  zipBuild,
  zipRead,
} from "./artifact.js";
import {
  ArtifactOpenError,
  openArtifact,
  parseEventLine,
  readCentralDirectory,
} from "./player/artifact-open.js";
import { crc32 } from "./zip-parse.js";
import { Redactor } from "./redact.js";
import { remaskAssetStore } from "./remask.js";
import { SecretRegistry } from "../util/secrets.js";
import { REPLAY_ARTIFACT_EXT, REPLAY_SCHEMA_VERSION, type ReplayManifest } from "./schema.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browx-replay-artifact-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function manifest(over: Partial<ReplayManifest> = {}): Omit<ReplayManifest, "eventsDigest"> {
  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    sessionId: "s-1",
    clockOrigin: 1_700_000_000_000,
    tier: "replay",
    browxaiVersion: "0.10.0",
    engine: "chromium",
    counts: {},
    ...over,
  };
}

function jsonl(...events: unknown[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("AssetStore — content addressing and dedup", () => {
  it("addresses by sha256 and returns the same key for the same bytes", () => {
    const store = new AssetStore();
    const a = store.add("body { color: red }");
    const b = store.add(Buffer.from("body { color: red }", "utf8"));
    expect(a).toBe(b);
    expect(a).toBe(sha256(Buffer.from("body { color: red }", "utf8")));
  });

  it("copies on store, so a mutated caller buffer cannot corrupt the artifact", () => {
    const store = new AssetStore();
    const buf = Buffer.from("original");
    const key = store.add(buf);
    buf.write("MUTATED!");
    expect(store.get(key)?.toString("utf8")).toBe("original");
  });
});

describe("AssetStore byte limit", () => {
  it("keeps no bytes past the limit and counts what it left out", () => {
    const store = new AssetStore(10);
    const kept = store.add("123456");
    const left = store.add("abcdefgh");
    store.add("abcdefgh");
    expect(store.get(kept)).toBeDefined();
    expect(store.get(left)).toBeUndefined();
    expect(store.storedBytes).toBe(6);
    expect(store.overLimit).toBe(1);
    const rebuilt = new AssetStore();
    rebuilt.carryOverLimit(store);
    expect(rebuilt.overLimit).toBe(1);
  });
});

describe("writeArtifact / readArtifact", () => {
  it("round-trips the manifest, events, assets, screenshots and video", async () => {
    const store = new AssetStore();
    const jsKey = store.add("console.log(1)");
    const cssKey = store.add("a{}");
    const events = jsonl(
      {
        t: 0,
        type: "action/call",
        v: 1,
        payload: { tool: "navigate", args: { url: "https://x" } },
      },
      { t: 12, type: "action/result", v: 1, payload: { tool: "navigate", ok: true } },
    );

    const written = await writeArtifact({
      workspaceRoot: root,
      path: "replays/s-1.browx",
      manifest: manifest({ counts: { "action/call": 1, "action/result": 1 } }),
      events,
      assets: store,
      screenshots: [Buffer.from("webp-0"), Buffer.from("webp-1")],
      video: Buffer.from("webm-bytes"),
    });

    expect(written.path).toBe(join(root, "replays/s-1.browx"));
    expect(written.eventsDigest).toBe(sha256(Buffer.from(events, "utf8")));

    const art = await readArtifact(root, "replays/s-1.browx");
    expect(art.manifest.sessionId).toBe("s-1");
    expect(art.manifest.counts).toEqual({ "action/call": 1, "action/result": 1 });
    expect(art.events).toHaveLength(2);
    expect(art.events[1]?.payload).toEqual({ tool: "navigate", ok: true });
    expect(art.assets.size).toBe(2);
    expect(Buffer.from(art.assets.get(jsKey) ?? []).toString("utf8")).toBe("console.log(1)");
    expect(Buffer.from(art.assets.get(cssKey) ?? []).toString("utf8")).toBe("a{}");
    expect(art.screenshots.map((s) => Buffer.from(s).toString("utf8"))).toEqual([
      "webp-0",
      "webp-1",
    ]);
    expect(Buffer.from(art.video ?? []).toString("utf8")).toBe("webm-bytes");
  });

  it.each([
    { name: "as recorded", remask: false },
    { name: "after a re-mask", remask: true },
  ])("counts assets the store could not keep, $name", async ({ remask }) => {
    let store = new AssetStore(10);
    store.add("123456");
    store.add("abcdefgh");
    if (remask) {
      const secrets = new SecretRegistry();
      secrets.register({ name: "DIGITS", value: "123456" });
      const redactor = new Redactor({ secrets });
      const rebuilt = remaskAssetStore(store, redactor).assets;
      expect(rebuilt).not.toBe(store);
      store = rebuilt;
    }
    const written = await writeArtifact({
      workspaceRoot: root,
      path: "replays/over-limit.browx",
      manifest: manifest(),
      events: jsonl({ t: 0, type: "a", v: 1, payload: {} }),
      assets: store,
    });
    expect(written.dropped?.assets).toBe(1);
  });

  it("appends the .browx extension when the caller omits it", async () => {
    const written = await writeArtifact({
      workspaceRoot: root,
      path: "replays/no-ext",
      manifest: manifest(),
      events: jsonl({ t: 0, type: "a", v: 1, payload: {} }),
    });
    expect(written.path.endsWith(REPLAY_ARTIFACT_EXT)).toBe(true);
    await expect(readArtifact(root, "replays/no-ext.browx")).resolves.toBeDefined();
  });

  it("rejects a path that escapes the workspace root", async () => {
    await expect(
      writeArtifact({
        workspaceRoot: root,
        path: "../escape.browx",
        manifest: manifest(),
        events: "",
      }),
    ).rejects.toThrow(/must resolve inside \$BROWX_WORKSPACE/);
    await expect(readArtifact(root, "../escape.browx")).rejects.toThrow(
      /must resolve inside \$BROWX_WORKSPACE/,
    );
  });

  it("omits video and screenshots when none were captured", async () => {
    await writeArtifact({
      workspaceRoot: root,
      path: "bare.browx",
      manifest: manifest({ tier: "actions" }),
      events: jsonl({ t: 0, type: "console/message", v: 1, payload: { text: "x" } }),
    });
    const art = await readArtifact(root, "bare.browx");
    expect(art.video).toBeUndefined();
    expect(art.screenshots).toEqual([]);
    expect(art.assets.size).toBe(0);
  });

  it("streams async event chunks through async gzip and keeps the event loop responsive", async () => {
    const pad = "abcdefghij0123456789".repeat(250);
    const totalLines = 400;
    const rawChunks: string[] = [];
    for (let i = 0; i < totalLines; i++) {
      rawChunks.push(`${JSON.stringify({ t: i, type: "dom/rrweb", v: 1, payload: { i, pad } })}\n`);
    }
    const expectedDigest = sha256(Buffer.from(rawChunks.join(""), "utf8"));

    async function* eventStream(): AsyncGenerator<Buffer> {
      for (let i = 0; i < rawChunks.length; i += 20) {
        yield Buffer.from(rawChunks.slice(i, i + 20).join(""), "utf8");
      }
    }

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    try {
      const written = await writeArtifact({
        workspaceRoot: root,
        path: "replays/streamed.browx",
        manifest: manifest({ counts: { "dom/rrweb": totalLines } }),
        events: eventStream(),
      });
      expect(written.eventsDigest).toBe(expectedDigest);
      expect(ticks).toBeGreaterThan(0);
    } finally {
      clearInterval(timer);
    }

    const art = await readArtifact(root, "replays/streamed.browx");
    expect(art.events).toHaveLength(totalLines);
    expect(art.manifest.eventsDigest).toBe(expectedDigest);
  });
});

describe("dedup across the container", () => {
  it("writes one assets/ entry for a bundle added ten times", async () => {
    const store = new AssetStore();
    const bundle = Buffer.alloc(256 * 1024, 3);
    const other = Buffer.alloc(1024, 9);
    for (let i = 0; i < 10; i++) store.add(bundle);
    store.add(other);

    const written = await writeArtifact({
      workspaceRoot: root,
      path: "dedup.browx",
      manifest: manifest({ tier: "reexecutable" }),
      events: jsonl({ t: 0, type: "net/response", v: 1, payload: {} }),
      assets: store,
    });

    // manifest + events + 2 assets
    expect(written.entries).toBe(4);
    const art = await readArtifact(root, "dedup.browx");
    expect(art.assets.size).toBe(2);
    expect(art.assets.get(sha256(bundle))?.byteLength).toBe(256 * 1024);

    // The dedup claim in bytes: 11 adds totalling ~2.6MB land as ~257KB.
    expect(store.added).toBe(11);
    expect(store.storedBytes).toBe(256 * 1024 + 1024);
    expect(store.savedBytes).toBe(9 * 256 * 1024);
  });
});

describe("integrity", () => {
  it("refuses an artifact whose manifest digest does not match the log", async () => {
    const events = jsonl({ t: 0, type: "a", v: 1, payload: {} });
    await writeArtifact({ workspaceRoot: root, path: "bad.browx", manifest: manifest(), events });

    // A structurally perfect container — correct zip, correct CRCs — whose
    // manifest claims a digest the log does not hash to. Only the digest check
    // catches this, which is the point of having it.
    const abs = join(root, "bad.browx");
    const files = zipRead(readFileSync(abs));
    const patched = {
      ...(JSON.parse(files.get(MANIFEST_ENTRY)?.toString("utf8") ?? "{}") as ReplayManifest),
      eventsDigest: "f".repeat(64),
    };
    writeFileSync(
      abs,
      zipBuild([
        { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify(patched), "utf8") },
        { name: EVENTS_ENTRY, data: files.get(EVENTS_ENTRY) ?? Buffer.alloc(0) },
      ]),
    );

    await expect(readArtifact(root, "bad.browx")).rejects.toThrow(ArtifactIntegrityError);
    await expect(readArtifact(root, "bad.browx")).rejects.toThrow(/digest mismatch/);
  });

  it.each<[string, () => Buffer, RegExp]>([
    [
      "refuses a container with no manifest",
      () => zipBuild([{ name: EVENTS_ENTRY, data: Buffer.from("x") }]),
      /missing manifest\.json/,
    ],
    [
      "refuses a container with no event log",
      () =>
        zipBuild([
          {
            name: MANIFEST_ENTRY,
            data: Buffer.from(JSON.stringify({ ...manifest(), eventsDigest: "0" })),
          },
        ]),
      /missing events\.jsonl/,
    ],
    [
      "refuses a file that is not a zip",
      () => Buffer.from("definitely not a zip"),
      /no end-of-central-directory/,
    ],
  ])("%s", async (_label, build, message) => {
    writeFileSync(join(root, "broken.browx"), build());
    await expect(readArtifact(root, "broken.browx")).rejects.toThrow(ArtifactIntegrityError);
    await expect(readArtifact(root, "broken.browx")).rejects.toThrow(message);
  });

  it("refuses a container with a flipped byte inside an entry", async () => {
    await writeArtifact({
      workspaceRoot: root,
      path: "flip.browx",
      manifest: manifest(),
      events: jsonl(
        ...Array.from({ length: 40 }, (_, i) => ({ t: i, type: "a", v: 1, payload: { i } })),
      ),
    });
    const abs = join(root, "flip.browx");
    const buf = readFileSync(abs);
    // Corrupt inside the first entry's body, past the local header + name.
    const at = 30 + MANIFEST_ENTRY.length + 4;
    buf[at] = (buf[at] ?? 0) ^ 0xff;
    writeFileSync(abs, buf);

    await expect(readArtifact(root, "flip.browx")).rejects.toThrow(ArtifactIntegrityError);
    await expect(readArtifact(root, "flip.browx")).rejects.toThrow(
      /CRC mismatch|failed to decompress|corrupt/,
    );
  });
});

describe("forward compatibility", () => {
  const futureLog = jsonl(
    { t: 0, type: "action/call", v: 1, payload: { tool: "click", args: {} } },
    {
      t: 40,
      type: "quantum/entangle",
      v: 7,
      payload: { qubits: 2, nested: { spin: ["up", "down"] } },
      targetId: "T9",
      provenance: "a 2027 recorder",
    },
    {
      t: 80,
      type: "action/result",
      v: 1,
      payload: { tool: "click", ok: true, futurePayloadField: { latencyBudgetMs: 12 } },
    },
  );

  it("passes through an unknown event type instead of dropping or failing", async () => {
    await writeArtifact({
      workspaceRoot: root,
      path: "future.browx",
      manifest: manifest({ counts: { "quantum/entangle": 1 } }),
      events: futureLog,
    });
    const art = await readArtifact(root, "future.browx");

    expect(art.events).toHaveLength(3);
    const future = art.events[1];
    expect(future?.type).toBe("quantum/entangle");
    expect(future?.t).toBe(40);
    expect(future?.v).toBe(7);
    expect(future?.payload).toEqual({ qubits: 2, nested: { spin: ["up", "down"] } });
    expect(future?.targetId).toBe("T9");
    expect(future).toHaveProperty("provenance", "a 2027 recorder");
    expect(art.events[2]?.payload).toEqual({
      tool: "click",
      ok: true,
      futurePayloadField: { latencyBudgetMs: 12 },
    });
  });

  it.each<[string, Partial<ReplayManifest> & Record<string, unknown>]>([
    [
      "opens a log written against a newer schema version",
      { tier: "reexecutable", schemaVersion: 99 },
    ],
    ["keeps unknown manifest fields", { futureManifestField: "kept" }],
  ])("%s", async (_label, over) => {
    await writeArtifact({
      workspaceRoot: root,
      path: "future-manifest.browx",
      manifest: { ...manifest(), ...over },
      events: futureLog,
    });
    const art = await readArtifact(root, "future-manifest.browx");
    expect(art.manifest).toMatchObject(over);
    expect(art.events).toHaveLength(3);
  });
});

describe("parseEventLog", () => {
  it.each<[string, string, unknown[], string[]]>([
    [
      "quarantines an unparseable line rather than throwing",
      '{"t":0,"type":"a","v":1,"payload":{}}\n{broken\n',
      [{ t: 0, type: "a", v: 1, payload: {} }],
      ["{broken"],
    ],
    ["quarantines a line that is valid JSON but not an object", "42\n[1,2]\n", [], ["42", "[1,2]"]],
    [
      "defaults a missing envelope field instead of rejecting the event",
      '{"type":"legacy/thing","payload":{"a":1}}\n',
      [{ t: 0, type: "legacy/thing", v: 0, payload: { a: 1 } }],
      [],
    ],
  ])("%s", (_label, raw, events, malformed) => {
    const out = parseEventLog(raw);
    expect(out.events).toHaveLength(events.length);
    expect(out.events).toMatchObject(events);
    expect(out.malformed).toEqual(malformed);
  });
});

// The point of this one is that a THIRD-PARTY zip implementation accepts what
// the hand-rolled writer produces. Skipped where `unzip` is absent rather than
// failing the gate on a missing system tool.
const hasUnzip = (() => {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasUnzip)("the container is a real zip", () => {
  it("unzip -t reports no errors", async () => {
    await writeArtifact({
      workspaceRoot: root,
      path: "real.browx",
      manifest: manifest(),
      events: jsonl(
        ...Array.from({ length: 200 }, (_, i) => ({ t: i, type: "n", v: 1, payload: { i } })),
      ),
    });
    const out = execFileSync("unzip", ["-t", join(root, "real.browx")], { encoding: "utf8" });
    expect(out).toContain("No errors detected");
  });
});

describe("the zip layer", () => {
  it("round-trips entries byte for byte", () => {
    const entries = [
      { name: "a.txt", data: Buffer.from("hello") },
      { name: "nested/b.bin", data: Buffer.from([0, 255, 1, 254, 0, 0, 7]) },
      { name: "empty", data: Buffer.alloc(0) },
      { name: "unicode-Ünïcödé.txt", data: Buffer.from("ñ ü é 漢字", "utf8") },
    ];
    const out = zipRead(zipBuild(entries));
    expect([...out.keys()]).toEqual(entries.map((e) => e.name));
    for (const entry of entries) {
      expect(Buffer.from(out.get(entry.name) ?? []).equals(Buffer.from(entry.data))).toBe(true);
    }
  });

  it.each<[string, Buffer, number]>([
    ["stores rather than deflates when deflate would not shrink the entry", randomBytes(4096), 0],
    ["deflates an entry that compresses", Buffer.alloc(8192, 0x61), 8],
  ])("%s", (_label, data, method) => {
    const zip = zipBuild([{ name: "r.bin", data }]);
    expect(zip.readUInt16LE(8)).toBe(method);
    expect(Buffer.from(zipRead(zip).get("r.bin") ?? []).equals(data)).toBe(true);
    if (method === 8) expect(zip.byteLength).toBeLessThan(1000);
  });

  it("rejects out-of-bounds zip offsets and unsupported compression methods", () => {
    const valid = zipBuild([{ name: "a.txt", data: Buffer.from("hello") }]);
    const badOffset = Buffer.from(valid);
    // Corrupt local header offset in central directory past end of buffer.
    const cdOffset = badOffset.readUInt32LE(badOffset.byteLength - 6);
    badOffset.writeUInt32LE(0x00ff_ffff, cdOffset + 42);
    expect(() => zipRead(badOffset)).toThrow(ArtifactIntegrityError);

    const badMethod = Buffer.from(valid);
    badMethod.writeUInt16LE(99, cdOffset + 10);
    expect(() => zipRead(badMethod)).toThrow(/unsupported zip compression method/);
  });

  it("sets the UTF-8 filename flag (0x0800) on local and central headers", () => {
    const zip = zipBuild([{ name: "unicode-Ünïcödé.txt", data: Buffer.from("ok") }]);
    const cdOffset = zip.readUInt32LE(zip.byteLength - 6);
    expect(zip.readUInt16LE(6) & 0x0800).toBe(0x0800);
    expect(zip.readUInt16LE(cdOffset + 8) & 0x0800).toBe(0x0800);
  });
});

describe("zip and archive security hardening", () => {
  it("validates EOCD comment length: rejects trailing garbage and skips spoofed signatures inside a valid comment", () => {
    const valid = zipBuild([{ name: "a.txt", data: Buffer.from("hello") }]);

    // Trailing garbage after EOCD (commentLen stays 0) must fail both readers.
    const withGarbage = Buffer.concat([valid, Buffer.from("trailing")]);
    expect(() => zipRead(withGarbage)).toThrow(ArtifactIntegrityError);
    expect(() => readCentralDirectory(withGarbage)).toThrow(ArtifactOpenError);

    // Valid ZIP comment containing an embedded EOCD signature (PK\x05\x06) must still open cleanly.
    const comment = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0xaa, 0xbb]);
    const withComment = Buffer.concat([valid, comment]);
    withComment.writeUInt16LE(comment.byteLength, valid.byteLength - 2);
    expect(zipRead(withComment).get("a.txt")?.toString("utf8")).toBe("hello");
    expect(readCentralDirectory(withComment).has("a.txt")).toBe(true);
  });

  it("rejects multi-disk EOCD, out-of-bounds central directory, and CD trailing bytes", () => {
    const valid = zipBuild([{ name: "a.txt", data: Buffer.from("hello") }]);
    const eocdOffset = valid.byteLength - 22;

    const multiDisk = Buffer.from(valid);
    multiDisk.writeUInt16LE(1, eocdOffset + 4);
    expect(() => zipRead(multiDisk)).toThrow(/multi-disk/);
    expect(() => readCentralDirectory(multiDisk)).toThrow(/multi-disk/);

    const badCdBounds = Buffer.from(valid);
    badCdBounds.writeUInt32LE(badCdBounds.readUInt32LE(eocdOffset + 12) + 8, eocdOffset + 12);
    expect(() => zipRead(badCdBounds)).toThrow(/central directory bounds/);
    expect(() => readCentralDirectory(badCdBounds)).toThrow(/central directory bounds/);

    const extraCdBytes = Buffer.concat([
      valid.subarray(0, eocdOffset),
      Buffer.from([0, 0, 0, 0]),
      valid.subarray(eocdOffset),
    ]);
    const newEocd = extraCdBytes.byteLength - 22;
    extraCdBytes.writeUInt32LE(extraCdBytes.readUInt32LE(newEocd + 12) + 4, newEocd + 12);
    expect(() => zipRead(extraCdBytes)).toThrow(/corrupt zip central directory/);
    expect(() => readCentralDirectory(extraCdBytes)).toThrow(/corrupt zip central directory/);
  });

  it("rejects duplicate entry names, path traversal, and unsafe entry names", () => {
    const dup = zipBuild([
      { name: "manifest.json", data: Buffer.from("{}") },
      { name: "manifest.json", data: Buffer.from('{"shadow":true}') },
    ]);
    expect(() => zipRead(dup)).toThrow(/duplicate zip entry/);
    expect(() => readCentralDirectory(dup)).toThrow(/duplicate zip entry/);

    for (const badName of [
      "../escape.txt",
      "assets/../../etc/passwd",
      "/abs/path.txt",
      "win\\backslash.txt",
      "null\0byte.txt",
      "C:drive.txt",
      "nested/./dot.txt",
    ]) {
      const zip = zipBuild([{ name: badName, data: Buffer.from("x") }]);
      expect(() => zipRead(zip), badName).toThrow(/unsafe zip entry name/);
      expect(() => readCentralDirectory(zip), badName).toThrow(/unsafe zip entry name/);
    }
  });

  it("rejects encrypted entries, local/CD header mismatches, and payload overlapping CD", () => {
    const valid = zipBuild([{ name: "a.txt", data: Buffer.from("hello") }]);
    const cdOffset = valid.readUInt32LE(valid.byteLength - 6);

    const encCd = Buffer.from(valid);
    encCd.writeUInt16LE(encCd.readUInt16LE(cdOffset + 8) | 0x0001, cdOffset + 8);
    expect(() => zipRead(encCd)).toThrow(/encrypted zip entries/);
    expect(() => readCentralDirectory(encCd)).toThrow(/encrypted zip entries/);

    const encLocal = Buffer.from(valid);
    encLocal.writeUInt16LE(encLocal.readUInt16LE(6) | 0x0001, 6);
    expect(() => zipRead(encLocal)).toThrow(/encrypted zip entries/);
    expect(() => readCentralDirectory(encLocal)).toThrow(/encrypted zip entries/);

    const methodMismatch = Buffer.from(valid);
    methodMismatch.writeUInt16LE(8, 8);
    expect(() => zipRead(methodMismatch)).toThrow(/corrupt local zip header/);
    expect(() => readCentralDirectory(methodMismatch)).toThrow(/corrupt local zip header/);

    const nameMismatch = Buffer.from(valid);
    nameMismatch[30] = "b".charCodeAt(0);
    expect(() => zipRead(nameMismatch)).toThrow(/corrupt local zip header/);
    expect(() => readCentralDirectory(nameMismatch)).toThrow(/corrupt local zip header/);

    // Point payload past cdOffset by inflating compSize in CD (and uncompSize for stored).
    const overlapCd = Buffer.from(valid);
    overlapCd.writeUInt32LE(100, cdOffset + 20);
    overlapCd.writeUInt32LE(100, cdOffset + 24);
    expect(() => zipRead(overlapCd)).toThrow(/truncated zip payload/);
    expect(() => readCentralDirectory(overlapCd)).toThrow(/truncated zip payload/);

    // Stored entry where compressedSize !== uncompressedSize.
    const storedMismatch = Buffer.from(valid);
    storedMismatch.writeUInt32LE(99, cdOffset + 24);
    expect(() => zipRead(storedMismatch)).toThrow(/stored zip entry size mismatch/);
    expect(() => readCentralDirectory(storedMismatch)).toThrow(/stored zip entry size mismatch/);
  });

  it("enforces zip-bomb decompression size caps and rejects lying uncompressed headers", () => {
    const deflated = zipBuild([{ name: "blob.bin", data: Buffer.alloc(4096, 0x61) }]);
    const cdOffset = deflated.readUInt32LE(deflated.byteLength - 6);

    // Lying header declaring > 128MB is rejected before inflating.
    const hugeDeclared = Buffer.from(deflated);
    hugeDeclared.writeUInt32LE(200 * 1024 * 1024, cdOffset + 24);
    expect(() => zipRead(hugeDeclared)).toThrow(/exceeds decompression limit/);

    // Lying header declaring smaller size than actual inflated output is rejected.
    const smallDeclared = Buffer.from(deflated);
    smallDeclared.writeUInt32LE(16, cdOffset + 24);
    expect(() => zipRead(smallDeclared)).toThrow(/corrupt entry size mismatch/);
  });

  it("rejects corrupt or non-object manifest.json with domain errors and strips __proto__ keys", async () => {
    const eventsText =
      '{"t":1,"type":"action/call","v":1,"payload":{"tool":"__proto__","__proto__":{"polluted":true}},"__proto__":{"evil":true}}\n';
    const digest = sha256(Buffer.from(eventsText, "utf8"));

    for (const badManifest of ["{not-json", "null", "[]", '"string"']) {
      const broken = zipBuild([
        { name: MANIFEST_ENTRY, data: Buffer.from(badManifest, "utf8") },
        { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText, "utf8")), store: true },
      ]);
      writeFileSync(join(root, "bad-manifest.browx"), broken);
      await expect(readArtifact(root, "bad-manifest.browx")).rejects.toThrow(
        ArtifactIntegrityError,
      );
      await expect(openArtifact(broken)).rejects.toThrow(ArtifactOpenError);
    }

    const protoManifestJson = JSON.stringify({ ...manifest(), eventsDigest: digest }).replace(
      "{",
      '{"__proto__":{"polluted":true},',
    );
    const protoZip = zipBuild([
      { name: MANIFEST_ENTRY, data: Buffer.from(protoManifestJson, "utf8") },
      { name: "events.jsonl", data: Buffer.from(eventsText, "utf8") },
    ]);
    writeFileSync(join(root, "proto.browx"), protoZip);

    // Both readers open uncompressed events.jsonl and strip __proto__ keys while keeping "__proto__" values.
    const nodeArt = await readArtifact(root, "proto.browx");
    const webArt = await openArtifact(protoZip);
    for (const art of [nodeArt, webArt]) {
      expect(Object.hasOwn(art.manifest, "__proto__")).toBe(false);
      expect(art.events).toHaveLength(1);
      expect(Object.hasOwn(art.events[0]!, "__proto__")).toBe(false);
      const payload = art.events[0]!.payload as Record<string, unknown>;
      expect(Object.hasOwn(payload, "__proto__")).toBe(false);
      expect(payload.tool).toBe("__proto__");
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Direct parser checks.
    const parsedNode = parseEventLog(eventsText).events[0]!;
    const parsedWeb = parseEventLine(eventsText.trim())!;
    expect(Object.hasOwn(parsedNode, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsedWeb, "__proto__")).toBe(false);
  });

  it("ignores bogus events.jsonl.* suffixes and bounds adversarial screenshot indices", async () => {
    const eventsText = '{"t":0,"type":"a","v":1,"payload":{}}\n';
    const digest = sha256(Buffer.from(eventsText, "utf8"));
    const manifestBuf = Buffer.from(JSON.stringify({ ...manifest(), eventsDigest: digest }));

    const evilLog = zipBuild([
      { name: MANIFEST_ENTRY, data: manifestBuf },
      { name: "events.jsonl.evil", data: Buffer.from(eventsText) },
    ]);
    writeFileSync(join(root, "evil-log.browx"), evilLog);
    await expect(readArtifact(root, "evil-log.browx")).rejects.toThrow(/missing events\.jsonl/);
    await expect(openArtifact(evilLog)).rejects.toThrow(/no events\.jsonl/);

    const hugeShot = zipBuild([
      { name: MANIFEST_ENTRY, data: manifestBuf },
      { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText)), store: true },
      { name: "screenshots/0.webp", data: Buffer.from("ok-0") },
      { name: "screenshots/999999999.webp", data: Buffer.from("dos-shot") },
      { name: "screenshots/not-a-number.webp", data: Buffer.from("bad-shot") },
    ]);
    writeFileSync(join(root, "huge-shot.browx"), hugeShot);
    const opened = await openArtifact(hugeShot);
    expect(opened.screenshotCount).toBe(1);
    const read = await readArtifact(root, "huge-shot.browx");
    expect(read.screenshots).toHaveLength(2);
    expect(Buffer.from(read.screenshots[0]!).toString("utf8")).toBe("ok-0");
  });

  it("exports standard IEEE 802.3 crc32 and rejects overlapping ZIP entry spans", () => {
    expect(crc32(Buffer.from("123456789", "ascii"))).toBe(0xcbf43926);

    const zip = zipBuild([
      { name: "first.txt", data: Buffer.from("AAAAAAAAAA") },
      { name: "second.txt", data: Buffer.from("BBBBBBBBBB") },
    ]);
    const cdOffset = zip.readUInt32LE(zip.byteLength - 6);
    // Point first entry's compressedSize (and uncompressedSize for stored) past second entry's start.
    const firstNameLen = zip.readUInt16LE(cdOffset + 28);
    const firstExtraLen = zip.readUInt16LE(cdOffset + 30);
    const firstCommentLen = zip.readUInt16LE(cdOffset + 32);
    const secondCd = cdOffset + 46 + firstNameLen + firstExtraLen + firstCommentLen;
    const secondLocalOffset = zip.readUInt32LE(secondCd + 42);
    const overlappedSize = secondLocalOffset - (30 + firstNameLen) + 4;
    zip.writeUInt32LE(overlappedSize, cdOffset + 20);
    zip.writeUInt32LE(overlappedSize, cdOffset + 24);
    expect(() => zipRead(zip)).toThrow(/overlapping zip entry/);
    expect(() => readCentralDirectory(zip)).toThrow(/overlapping zip entry/);
  });

  it("enforces maxEvents in parseEventLog for both valid and malformed lines", () => {
    expect(() => parseEventLog("{}\n{}\n{}\n", 2)).toThrow(/maximum event count/);
    expect(() => parseEventLog("bad1\nbad2\nbad3\n", 2)).toThrow(/maximum malformed line count/);
    const ok = parseEventLog("{}\n{}\nbad\n", 2);
    expect(ok.events).toHaveLength(2);
    expect(ok.malformed).toEqual(["bad"]);
  });

  it("verifies content-addressed assets/<sha256> digests in readArtifact", async () => {
    const eventsText = '{"t":0,"type":"a","v":1,"payload":{}}\n';
    const goodDigest = sha256(Buffer.from("original", "utf8"));
    const tampered = zipBuild([
      {
        name: MANIFEST_ENTRY,
        data: Buffer.from(
          JSON.stringify({ ...manifest(), eventsDigest: sha256(Buffer.from(eventsText, "utf8")) }),
        ),
      },
      { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText, "utf8")), store: true },
      { name: `assets/${goodDigest}`, data: Buffer.from("tampered", "utf8") },
    ]);
    writeFileSync(join(root, "tampered-asset.browx"), tampered);
    await expect(readArtifact(root, "tampered-asset.browx")).rejects.toThrow(
      ArtifactIntegrityError,
    );
    await expect(readArtifact(root, "tampered-asset.browx")).rejects.toThrow(
      /asset digest mismatch/,
    );
  });

  it("verifies CRC32 and falls back to pure-JS SHA-256 without crypto.subtle in openArtifact", async () => {
    const eventsText = '{"t":0,"type":"a","v":1,"payload":{}}\n';
    const eventsDigest = sha256(Buffer.from(eventsText, "utf8"));
    const valid = zipBuild([
      { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify({ ...manifest(), eventsDigest })) },
      { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText, "utf8")), store: true },
    ]);

    // Corrupt manifest CRC in central directory without altering bytes.
    const badCrc = Buffer.from(valid);
    const cdOffset = badCrc.readUInt32LE(badCrc.byteLength - 6);
    badCrc.writeUInt32LE((badCrc.readUInt32LE(cdOffset + 16) ^ 1) >>> 0, cdOffset + 16);
    await expect(openArtifact(badCrc)).rejects.toThrow(/CRC mismatch/);

    // Verify pure-JS SHA-256 fallback when crypto.subtle is absent.
    const desc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const opened = await openArtifact(valid);
      expect(opened.digestVerified).toBe(true);
    } finally {
      if (desc) Object.defineProperty(globalThis, "crypto", desc);
      else delete (globalThis as { crypto?: unknown }).crypto;
    }
  });
});
