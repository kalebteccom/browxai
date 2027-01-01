import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureHeapSnapshot,
  takeHeapSnapshot,
  resolveHeapSnapshotPath,
  defaultHeapSnapshotPath,
  writeHeapSnapshotFile,
  parseHeapSnapshot,
  queryRetainers,
  readHeapSnapshotFile,
} from "./heap.js";
import { assertHeapSnapshotReadable } from "./heap-parse.js";
import { CaptureBytesInFlight } from "../util/capture-limits.js";

type CdpCall = { method: string; params: Record<string, unknown> };

function fakeCdp() {
  const calls: CdpCall[] = [];
  const handlers: Record<string, Array<(arg: unknown) => unknown>> = {};
  const cdp = {
    send: vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return {};
    }),
    on: vi.fn((event: string, h: (arg: unknown) => unknown) => {
      (handlers[event] ??= []).push(h);
    }),
    off: vi.fn((event: string, h: (arg: unknown) => unknown) => {
      const list = handlers[event];
      if (!list) return;
      const i = list.indexOf(h);
      if (i >= 0) list.splice(i, 1);
    }),
    _emit: async (event: string, arg: unknown): Promise<void> => {
      for (const h of [...(handlers[event] ?? [])]) await h(arg);
    },
    _listenerCount: (event: string): number => (handlers[event] ?? []).length,
  };
  return { cdp, calls };
}

// Build a tiny but spec-valid V8 heap snapshot JSON in-memory. Three nodes:
//   0: object "Window"      (size 100), 1 edge -> node 1
//   1: object "Cache"       (size 50),  2 edges -> node 2, -> node 2
//   2: object "LeakyItem"   (size 20),  0 edges
//
// Node fields layout (canonical V8 order):
//   type, name, id, self_size, edge_count, trace_node_id, detachedness
// Edge fields: type, name_or_index, to_node
// to_node values are FIRST-FIELD INDEX into the flat `nodes` array (V8 quirk):
//   node 0 → 0, node 1 → 7, node 2 → 14   (nodeFieldCount = 7)
function makeFixtureSnapshot(): string {
  const nodeFields = [
    "type",
    "name",
    "id",
    "self_size",
    "edge_count",
    "trace_node_id",
    "detachedness",
  ];
  const edgeFields = ["type", "name_or_index", "to_node"];
  const nodeTypes = ["hidden", "object", "closure", "string"];
  const edgeTypes = ["context", "element", "property", "internal"];
  // strings index map: 0:"", 1:"Window", 2:"Cache", 3:"LeakyItem", 4:"items", 5:"second"
  const strings = ["", "Window", "Cache", "LeakyItem", "items", "second"];
  // type indices: "object" = 1
  // node 0: Window @ first-field-idx 0
  // node 1: Cache  @ first-field-idx 7
  // node 2: LeakyItem @ first-field-idx 14
  const nodes = [
    /* node 0 Window    */ 1, 1, 1, 100, 1, 0, 0, /* node 1 Cache     */ 1, 2, 2, 50, 2, 0, 0,
    /* node 2 LeakyItem */ 1, 3, 3, 20, 0, 0, 0,
  ];
  // edges, in node order:
  //   from node 0: -> node 1 (idx 7)
  //   from node 1: -> node 2 (idx 14), -> node 2 (idx 14)
  const edges = [
    /* Window -> Cache  */ 2, 4, 7, /* Cache  -> Leaky  */ 2, 4, 14, /* Cache  -> Leaky  */ 2, 5,
    14,
  ];
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: nodeFields,
        node_types: [nodeTypes, "string", "number", "number", "number", "number", "number"],
        edge_fields: edgeFields,
        edge_types: [edgeTypes, "string_or_number", "node"],
      },
      node_count: 3,
      edge_count: 3,
    },
    nodes,
    edges,
    strings,
  });
}

