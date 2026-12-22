// Unit tests for the HAR record/replay primitives.
//
// Strategy: a fake `BrowserContext` records every `tracing.startHar` /
// `tracing.stopHar` call and the request listeners the recording budget adds.
// The real Playwright recorder writes the file; we cover the state machine,
// the budget and the finalize step here.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newHarRecorderState,
  startHar,
  stopHar,
  defaultHarFilename,
  resolveHarPath,
  resolveHarReplayPaths,
  applyHarReplay,
  harReplayGuard,
  readHarIfSmall,
  harWritesBodies,
  drainHarWarnings,
  startSessionHar,
  closeHarRecording,
  closeWithHar,
  HAR_STOP_DEADLINE_MS,
  HAR_WRITE_DEADLINE_MS,
  finalizePendingHars,
  takeHarNotices,
  HAR_INLINE_CAP_BYTES,
} from "./har.js";
import { HarRecordingBudget, watchHarBudget } from "./har-budget.js";
import { otherHarRecordingBeside } from "./har-active.js";
import { harFinalizer } from "./har-scrub.js";
import { HAR_RECORD_MAX_ENTRIES } from "../util/capture-limits.js";

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-har-"));
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

/** Minimal fake BrowserContext — records every HAR-related call and lets a
 *  test fire context events. */
function fakeContext() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const listeners = new Map<string, Array<(arg: unknown) => void>>();
  const ctx = {
    tracing: {
      startHar: vi.fn(async (...args: unknown[]) => {
        calls.push({ method: "startHar", args });
      }),
      stopHar: vi.fn(async (...args: unknown[]) => {
        calls.push({ method: "stopHar", args });
      }),
    },
    routeFromHAR: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: "routeFromHAR", args });
    }),
    unrouteAll: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: "unrouteAll", args });
    }),
    route: vi.fn(async (...args: unknown[]) => {
      calls.push({ method: "route", args });
    }),
    on: (evt: string, fn: (arg: unknown) => void) => {
      (listeners.get(evt) ?? listeners.set(evt, []).get(evt)!).push(fn);
    },
    off: (evt: string, fn: (arg: unknown) => void) => {
      const list = listeners.get(evt) ?? [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  } as unknown as import("playwright-core").BrowserContext;
  const fire = (evt: string, arg: unknown) => {
    for (const fn of [...(listeners.get(evt) ?? [])]) fn(arg);
  };
  const listenerCount = (evt: string) => (listeners.get(evt) ?? []).length;
  return { ctx, calls, fire, listenerCount };
}

/** A fake request the budget measures. `decoded` is the body size after
 *  content decoding, read back only for a compressed response. */
function fakeRequest(
  url: string,
  sizes: { headers: number; body: number; decoded?: number; encoding?: string } = {
    headers: 100,
    body: 0,
  },
) {
  return {
    url: () => url,
    postDataBuffer: () => null,
    sizes: async () => ({
      requestHeadersSize: sizes.headers,
      responseHeadersSize: sizes.headers,
      responseBodySize: sizes.body,
      requestBodySize: 0,
    }),
    response: async () => ({
      headers: () => (sizes.encoding ? { "content-encoding": sizes.encoding } : {}),
      body: async () => Buffer.alloc(sizes.decoded ?? sizes.body),
    }),
  };
}

/** A promise with its resolver, to hold a fake call open. */
function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("defaultHarFilename", () => {
  it("uses ISO timestamp with colon/dot stripped + safe session id", () => {
    const name = defaultHarFilename("agent-a", new Date("2026-05-26T12:34:56.789Z"));
    expect(name).toBe("agent-a-2026-05-26T12-34-56-789Z.har");
  });

  it("scrubs unsafe characters in the session id", () => {
    const name = defaultHarFilename("bad/id:with*chars", new Date("2026-05-26T12:00:00.000Z"));
    expect(name).toMatch(/^bad_id_with_chars-/);
    expect(name).toMatch(/\.har$/);
  });
});

