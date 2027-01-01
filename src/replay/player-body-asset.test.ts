import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import {
  AssetStore,
  EVENTS_ENTRY,
  MANIFEST_ENTRY,
  sha256,
  writeArtifact,
  zipBuild,
} from "./artifact.js";
import { ArtifactOpenError, openArtifact } from "./player/artifact-open.js";
import { indexEvents } from "./player/panels/event-index.js";
import { buildNetworkRows, networkDetail } from "./player/panels/network-panel.js";
import { mountPanels, type PanelDef } from "./player/panels/panel-host.js";
import { redactedMarker } from "./redact.js";
import { REPLAY_SCHEMA_VERSION, type ReplayEvent } from "./schema.js";

const CLOCK_ORIGIN = 1_700_000_000_000;

function ev(t: number, type: string, payload: unknown): ReplayEvent {
  return { t, type, v: 1, payload };
}

describe("offline player bodyAsset fallback", () => {
  let workspace: string;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), "browx-player-assets-"));
  });

  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("decodes assets/<sha256> entries on openArtifact and resolves net/response bodyAsset in networkDetail", async () => {
    const store = new AssetStore();
    const jsonBody = JSON.stringify({ status: "ok", items: [1, 2, 3] });
    const digest = store.add(jsonBody);
    const events: ReplayEvent[] = [
      ev(10, "net/request", {
        requestId: "r1",
        request: { method: "GET", url: "https://app.test/api" },
      }),
      ev(20, "net/response", {
        requestId: "r1",
        response: { url: "https://app.test/api", status: 200, mimeType: "application/json" },
        bodyAsset: digest,
      }),
    ];

    const written = await writeArtifact({
      workspaceRoot: workspace,
      path: "body-asset.browx",
      manifest: {
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "sess-asset-1",
        clockOrigin: CLOCK_ORIGIN,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
      },
      events: events.map((e) => JSON.stringify(e)).join("\n") + "\n",
      assets: store,
    });

    const opened = await openArtifact(await readFile(written.path));
    expect(opened.digestVerified).toBe(true);
    expect(opened.assets.get(digest)).toBe(jsonBody);
    const rawBytes = await opened.asset(digest);
    expect(rawBytes).toBeDefined();
    expect(new TextDecoder().decode(rawBytes)).toBe(jsonBody);

    const rows = buildNetworkRows(indexEvents(opened.events));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toBeUndefined();
    expect(rows[0]?.bodyAsset).toBe(digest);

    const sections = networkDetail(rows[0]!, opened.manifest.tier, opened.assets);
    const bodySection = sections.find((s) => s.id === "response-body")!;
    expect(bodySection.text).toBe(jsonBody);
  });

  it("enforces bounded asset decoding caps cleanly on deflated archives", async () => {
    const store = new AssetStore();
    const bigBody = "A".repeat(4096);
    const d1 = store.add(bigBody);
    const d2 = store.add("B".repeat(2048));
    const d3 = store.add("C".repeat(2048));

    const written = await writeArtifact({
      workspaceRoot: workspace,
      path: "bounded-assets.browx",
      manifest: {
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "sess-bounded",
        clockOrigin: CLOCK_ORIGIN,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
      },
      events: `${JSON.stringify(ev(1, "console/message", { type: "log", text: "ok" }))}\n`,
      assets: store,
    });
    const bytes = await readFile(written.path);

    const cappedCount = await openArtifact(bytes, { maxAssetCount: 2 });
    expect(cappedCount.assets.size).toBe(2);

    const cappedPerAsset = await openArtifact(bytes, { maxAssetBytes: 128 });
    expect(cappedPerAsset.assets.get(d1)?.length).toBe(128);
    expect(cappedPerAsset.assets.get(d2)?.length).toBe(128);
    expect(cappedPerAsset.assets.get(d3)?.length).toBe(128);

    const cappedTotal = await openArtifact(bytes, { maxAssetsTotalBytes: 200, maxAssetBytes: 150 });
    let totalChars = 0;
    for (const v of cappedTotal.assets.values()) totalChars += v.length;
    expect(totalChars).toBeLessThanOrEqual(200);
  });

  it("prefers inline body and redacted marker over bodyAsset, and reports missing assets or lower-tier gaps honestly", () => {
    const assets = new Map<string, string>([["sha-1", "from-asset"]]);
    const rows = buildNetworkRows(
      indexEvents([
        ev(10, "net/request", {
          requestId: "inline",
          request: { method: "GET", url: "https://a.test/1" },
        }),
        ev(15, "net/response", {
          requestId: "inline",
          response: { status: 200 },
          body: "inline-wins",
          bodyAsset: "sha-1",
        }),
        ev(20, "net/request", {
          requestId: "redacted",
          request: { method: "GET", url: "https://a.test/2" },
        }),
        ev(25, "net/response", {
          requestId: "redacted",
          response: { status: 200 },
          body: redactedMarker("body-rule"),
          bodyAsset: "sha-1",
        }),
        ev(30, "net/request", {
          requestId: "missing-asset",
          request: { method: "GET", url: "https://a.test/3" },
        }),
        ev(35, "net/response", {
          requestId: "missing-asset",
          response: { status: 200 },
          bodyAsset: "sha-missing",
        }),
        ev(40, "net/request", {
          requestId: "replay-tier",
          request: { method: "GET", url: "https://a.test/4" },
        }),
        ev(45, "net/response", { requestId: "replay-tier", response: { status: 200 } }),
      ]),
    );

    const bodyOf = (idx: number, tier: "replay" | "reexecutable" = "reexecutable") =>
      networkDetail(rows[idx]!, tier, assets).find((s) => s.id === "response-body")!;

    expect(bodyOf(0).text).toBe("inline-wins");
    expect(bodyOf(1).text).toEqual(redactedMarker("body-rule"));
    expect(bodyOf(2).text).toBeUndefined();
    expect(bodyOf(2).empty).toBe("Response body asset was not found in this archive.");
    expect(bodyOf(3, "replay").text).toBeUndefined();
    expect(bodyOf(3, "replay").empty).toContain("Not captured at this tier");
  });

  it("skips binary PNG and invalid UTF-8 assets without consuming text budget, and omits incomplete trailing codepoints cleanly", async () => {
    const store = new AssetStore();
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const invalidUtf8NoNul = new Uint8Array([0xff, 0xfe, 0x80, 0x81, 0xc3, 0x28]);
    const pngDigest = store.add(pngBytes);
    const invalidDigest = store.add(invalidUtf8NoNul);
    const validText = '{"ok":true}';
    const validDigest = store.add(validText);
    // "ab" (2 bytes) + 4-byte emoji (bytes 2..5) + "z" (byte 6)
    const emojiText = "ab\u{1f600}z";
    const emojiDigest = store.add(emojiText);

    const written = await writeArtifact({
      workspaceRoot: workspace,
      path: "binary-and-utf8.browx",
      manifest: {
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "sess-bin",
        clockOrigin: CLOCK_ORIGIN,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
      },
      events: `${JSON.stringify(ev(1, "console/message", { type: "log", text: "ok" }))}\n`,
      assets: store,
    });
    const bytes = await readFile(written.path);

    // Count cap of 2 still decodes both UTF-8 text assets even though 2 binary assets appeared first.
    const opened = await openArtifact(bytes, { maxAssetCount: 2, maxAssetsTotalBytes: 32 });
    expect(opened.assets.has(pngDigest)).toBe(false);
    expect(opened.assets.has(invalidDigest)).toBe(false);
    expect(opened.assets.get(validDigest)).toBe(validText);
    expect(opened.assets.get(emojiDigest)).toBe(emojiText);
    // Raw binary bytes remain readable via opened.asset(digest).
    expect(await opened.asset(pngDigest)).toEqual(pngBytes);
    expect(await opened.asset(invalidDigest)).toEqual(invalidUtf8NoNul);

    // Truncating mid-codepoint (4 bytes cuts inside the 4-byte emoji after 2 bytes) omits the partial sequence cleanly.
    const truncated = await openArtifact(bytes, { maxAssetBytes: 4 });
    expect(truncated.assets.get(emojiDigest)).toBe("ab");
    expect(truncated.assets.get(emojiDigest)).not.toContain("\ufffd");
    expect(truncated.assets.get(validDigest)).toBe('{"ok');
  });

  it("verifies truncated content-addressed assets and rejects tampered tails", async () => {
    const eventsText = `${JSON.stringify(ev(1, "console/message", { type: "log", text: "ok" }))}\n`;
    const eventsDigest = sha256(Buffer.from(eventsText, "utf8"));
    const authenticBody = "A".repeat(256) + "AUTHENTIC-TAIL".repeat(20);
    const tamperedBody = "A".repeat(256) + "FORGED-PAYLOAD".repeat(20);
    const digest = sha256(Buffer.from(authenticBody, "utf8"));
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "sess-truncated-verify",
        clockOrigin: CLOCK_ORIGIN,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
        eventsDigest,
      }),
    );

    const tamperedZip = zipBuild([
      { name: MANIFEST_ENTRY, data: manifestBytes },
      { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText, "utf8")), store: true },
      { name: `assets/${digest}`, data: Buffer.from(tamperedBody, "utf8") },
    ]);
    const openedTampered = await openArtifact(tamperedZip, { maxAssetBytes: 64 });
    expect(openedTampered.assets.has(digest)).toBe(false);
    expect(openedTampered.digestVerified).toBe(false);

    const validZip = zipBuild([
      { name: MANIFEST_ENTRY, data: manifestBytes },
      { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText, "utf8")), store: true },
      { name: `assets/${digest}`, data: Buffer.from(authenticBody, "utf8") },
    ]);
    const openedValid = await openArtifact(validZip, { maxAssetBytes: 64 });
    expect(openedValid.assets.get(digest)).toBe("A".repeat(64));
    expect(openedValid.digestVerified).toBe(true);
  });

  it("rejects tampered assets/<sha256> entries on openArtifact and asset(digest)", async () => {
    const eventsText = `${JSON.stringify(ev(1, "console/message", { type: "log", text: "ok" }))}\n`;
    const digest = sha256(Buffer.from("authentic-body", "utf8"));
    const tamperedZip = zipBuild([
      {
        name: MANIFEST_ENTRY,
        data: Buffer.from(
          JSON.stringify({
            schemaVersion: REPLAY_SCHEMA_VERSION,
            sessionId: "sess-tampered-asset",
            clockOrigin: CLOCK_ORIGIN,
            tier: "reexecutable",
            browxaiVersion: "0.35.0",
            engine: "chromium",
            counts: {},
            eventsDigest: sha256(Buffer.from(eventsText, "utf8")),
          }),
        ),
      },
      { name: EVENTS_ENTRY, data: gzipSync(Buffer.from(eventsText, "utf8")), store: true },
      { name: `assets/${digest}`, data: Buffer.from("forged-body-xx", "utf8") },
    ]);

    const opened = await openArtifact(tamperedZip);
    expect(opened.assets.has(digest)).toBe(false);
    expect(opened.digestVerified).toBe(false);
    await expect(opened.asset(digest)).rejects.toThrow(ArtifactOpenError);
    await expect(opened.asset(digest)).rejects.toThrow(/asset digest mismatch/);
  });

  it("caps total inflated bytes across skipped binary assets in decodeTextAssets", async () => {
    const store = new AssetStore();
    for (let i = 0; i < 6; i++) {
      const bin = Buffer.alloc(64, i + 1);
      bin[0] = 0;
      store.add(bin);
    }
    const textDigest = store.add("should-not-decode-after-budget");
    const written = await writeArtifact({
      workspaceRoot: workspace,
      path: "binary-amp.browx",
      manifest: {
        schemaVersion: REPLAY_SCHEMA_VERSION,
        sessionId: "sess-bin-amp",
        clockOrigin: CLOCK_ORIGIN,
        tier: "reexecutable",
        browxaiVersion: "0.35.0",
        engine: "chromium",
        counts: {},
      },
      events: `${JSON.stringify(ev(1, "console/message", { type: "log", text: "ok" }))}\n`,
      assets: store,
    });
    const opened = await openArtifact(await readFile(written.path), {
      maxAssetBytes: 64,
      maxAssetsTotalBytes: 64,
    });
    expect(opened.assets.has(textDigest)).toBe(false);
  });

  it("keeps PanelApi narrow so unrelated panels never receive archive assets", () => {
    const hostGlobal = globalThis as { document?: unknown };
    const had = "document" in hostGlobal;
    const prev = hostGlobal.document;
    const makeNode = () => ({
      id: "",
      tabIndex: 0,
      className: "",
      textContent: "",
      hidden: false,
      dataset: {} as Record<string, string>,
      append: () => undefined,
      replaceChildren: () => undefined,
      setAttribute: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      remove: () => undefined,
    });
    hostGlobal.document = { createElement: () => makeNode() };
    try {
      let hasAssetsProp = true;
      const probe: PanelDef = {
        id: "probe",
        title: "Probe",
        eventTypes: [],
        mount(_container, api) {
          hasAssetsProp = "assets" in api;
        },
      };
      mountPanels({
        tabs: makeNode() as unknown as HTMLElement,
        body: makeNode() as unknown as HTMLElement,
        index: indexEvents([]),
        panels: [probe],
        seekTo: () => undefined,
        tier: "reexecutable",
      });
      expect(hasAssetsProp).toBe(false);
    } finally {
      if (had) hostGlobal.document = prev;
      else delete hostGlobal.document;
    }
  });
});