describe("takeHeapSnapshot — CDP plumbing", () => {
  it("requests HeapProfiler.takeHeapSnapshot and concatenates chunks", async () => {
    const { cdp, calls } = fakeCdp();
    // The fake CDP doesn't actually call `taken` after send; we have to
    // emit chunks before `send` resolves. Easiest: pre-stub send to emit.
    cdp.send = vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "HeapProfiler.takeHeapSnapshot") {
        await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: '{"snap' });
        await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: 'shot":1}' });
      }
      return {};
    });
    const out = await takeHeapSnapshot(cdp as never);
    expect(out).toBe('{"snapshot":1}');
    expect(calls.map((c) => c.method)).toEqual(["HeapProfiler.takeHeapSnapshot"]);
    expect(calls[0]!.params).toMatchObject({ reportProgress: false });
  });

  it("detaches the chunk listener even when the take call throws", async () => {
    const { cdp } = fakeCdp();
    cdp.send = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(takeHeapSnapshot(cdp as never)).rejects.toThrow("boom");
    expect(cdp._listenerCount("HeapProfiler.addHeapSnapshotChunk")).toBe(0);
  });
});

describe("heap snapshot size limit", () => {
  it("drops the chunks past maxBytes and refuses the snapshot", async () => {
    const { cdp } = fakeCdp();
    let seenAfterCap = 0;
    cdp.send = vi.fn(async (method: string) => {
      if (method === "HeapProfiler.takeHeapSnapshot") {
        for (let i = 0; i < 10; i++) {
          await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "x".repeat(100) });
          seenAfterCap++;
        }
      }
      return {};
    });
    await expect(takeHeapSnapshot(cdp as never, 450)).rejects.toThrow(
      /passed the 0\.0 MiB limit and was discarded.*BROWX_HEAP_SNAPSHOT_MAX_MB, up to 480 MiB/,
    );
    expect(seenAfterCap).toBe(10);
    expect(cdp._listenerCount("HeapProfiler.addHeapSnapshotChunk")).toBe(0);
  });

  it("discards a snapshot past the daemon-wide budget shared with other captures", async () => {
    const { cdp } = fakeCdp();
    const shared = new CaptureBytesInFlight(250);
    expect(shared.reserve(100)).toBe(true); // another capture holds 100
    cdp.send = vi.fn(async () => {
      for (let i = 0; i < 3; i++) {
        await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "x".repeat(100) });
      }
      return {};
    });
    await expect(takeHeapSnapshot(cdp as never, 10_000, shared)).rejects.toThrow(
      /together passed .* nothing was written/,
    );
    expect(shared.current()).toBe(100);
  });

  it("gives its bytes back to the daemon-wide budget when it finishes", async () => {
    const { cdp } = fakeCdp();
    const shared = new CaptureBytesInFlight(1000);
    cdp.send = vi.fn(async () => {
      await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "y".repeat(300) });
      return {};
    });
    await takeHeapSnapshot(cdp as never, 1000, shared);
    expect(shared.current()).toBe(0);
  });

  it("holds the global budget (including join overhead) through writeHeapSnapshotFile and releases in finally", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-heap-budget-"));
    try {
      const { cdp } = fakeCdp();
      const shared = new CaptureBytesInFlight(2000);
      const body = makeFixtureSnapshot();
      const totalBytes = Buffer.byteLength(body, "utf8");
      const mid = Math.floor(body.length / 2);
      cdp.send = vi.fn(async () => {
        await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: body.slice(0, mid) });
        await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: body.slice(mid) });
        return {};
      });

      let heldDuringWrite = 0;
      const written = await captureHeapSnapshot(
        cdp as never,
        (snapshotJson) => {
          heldDuringWrite = shared.current();
          return writeHeapSnapshotFile(
            dir,
            "heap-snapshots/snap.heapsnapshot",
            snapshotJson,
            "heap_snapshot",
          );
        },
        10_000,
        shared,
      );
      expect(written.bytes).toBe(totalBytes);
      expect(heldDuringWrite).toBe(totalBytes * 2);
      expect(shared.current()).toBe(0);

      // Even when the consumer throws, the full reservation is released.
      await expect(
        captureHeapSnapshot(
          cdp as never,
          () => {
            expect(shared.current()).toBe(totalBytes * 2);
            throw new Error("disk write failed");
          },
          10_000,
          shared,
        ),
      ).rejects.toThrow("disk write failed");
      expect(shared.current()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects before joining when the extra join reservation exceeds the global budget", async () => {
    const { cdp } = fakeCdp();
    const shared = new CaptureBytesInFlight(500);
    expect(shared.reserve(100)).toBe(true);
    cdp.send = vi.fn(async () => {
      await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "x".repeat(250) });
      return {};
    });
    const consume = vi.fn();
    await expect(captureHeapSnapshot(cdp as never, consume, 10_000, shared)).rejects.toThrow(
      /together passed .* nothing was written/,
    );
    expect(consume).not.toHaveBeenCalled();
    expect(shared.current()).toBe(100);
  });

  it("runs two snapshots of one session after each other, each with its own chunks", async () => {
    const { cdp } = fakeCdp();
    let n = 0;
    cdp.send = vi.fn(async () => {
      const id = ++n;
      await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: `<${id}` });
      await new Promise((r) => setImmediate(r));
      await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: `${id}>` });
      if (id === 1) throw new Error("first failed");
      return {};
    });
    const taken = await Promise.allSettled([1, 2, 3].map(() => takeHeapSnapshot(cdp as never)));
    expect(taken.map((t) => (t.status === "fulfilled" ? t.value : "failed"))).toEqual([
      "failed",
      "<22>",
      "<33>",
    ]);
  });

  it("keeps a snapshot of exactly maxBytes", async () => {
    const { cdp } = fakeCdp();
    cdp.send = vi.fn(async () => {
      await cdp._emit("HeapProfiler.addHeapSnapshotChunk", { chunk: "y".repeat(300) });
      return {};
    });
    expect(await takeHeapSnapshot(cdp as never, 300)).toHaveLength(300);
  });

  it("refuses to read a snapshot file over the limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "heap-cap-"));
    const file = join(dir, "big.heapsnapshot");
    writeFileSync(file, "z".repeat(2048));
    expect(() => assertHeapSnapshotReadable(file, "heap_retainers", 1024)).toThrow(
      /over the 0\.0 MiB heap snapshot limit; it was not read/,
    );
    expect(() => assertHeapSnapshotReadable(file, "heap_retainers", 4096)).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("workspace path enforcement", () => {
  it("resolveHeapSnapshotPath: rejects paths that escape the workspace", () => {
    const root = "/tmp/wsX";
    expect(() => resolveHeapSnapshotPath(root, "../outside.heapsnapshot", "heap_snapshot")).toThrow(
      /must resolve inside \$BROWX_WORKSPACE/,
    );
  });

  it("defaultHeapSnapshotPath: sessionId is sanitised + ISO timestamp", () => {
    const p = defaultHeapSnapshotPath("/tmp/ws", "agent/A?");
    expect(p.replaceAll("\\", "/")).toMatch(
      /^\/tmp\/ws\/heap-snapshots\/agent_A_-\d{4}-\d{2}-\d{2}T/,
    );
    expect(p.endsWith(".heapsnapshot")).toBe(true);
  });
});

describe("parseHeapSnapshot", () => {
  it.each([
    { name: "non-JSON input", input: "not json", error: /not valid JSON/ },
    {
      name: "missing snapshot.meta.node_fields",
      input: JSON.stringify({ snapshot: {} }),
      error: /node_fields/,
    },
    {
      name: "missing nodes/edges/strings",
      input: JSON.stringify({
        snapshot: { meta: { node_fields: ["type"], edge_fields: ["type"] } },
      }),
      error: /nodes \/ edges \/ strings/,
    },
    {
      name: "a required field missing from meta",
      input: JSON.stringify({
        snapshot: {
          meta: {
            node_fields: ["type", "name"], // missing self_size etc.
            edge_fields: ["type", "name_or_index", "to_node"],
          },
        },
        nodes: [],
        edges: [],
        strings: [],
      }),
      error: /required field/,
    },
  ])("rejects $name", ({ input, error }) => {
    expect(() => parseHeapSnapshot(input)).toThrow(error);
  });
});

describe("queryRetainers", () => {
  it("requires at least one of name/type", () => {
    const p = parseHeapSnapshot(makeFixtureSnapshot());
    expect(() => queryRetainers(p, {})).toThrow(/at least one of/);
  });

  it("matches by exact name and finds its retainer", () => {
    const p = parseHeapSnapshot(makeFixtureSnapshot());
    const r = queryRetainers(p, { name: "LeakyItem" });
    expect(r.matchCount).toBe(1);
    expect(r.sampleMatches).toEqual(["object:LeakyItem"]);
    // Cache holds LeakyItem with 2 edges; that's the only retainer.
    expect(r.retainers).toHaveLength(1);
    expect(r.retainers[0]!.retainerName).toBe("object:Cache");
    expect(r.retainers[0]!.edgesToMatches).toBe(2);
    expect(r.retainers[0]!.retainerSelfSize).toBe(50);
    // Two edges from Cache → LeakyItem produce two sample entries (cap is 5).
    expect(r.retainers[0]!.sampleHeldNodes).toEqual(["object:LeakyItem", "object:LeakyItem"]);
  });

  it("matches by substring when nameMatch is `substring`", () => {
    const p = parseHeapSnapshot(makeFixtureSnapshot());
    const r = queryRetainers(p, { name: "Leak", nameMatch: "substring" });
    expect(r.matchCount).toBe(1);
    expect(r.retainers[0]!.retainerName).toBe("object:Cache");
  });

  it("matches by type filter alone", () => {
    const p = parseHeapSnapshot(makeFixtureSnapshot());
    const r = queryRetainers(p, { type: "object" });
    // All 3 fixture nodes are type:object. Window has no retainer (root).
    // Cache is retained by Window. LeakyItem is retained by Cache.
    expect(r.matchCount).toBe(3);
    const names = r.retainers.map((row) => row.retainerName);
    expect(names).toContain("object:Window");
    expect(names).toContain("object:Cache");
  });

  it("composes name + type — both must match", () => {
    const p = parseHeapSnapshot(makeFixtureSnapshot());
    const r = queryRetainers(p, { name: "LeakyItem", type: "object" });
    expect(r.matchCount).toBe(1);
    // wrong type → no match.
    const r2 = queryRetainers(p, { name: "LeakyItem", type: "closure" });
    expect(r2.matchCount).toBe(0);
  });

  it("summary totals reflect all nodes regardless of match", () => {
    const p = parseHeapSnapshot(makeFixtureSnapshot());
    const r = queryRetainers(p, { name: "LeakyItem" });
    expect(r.summary.nodeCount).toBe(3);
    expect(r.summary.edgeCount).toBe(3);
    expect(r.summary.totalSelfSize).toBe(170); // 100 + 50 + 20
  });

  it.each([
    { label: "unbounded huge edge_count", value: 1e9 },
    { label: "negative edge_count", value: -1 },
    { label: "non-integer edge_count", value: 1.5 },
    { label: "cumulative edge_count exceeding edges length", value: 4 },
  ])("rejects malformed snapshot with $label without hanging", ({ value }) => {
    const raw = JSON.parse(makeFixtureSnapshot()) as { nodes: number[] };
    // node 0's edge_count is at index 4 in node_fields
    raw.nodes[4] = value;
    const p = parseHeapSnapshot(JSON.stringify(raw));
    expect(() => queryRetainers(p, { name: "LeakyItem" })).toThrow(/invalid edge_count/);
  });
});

describe("readHeapSnapshotFile", () => {
  it("round-trips a written snapshot", () => {
    const root = mkdtempSync(join(tmpdir(), "browx-heap-"));
    try {
      const target = join(root, "heap-snapshots", "x.heapsnapshot");
      writeHeapSnapshotFile(root, target, makeFixtureSnapshot(), "heap_snapshot");
      const { parsed, resolved } = readHeapSnapshotFile(root, target, "heap_retainers");
      expect(resolved).toBe(target);
      expect(parsed.nodes.length).toBe(21);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("throws a helpful error when the file is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "browx-heap-"));
    try {
      expect(() => readHeapSnapshotFile(root, "missing.heapsnapshot", "heap_retainers")).toThrow(
        /snapshot file not found/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