describe("resolveHarPath (workspace-rooted)", () => {
  it("resolves an explicit workspace-relative path under the workspace root", () => {
    const p = resolveHarPath(ws, "session-x", "captures/run1.har", "start_har");
    expect(p).toBe(join(ws, "captures/run1.har"));
    // parent dir is created on demand
    expect(existsSync(join(ws, "captures"))).toBe(true);
  });

  it("falls back to `<workspace>/har/<auto>.har` when no path is given", () => {
    const p = resolveHarPath(ws, "session-x", undefined, "start_har");
    expect(p.startsWith(join(ws, "har") + "/")).toBe(true);
    expect(p.endsWith(".har")).toBe(true);
    expect(existsSync(join(ws, "har"))).toBe(true);
  });

  it("rejects path traversal outside the workspace", () => {
    expect(() => resolveHarPath(ws, "s", "../escape.har", "start_har")).toThrow(
      /inside \$BROWX_WORKSPACE/,
    );
    expect(() => resolveHarPath(ws, "s", "/etc/passwd", "start_har")).toThrow(
      /inside \$BROWX_WORKSPACE/,
    );
  });
});

describe("resolveHarPath (.zip refusal)", () => {
  it("refuses a .zip path with a message that names the fix", () => {
    expect(() => resolveHarPath(ws, "s", "captures/run.zip", "start_har")).toThrow(
      /\.zip HAR path is not supported.*Use a \.har path/,
    );
    expect(() => resolveHarPath(ws, "s", "RUN.ZIP", "open_session")).toThrow(/\.zip/);
    // The parent directory is not created for a refused path.
    expect(existsSync(join(ws, "captures"))).toBe(false);
  });

  it("start_har and open_session({har}) both refuse it", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    await expect(startHar(ctx, state, ws, "s", { path: "a.zip" })).rejects.toThrow(/\.zip/);
    expect(state.active).toBe(false);
    expect(calls).toHaveLength(0);
    expect(() => resolveHarPath(ws, "s", "a.zip", "open_session")).toThrow(/Use a \.har path/);
  });
});

describe("resolveHarReplayPaths", () => {
  it("rejects empty / non-string entries", () => {
    expect(() => resolveHarReplayPaths(ws, [""], "open_session")).toThrow(
      /non-empty workspace-rooted/,
    );
  });

  it("rejects missing files (no silent fallback to network on a typo)", () => {
    expect(() => resolveHarReplayPaths(ws, ["captures/nope.har"], "open_session")).toThrow(
      /HAR replay file not found/,
    );
  });

  it("rejects path traversal outside the workspace", () => {
    expect(() => resolveHarReplayPaths(ws, ["../escape.har"], "open_session")).toThrow(
      /inside \$BROWX_WORKSPACE/,
    );
  });

  it("returns workspace-absolute paths for every entry that exists", () => {
    mkdirSync(join(ws, "captures"));
    writeFileSync(join(ws, "captures/a.har"), "{}");
    writeFileSync(join(ws, "captures/b.har"), "{}");
    const r = resolveHarReplayPaths(ws, ["captures/a.har", "captures/b.har"], "open_session");
    expect(r).toEqual([join(ws, "captures/a.har"), join(ws, "captures/b.har")]);
  });
});

describe("startHar (happy path)", () => {
  it("starts Playwright's HAR recorder and records active state", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    const r = await startHar(ctx, state, ws, "agent-a", { path: "run1.har" });
    expect(r.path).toBe(join(ws, "run1.har"));
    expect(r.mode).toBe("full");
    // No bodies unless the caller asks for them.
    expect(r.content).toBe("omit");
    expect(r.replacedPrior).toBe(false);
    expect(state.active).toBe(true);
    expect(state.path).toBe(join(ws, "run1.har"));
    expect(calls.map((c) => c.method)).toEqual(["startHar"]);
    const [path, options] = calls[0]!.args as [string, Record<string, unknown>];
    expect(path).toBe(join(ws, "run1.har"));
    expect(options).toEqual({ mode: "full", content: "omit" });
  });

  it("honours mode + content + urlFilter overrides", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    await startHar(ctx, state, ws, "agent-a", {
      path: "minimal.har",
      mode: "minimal",
      content: "attach",
      urlFilter: "**/*.api",
    });
    const [, options] = calls[0]!.args as [string, Record<string, unknown>];
    expect(options).toEqual({ mode: "minimal", content: "attach", urlFilter: "**/*.api" });
  });

  it("never removes the session's own routes", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    await startHar(ctx, state, ws, "agent-a", { path: "a.har" });
    await startHar(ctx, state, ws, "agent-a", { path: "b.har" });
    await stopHar(ctx, state);
    expect(calls.some((c) => c.method === "unrouteAll")).toBe(false);
  });

  it("names which content policies write bodies", () => {
    expect(harWritesBodies(undefined)).toBe(false);
    expect(harWritesBodies("omit")).toBe(false);
    expect(harWritesBodies("embed")).toBe(true);
    expect(harWritesBodies("attach")).toBe(true);
  });
});

