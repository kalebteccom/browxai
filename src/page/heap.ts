// V8 heap snapshots — capability `action` (writes a file).
//
// "This page slowly leaks memory — what's holding the old DOM tree alive?"
// has no diagnostic surface in browxai's read-only tools: a screenshot /
// snapshot / network slice shows what's on the page now, not what's still
// retained from a previous state. CDP `HeapProfiler.takeHeapSnapshot`
// produces a V8 heap snapshot blob — the same `.heapsnapshot` format
// chrome://inspect's Memory tab consumes — that lets the agent ask
// "who points to objects named X / typed Y" against the live VM.
//
// Two tools, one lifecycle (no start/stop — a snapshot is a single
// point-in-time capture, not a recording window):
//   - heap_snapshot({path?})         → write a snapshot file under
//                                       `<workspace>/heap-snapshots/<id>-<ts>.heapsnapshot`.
//                                       Default path is in the workspace,
//                                       explicit `path` is enforced inside
//                                       the workspace.
//   - heap_retainers({snapshotPath,  → parse a written snapshot and return
//                     query, …})       top retainers of nodes matching the
//                                       query (against node name OR class
//                                       constructor name). Pure file read +
//                                       in-process parse — no CDP touch.
//
// CDP delivers the snapshot as a stream of `HeapProfiler.addHeapSnapshotChunk`
// events fired during `HeapProfiler.takeHeapSnapshot`. The chunks are JSON
// fragments that, concatenated in order, form the complete `.heapsnapshot`
// JSON document. We buffer them and write at end — same pattern as
// `src/page/perf.ts`'s `Tracing.dataCollected` → `tracingComplete` flow,
// but without a long-running state-machine (a snapshot is one-shot).

import type { CDPSession } from "playwright-core";
import {
  HEAP_SNAPSHOT_MAX_MB_ENV,
  MAX_CAPTURE_LIMITS_MB,
  captureBytesInFlight,
  captureLimitsFrom,
  mib,
  raiseHint,
  type CaptureBytesInFlight,
} from "../util/capture-limits.js";

// Public surface preserved at this path: the `.heapsnapshot` on-disk helpers
// (path guard, default-path, write/read) and the pure parse + retainer query
// now live in a sibling leaf (heap-parse.ts), but every importer + colocated
// test still resolves them through `heap.js`. heap.ts itself owns only the CDP
// snapshot lifecycle below — `memory-diff.ts` reuses the parser without
// dragging in CDP state.
export {
  resolveHeapSnapshotPath,
  defaultHeapSnapshotPath,
  writeHeapSnapshotFile,
  parseHeapSnapshot,
  readHeapSnapshotFile,
  queryRetainers,
} from "./heap-parse.js";
export type {
  HeapSnapshotSummary,
  HeapRetainerRow,
  HeapRetainersResult,
  HeapRetainersQuery,
} from "./heap-parse.js";

function heapOverLimitError(
  over: "session" | "global",
  maxBytes: number,
  globalMaxBytes: number,
): Error {
  if (over === "global") {
    return new Error(
      `heap_snapshot: heap snapshots and traces running in this server together passed ${mib(globalMaxBytes)}, so the snapshot was discarded and nothing was written. Try again when the other captures finish.`,
    );
  }
  return new Error(
    `heap_snapshot: the snapshot passed the ${mib(maxBytes)} limit and was discarded, nothing was written. ` +
      raiseHint(HEAP_SNAPSHOT_MAX_MB_ENV, MAX_CAPTURE_LIMITS_MB.heapSnapshot),
  );
}

/** The snapshot stream running on each CDP session. */
const streamOf = new WeakMap<CDPSession, Promise<unknown>>();

/** Run `take` once the session's earlier snapshot has stopped streaming. Chunk
 *  events carry no id, so two snapshots at once would each collect both. */
function afterEarlierStream<T>(cdp: CDPSession, take: () => Promise<T>): Promise<T> {
  const run = (streamOf.get(cdp) ?? Promise.resolve()).then(take);
  streamOf.set(
    cdp,
    run.catch(() => undefined),
  );
  return run;
}

/** Take a V8 heap snapshot on `cdp` and hand the joined JSON string to
 *  `consume` while holding the global capture budget through both the chunk
 *  join (counted as an extra 1x reservation) and the consumer (disk write).
 *  Always detaches its CDP listener and releases its reservation in `finally`. */
export async function captureHeapSnapshot<T>(
  cdp: CDPSession,
  consume: (snapshotJson: string) => T | Promise<T>,
  maxBytes: number = captureLimitsFrom().heapSnapshotBytes,
  inFlight: CaptureBytesInFlight = captureBytesInFlight,
): Promise<T> {
  let chunks: string[] = [];
  let bytes = 0;
  let over: "session" | "global" | null = null;
  const onChunk = (e: { chunk: string }) => {
    if (over || typeof e?.chunk !== "string") return;
    const n = Buffer.byteLength(e.chunk, "utf8");
    if (bytes + n > maxBytes) over = "session";
    else if (!inFlight.reserve(n)) over = "global";
    if (over) {
      chunks = [];
      inFlight.release(bytes);
      return;
    }
    bytes += n;
    chunks.push(e.chunk);
  };
  await afterEarlierStream(cdp, async () => {
    cdp.on("HeapProfiler.addHeapSnapshotChunk", onChunk);
    let sendFailed = false;
    try {
      // `reportProgress:false`: we do not need progress events, just the
      // chunks. `captureNumericValue` is omitted; the default snapshot covers
      // what a retainer query needs (we do not read primitive values).
      await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
    } catch (err) {
      sendFailed = true;
      throw err;
    } finally {
      cdp.off("HeapProfiler.addHeapSnapshotChunk", onChunk);
      if (sendFailed && !over) inFlight.release(bytes);
    }
  });
  if (over) throw heapOverLimitError(over, maxBytes, inFlight.max);

  // Joining `chunks` into one string (and UTF-8 encoding it on write) holds a
  // second copy in RAM, so count the join as an extra 1x while held.
  let held = bytes;
  if (bytes > 0) {
    if (!inFlight.reserve(bytes)) {
      chunks = [];
      inFlight.release(held);
      throw heapOverLimitError("global", maxBytes, inFlight.max);
    }
    held += bytes;
  }
  try {
    const joined = chunks.join("");
    chunks = [];
    return await consume(joined);
  } finally {
    inFlight.release(held);
  }
}

/** Take a V8 heap snapshot on `cdp`. Returns the full snapshot JSON as a
 *  string (the format chrome://inspect's Memory tool consumes). Buffers
 *  `HeapProfiler.addHeapSnapshotChunk` events fired during
 *  `HeapProfiler.takeHeapSnapshot`. Detaches its listeners on return with
 *  no leak across calls.
 *
 *  The page decides its heap size, so the chunks are counted as they arrive.
 *  Past `maxBytes` the chunks are dropped, the rest of the stream is ignored,
 *  and the call throws once Chromium finishes: nothing is joined or written. */
export async function takeHeapSnapshot(
  cdp: CDPSession,
  maxBytes: number = captureLimitsFrom().heapSnapshotBytes,
  inFlight: CaptureBytesInFlight = captureBytesInFlight,
): Promise<string> {
  return captureHeapSnapshot(cdp, (snapshotJson) => snapshotJson, maxBytes, inFlight);
}
