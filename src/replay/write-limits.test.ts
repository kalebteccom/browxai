import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AssetStore, readArtifact, writeArtifact, type WriteArtifactInput } from "./artifact.js";
import { capEventLines, type EventCapResult } from "./event-cap.js";
import { REPLAY_SCHEMA_VERSION } from "./schema.js";

const MANIFEST: WriteArtifactInput["manifest"] = {
  schemaVersion: REPLAY_SCHEMA_VERSION,
  sessionId: "limits",
  clockOrigin: 0,
  tier: "reexecutable",
  browxaiVersion: "0.0.0",
  engine: "chromium",
  counts: {},
};

const line = (t: number): string => JSON.stringify({ t, type: "a", v: 1, payload: "x" }) + "\n";

describe("write-time archive limits", () => {
  let ws: string;
  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "browx-limits-"));
  });
  afterAll(() => {
    rmSync(ws, { recursive: true, force: true });
  });

  it("cuts the log at a line, drops assets that do not fit, and reads back", async () => {
    const assets = new AssetStore();
    const small = assets.add("small");
    assets.add("y".repeat(4096));
    const written = await writeArtifact({
      workspaceRoot: ws,
      path: "capped.browx",
      manifest: MANIFEST,
      events: line(1) + line(2) + line(3),
      assets,
      limits: { entryBytes: Buffer.byteLength(line(1) + line(2)) + 1 },
    });
    expect(written.truncated).toEqual({ at: 3, reason: "size-cap", droppedEvents: 1 });
    expect(written.dropped).toEqual({ assets: 1, screenshots: 0, video: 0 });

    const read = await readArtifact(ws, "capped.browx");
    expect(read.events.map((e) => e.t)).toEqual([1, 2]);
    expect(read.malformed).toEqual([]);
    expect([...read.assets.keys()]).toEqual([small]);
    expect(read.manifest.truncated?.droppedEvents).toBe(1);
  });

  it("joins lines split across stream chunks", async () => {
    const text = line(1) + line(2);
    const chunks = [...text].map((c) => Buffer.from(c));
    const result: EventCapResult = { droppedEvents: 0 };
    const out: Buffer[] = [];
    for await (const part of capEventLines(chunks, Buffer.byteLength(line(1)), result)) {
      out.push(part);
    }
    expect(Buffer.concat(out).toString()).toBe(line(1));
    expect(result).toEqual({ at: 2, droppedEvents: 1 });
  });
});