describe("startHar (workspace-escape rejection)", () => {
  it("rejects a path that escapes the workspace", async () => {
    const { ctx } = fakeContext();
    const state = newHarRecorderState();
    await expect(startHar(ctx, state, ws, "s", { path: "../escape.har" })).rejects.toThrow(
      /inside \$BROWX_WORKSPACE/,
    );
    expect(state.active).toBe(false);
  });

  it("refuses to start over an active open_session recording", async () => {
    const { ctx } = fakeContext();
    const state = newHarRecorderState();
    await startSessionHar(ctx, state, {
      path: join(ws, "creation.har"),
      mode: "full",
      content: "omit",
    });
    await expect(startHar(ctx, state, ws, "s", { path: "again.har" })).rejects.toThrow(
      /wired at session creation/,
    );
  });
});

describe("startHar (re-recording within same session)", () => {
  it("stops and finalizes the prior recorder before swapping targets", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    const finalized: string[] = [];
    state.finalize = (p) => (finalized.push(p), { warning: null, done: true });
    await startHar(ctx, state, ws, "agent-a", { path: "first.har" });
    const r2 = await startHar(ctx, state, ws, "agent-a", { path: "second.har" });
    expect(r2.replacedPrior).toBe(true);
    expect(state.path).toBe(join(ws, "second.har"));
    expect(calls.map((c) => c.method)).toEqual(["startHar", "stopHar", "startHar"]);
    expect(finalized).toEqual([join(ws, "first.har")]);
    // Only the running one is left for the close-time pass.
    expect(state.paths).toEqual([join(ws, "second.har")]);
  });
});

describe("stopHar", () => {
  it("is a no-op + wasActive:false when no recorder is active", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    const r = await stopHar(ctx, state);
    expect(r.wasActive).toBe(false);
    expect(r.finalized).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("stops an open_session recording too, and writes its file", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    await startSessionHar(ctx, state, {
      path: join(ws, "creation.har"),
      mode: "full",
      content: "omit",
    });
    const r = await stopHar(ctx, state);
    expect(r).toMatchObject({ wasActive: true, nativeRecord: true, finalized: true });
    expect(calls.map((c) => c.method)).toEqual(["startHar", "stopHar"]);
    expect(state.active).toBe(false);
  });

  it("writes the file, runs finalize, keeps path discoverable and collects its warning", async () => {
    const { ctx } = fakeContext();
    const state = newHarRecorderState();
    state.finalize = () => ({ warning: "deleted", done: true });
    await startHar(ctx, state, ws, "s", { path: "run.har" });
    const r = await stopHar(ctx, state);
    expect(r.wasActive).toBe(true);
    expect(r.finalized).toBe(true);
    expect(state.path).toBe(join(ws, "run.har"));
    expect(drainHarWarnings(state)).toEqual(["deleted"]);
    expect(drainHarWarnings(state)).toEqual([]);
  });
});

describe("HAR recording budget", () => {
  it("stops the recording past the entry limit and says why", async () => {
    const { ctx, calls, fire, listenerCount } = fakeContext();
    const state = newHarRecorderState();
    await startHar(ctx, state, ws, "s", { path: "flood.har" });
    expect(listenerCount("request")).toBe(1);
    for (let i = 0; i <= HAR_RECORD_MAX_ENTRIES; i++)
      fire("request", fakeRequest(`https://a.test/${i}`));
    await vi.waitFor(() => expect(state.active).toBe(false));
    expect(calls.filter((c) => c.method === "stopHar")).toHaveLength(1);
    expect(listenerCount("request")).toBe(0);
    const [w] = drainHarWarnings(state);
    expect(w).toMatch(/stopped at the 50000 requests limit/);
  });

  it("counts response bodies when bodies are recorded, and stops past the byte limit", async () => {
    const prev = process.env.BROWX_HAR_RECORD_MAX_MB;
    process.env.BROWX_HAR_RECORD_MAX_MB = "1";
    try {
      const { ctx, fire } = fakeContext();
      const state = newHarRecorderState();
      await startHar(ctx, state, ws, "s", { path: "big.har", content: "embed" });
      for (let i = 0; i < 3; i++) {
        fire("requestfinished", fakeRequest("https://a.test/x", { headers: 10, body: 400_000 }));
      }
      await vi.waitFor(() => expect(state.active).toBe(false));
      expect(drainHarWarnings(state)[0]).toMatch(/1\.0 MiB \(BROWX_HAR_RECORD_MAX_MB\)/);
    } finally {
      if (prev === undefined) delete process.env.BROWX_HAR_RECORD_MAX_MB;
      else process.env.BROWX_HAR_RECORD_MAX_MB = prev;
    }
  });

  it("does not trip below its limits", () => {
    const budget = new HarRecordingBudget(
      { maxEntries: 10, maxBytes: 1000, maxEntryBytes: 1000 },
      () => {
        throw new Error("should not exceed");
      },
    );
    budget.add(1, 999);
    expect(budget.isExceeded()).toBe(false);
  });
});

describe("readHarIfSmall (inline-vs-path threshold)", () => {
  it("returns undefined when the file does not exist (HAR not yet finalized)", () => {
    expect(readHarIfSmall(join(ws, "missing.har"))).toBeUndefined();
  });

  it("inlines a file under the cap", () => {
    const p = join(ws, "small.har");
    const body = JSON.stringify({ log: { entries: [] } });
    writeFileSync(p, body);
    expect(readHarIfSmall(p)).toBe(body);
  });

  it("returns undefined when the file is over the inline cap", () => {
    const p = join(ws, "big.har");
    // Construct a payload safely over the cap.
    const big = "x".repeat(HAR_INLINE_CAP_BYTES + 1024);
    writeFileSync(p, big);
    expect(readHarIfSmall(p)).toBeUndefined();
  });
});

describe("applyHarReplay", () => {
  it("wires each file with notFound:fallback", async () => {
    const { ctx, calls } = fakeContext();
    mkdirSync(join(ws, "captures"));
    writeFileSync(join(ws, "captures/a.har"), "{}");
    writeFileSync(join(ws, "captures/b.har"), "{}");
    await applyHarReplay(ctx, [join(ws, "captures/a.har"), join(ws, "captures/b.har")]);
    const har = calls.filter((c) => c.method === "routeFromHAR");
    expect(har).toHaveLength(2);
    for (const c of har) {
      const [, options] = c.args as [string, Record<string, unknown>];
      expect(options.notFound).toBe("fallback");
    }
  });

  it("registers the data guard after the HAR routes by default", async () => {
    const { ctx, calls } = fakeContext();
    await applyHarReplay(ctx, [join(ws, "a.har")]);
    expect(calls.map((c) => c.method)).toEqual(["routeFromHAR", "route"]);
    expect(calls[1]!.args).toEqual(["**/*", harReplayGuard]);
  });

  it("registers no guard for scope all", async () => {
    const { ctx, calls } = fakeContext();
    await applyHarReplay(ctx, [join(ws, "a.har")], "all");
    expect(calls.map((c) => c.method)).toEqual(["routeFromHAR"]);
  });

  it("registers nothing for no files", async () => {
    const { ctx, calls } = fakeContext();
    await applyHarReplay(ctx, []);
    expect(calls).toEqual([]);
  });
});

// The guard runs before the HAR routes. A data or static request falls back
// into them; a page, iframe, script or worker request goes to the network.
describe("harReplayGuard", () => {
  function fakeRoute(resourceType: string) {
    const route = {
      request: () => ({ resourceType: () => resourceType }),
      fallback: vi.fn(async () => undefined),
      continue: vi.fn(async () => undefined),
    };
    return route;
  }

  it.each([
    "xhr",
    "fetch",
    "eventsource",
    "image",
    "media",
    "font",
    "stylesheet",
    "texttrack",
    "manifest",
  ])("falls back into the HAR for %s", async (type) => {
    const route = fakeRoute(type);
    await harReplayGuard(route as never);
    expect(route.fallback).toHaveBeenCalledTimes(1);
    expect(route.continue).not.toHaveBeenCalled();
  });

  it.each(["document", "script", "other", "websocket", "ping", ""])(
    "sends %s to the network",
    async (type) => {
      const route = fakeRoute(type);
      await harReplayGuard(route as never);
      expect(route.continue).toHaveBeenCalledTimes(1);
      expect(route.fallback).not.toHaveBeenCalled();
    },
  );
});

describe("HAR budget counts decoded bodies", () => {
  it("stops a recording on one compressed response that decodes past the single-response limit", async () => {
    const { ctx, fire } = fakeContext();
    const state = newHarRecorderState();
    await startHar(ctx, state, ws, "s", { path: "bomb.har", content: "attach" });
    // A few KiB on the wire, 65 MiB decoded.
    fire(
      "requestfinished",
      fakeRequest("https://a.test/bomb", {
        headers: 10,
        body: 4096,
        decoded: 65 * 1024 * 1024,
        encoding: "gzip",
      }),
    );
    await vi.waitFor(() => expect(state.active).toBe(false));
    expect(drainHarWarnings(state)[0]).toMatch(/64\.0 MiB single-response limit/);
  });

  it("counts headers and wire size when a compressed body cannot be read back", async () => {
    const { ctx, fire } = fakeContext();
    const budget = new HarRecordingBudget(
      { maxEntries: 10, maxBytes: 1_000_000, maxEntryBytes: 1_000_000 },
      () => undefined,
    );
    watchHarBudget(ctx, budget, "attach");
    fire("requestfinished", {
      ...fakeRequest("https://a.test/gone", { headers: 10, body: 4096 }),
      response: async () => ({
        headers: () => ({ "content-encoding": "gzip" }),
        body: async () => Promise.reject(new Error("No resource with given identifier found")),
      }),
    });
    await vi.waitFor(() => expect(budget.bytes).toBe(10 + 10 + 4096));
  });

  it("does not record WebSocket frames", async () => {
    const { ctx } = fakeContext();
    delete process.env.PLAYWRIGHT_HAR_NO_WEBSOCKET_FRAMES;
    await startHar(ctx, newHarRecorderState(), ws, "s", { path: "ws.har" });
    expect(process.env.PLAYWRIGHT_HAR_NO_WEBSOCKET_FRAMES).toBe("1");
  });

  it("creates the HAR file owner-only before Playwright writes it", async () => {
    const { ctx } = fakeContext();
    const r = await startHar(ctx, newHarRecorderState(), ws, "s", { path: "mode.har" });
    if (process.platform !== "win32") expect(statSync(r.path).mode & 0o777).toBe(0o600);
  });

  it("puts a budget stop on the next ActionResult once", async () => {
    const { ctx, fire } = fakeContext();
    const state = newHarRecorderState();
    await startHar(ctx, state, ws, "s", { path: "n.har" });
    for (let i = 0; i <= HAR_RECORD_MAX_ENTRIES; i++)
      fire("request", fakeRequest(`https://a.test/${i}`));
    await vi.waitFor(() => expect(state.active).toBe(false));
    expect(takeHarNotices(state)).toHaveLength(1);
    expect(takeHarNotices(state)).toEqual([]);
    // stop_har / close_session still see it.
    expect(drainHarWarnings(state)).toHaveLength(1);
  });
});

describe("a recording that does not start", () => {
  const failing = () => {
    const f = fakeContext();
    (f.ctx.tracing.startHar as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("Target page, context or browser has been closed"),
    );
    return f;
  };

  it("keeps the file already at the path and queues nothing for the close-time scrub", async () => {
    const { ctx, listenerCount } = failing();
    const old = JSON.stringify({ log: { entries: [] } });
    writeFileSync(join(ws, "old.har"), old);
    const state = newHarRecorderState();
    state.finalize = harFinalizer(ws, null, false);
    await expect(startHar(ctx, state, ws, "s", { path: "old.har" })).rejects.toThrow(/closed/);
    expect(state.active).toBe(false);
    expect(state.path).toBeUndefined();
    expect(listenerCount("request")).toBe(0);
    expect(finalizePendingHars(state)).toEqual([]);
    expect(readFileSync(join(ws, "old.har"), "utf8")).toBe(old);
  });

  it("leaves no empty file behind when there was none", async () => {
    const { ctx } = failing();
    const state = newHarRecorderState();
    await expect(startHar(ctx, state, ws, "s", { path: "new.har" })).rejects.toThrow(/closed/);
    expect(existsSync(join(ws, "new.har"))).toBe(false);
  });

  it("empties an existing file only after the recorder has started", async () => {
    const { ctx } = fakeContext();
    const file = join(ws, "again.har");
    writeFileSync(file, "previous");
    let atStart: string | undefined;
    vi.mocked(ctx.tracing.startHar).mockImplementationOnce(async () => {
      atStart = readFileSync(file, "utf8");
      return undefined as never;
    });
    await startHar(ctx, newHarRecorderState(), ws, "s", { path: "again.har" });
    expect(atStart).toBe("previous");
    expect(readFileSync(file, "utf8")).toBe("");
  });
});

describe("the list of unfinished recordings", () => {
  it("holds a recording from its start until its file is handled", async () => {
    const beside = join(ws, "beside.har");
    const state = newHarRecorderState();
    let done = false;
    state.finalize = () => ({ warning: null, done });
    const { ctx } = fakeContext();
    await startHar(ctx, state, ws, "s", { path: "a.har" });
    expect(otherHarRecordingBeside(beside)).toBe(true);
    // Its own file does not count as another recording.
    expect(otherHarRecordingBeside(join(ws, "a.har"))).toBe(false);
    await stopHar(ctx, state);
    expect(otherHarRecordingBeside(beside)).toBe(true);
    finalizePendingHars(state);
    expect(otherHarRecordingBeside(beside)).toBe(false);
    done = true;
    await startHar(ctx, state, ws, "s", { path: "a.har" });
    await stopHar(ctx, state);
    expect(otherHarRecordingBeside(beside)).toBe(false);
  });

  it("drops a recording that did not start", async () => {
    const { ctx } = fakeContext();
    vi.mocked(ctx.tracing.startHar).mockRejectedValueOnce(new Error("closed"));
    const start = startHar(ctx, newHarRecorderState(), ws, "s", { path: "a.har" });
    await expect(start).rejects.toThrow("closed");
    expect(otherHarRecordingBeside(join(ws, "beside.har"))).toBe(false);
  });
});

describe("HAR teardown ordering", () => {
  it("a stop_har racing the teardown stops Playwright's recorder once and scrubs once", async () => {
    const { ctx, calls } = fakeContext();
    const hold = deferred();
    (ctx.tracing.stopHar as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      calls.push({ method: "stopHar", args: [] });
      await hold.promise;
    });
    const state = newHarRecorderState();
    const finalized: string[] = [];
    state.finalize = (p) => (finalized.push(p), { warning: null, done: true });
    await startHar(ctx, state, ws, "s", { path: "race.har" });
    const agentStop = stopHar(ctx, state);
    const teardown = closeHarRecording(state);
    hold.resolve();
    await Promise.all([agentStop, teardown]);
    expect(calls.filter((c) => c.method === "stopHar")).toHaveLength(1);
    expect(finalized).toEqual([join(ws, "race.har")]);
    expect(state.active).toBe(false);
    expect(state.paths).toEqual([]);
  });

  it("teardown stops a running recording itself, before the context closes", async () => {
    const { ctx, calls } = fakeContext();
    const state = newHarRecorderState();
    const finalized: string[] = [];
    state.finalize = (p) => (finalized.push(p), { warning: null, done: true });
    await startHar(ctx, state, ws, "s", { path: "run.har" });
    await closeHarRecording(state);
    expect(calls.map((c) => c.method)).toEqual(["startHar", "stopHar"]);
    expect(finalized).toEqual([join(ws, "run.har")]);
  });

  it("a budget stop that fires during teardown is awaited, and nothing stops twice", async () => {
    const { ctx, calls, fire } = fakeContext();
    const hold = deferred();
    (ctx.tracing.stopHar as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      calls.push({ method: "stopHar", args: [] });
      await hold.promise;
    });
    const state = newHarRecorderState();
    let scrubbed = 0;
    state.finalize = () => (scrubbed++, { warning: null, done: true });
    await startHar(ctx, state, ws, "s", { path: "b.har" });
    for (let i = 0; i <= HAR_RECORD_MAX_ENTRIES; i++)
      fire("request", fakeRequest(`https://a.test/${i}`));
    const teardown = closeHarRecording(state);
    let done = false;
    void teardown.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    hold.resolve();
    await teardown;
    expect(calls.filter((c) => c.method === "stopHar")).toHaveLength(1);
    expect(scrubbed).toBe(1);
  });

  it("keeps a path whose file was not written yet for the close-time pass, which scrubs it", async () => {
    const { ctx } = fakeContext();
    const state = newHarRecorderState();
    let written = false;
    const seen: string[] = [];
    state.finalize = (p) => {
      seen.push(p);
      return written ? { warning: "scrubbed late", done: true } : { warning: null, done: false };
    };
    await startHar(ctx, state, ws, "s", { path: "late.har" });
    await stopHar(ctx, state);
    expect(state.paths).toEqual([join(ws, "late.har")]);
    written = true;
    expect(finalizePendingHars(state)).toEqual(["scrubbed late"]);
    expect(state.paths).toEqual([]);
    expect(seen).toHaveLength(2);
  });
});

describe("a page that holds the recorder's stop", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const RAW = JSON.stringify({
    log: { entries: [{ request: { headers: [{ name: "Cookie", value: "sid=abc123" }] } }] },
  });

  /** A running recording whose stop waits for `release`, then writes the raw
   *  file, as Playwright's does once the browser has closed. */
  async function heldRecording(content: "omit" | "attach" = "omit") {
    const { ctx, calls } = fakeContext();
    const hold = deferred();
    const path = join(ws, "held.har");
    vi.mocked(ctx.tracing.stopHar).mockImplementation(async () => {
      calls.push({ method: "stopHar", args: [] });
      await hold.promise;
      writeFileSync(path, RAW);
    });
    const state = newHarRecorderState();
    state.finalize = harFinalizer(ws, null, false);
    await startHar(ctx, state, ws, "s", { path: "held.har", content });
    return { ctx, calls, state, path, release: () => hold.resolve() };
  }

  it("stop_har returns at its deadline, start_har refuses, and the late file is scrubbed", async () => {
    const { ctx, calls, state, path, release } = await heldRecording();
    const stop = stopHar(ctx, state, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(await stop).toMatchObject({ wasActive: true, finalized: false, pending: true });
    const again = expect(startHar(ctx, state, ws, "s", { path: "next.har" })).rejects.toThrow(
      /start_har: HAR recording to ".*held\.har" has not stopped yet/,
    );
    await vi.advanceTimersByTimeAsync(HAR_STOP_DEADLINE_MS);
    await again;
    expect(calls.map((c) => c.method)).toEqual(["startHar", "stopHar"]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(readFileSync(path, "utf8")).not.toContain("abc123");
    expect(state).toMatchObject({ active: false, paths: [] });
    expect(state.stopping).toBeUndefined();
  });

  it("teardown closes the browser at the deadline, then scrubs what the close wrote", async () => {
    const { state, path, release } = await heldRecording();
    let closed = false;
    const teardown = closeWithHar(state, async () => {
      closed = true;
      release();
    });
    await vi.advanceTimersByTimeAsync(HAR_STOP_DEADLINE_MS - 1);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toBe(true);
    expect(await teardown).toEqual([]);
    expect(readFileSync(path, "utf8")).not.toContain("abc123");
    expect(state.paths).toEqual([]);
  });

  it("teardown ends with a warning when the file is never written, and scrubs a late one", async () => {
    const { state, path, release } = await heldRecording("attach");
    const beside = join(ws, "beside.har");
    const teardown = closeWithHar(state, async () => undefined);
    await vi.advanceTimersByTimeAsync(HAR_STOP_DEADLINE_MS + HAR_WRITE_DEADLINE_MS);
    const warnings = await teardown;
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /held\.har" was still not written .*it and the body files next to it may hold cookies/,
    );
    expect(drainHarWarnings(state)).toEqual(warnings);
    // Its body files are still wanted, so no other scrub may delete them.
    expect(otherHarRecordingBeside(beside)).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(readFileSync(path, "utf8")).not.toContain("abc123");
    expect(otherHarRecordingBeside(beside)).toBe(false);
  });

  it("warns about body files when the stop of an attach recording fails", async () => {
    const { ctx } = fakeContext();
    vi.mocked(ctx.tracing.stopHar).mockRejectedValue(new Error("disk full"));
    const state = newHarRecorderState();
    state.finalize = harFinalizer(ws, null, false);
    await startHar(ctx, state, ws, "s", { path: "failed.har", content: "attach" });
    const warnings = await closeWithHar(state, async () => undefined);
    expect(warnings[0]).toMatch(/could not be stopped cleanly\. Body files .* may be unmasked/);
    expect(existsSync(join(ws, "failed.har"))).toBe(false);
  });
});
