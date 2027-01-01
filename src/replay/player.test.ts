// Unit coverage for the player's pure half (RFC 0007 P2): the timeline model,
// step indexing, jump-to-failure, the browser-side artifact reader and the
// rrweb envelope adapter. The rendering half is covered by
// test/keystone/replay-player.keystone.test.ts, which opens the BUILT file in a
// real browser — a jsdom assertion about innerHTML would prove nothing about
// whether the replay actually renders.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { writeArtifact, zipBuild, sha256 } from "./artifact.js";
import type { ReplayEvent, ReplayManifest } from "./schema.js";
import {
  buildTimeline,
  findFirstFailure,
  healthOf,
  idleAt,
  seekForKey,
  stepIndexAt,
  DEFAULT_IDLE_GAP_MS,
} from "./player/model.js";
import { moveIndex } from "./player/dom.js";
import { fitScale } from "./player/stage-fit.js";
import { createViewState, formatView, parseView } from "./player/view-state.js";
import { openArtifact, parseEventLine, ArtifactOpenError } from "./player/artifact-open.js";
import {
  domPayloads,
  dropHostHints,
  isPlayable,
  ReplayStage,
  type RrwebGlobal,
  type RrwebMeta,
} from "./player/replay-stage.js";

const CLOCK_ORIGIN = 1_700_000_000_000;

function ev(t: number, type: string, payload: unknown, v = 1): ReplayEvent {
  return { t, type, v, payload };
}

function rrweb(t: number, rrwebType: number): ReplayEvent {
  return ev(t, "dom/rrweb", { type: rrwebType, timestamp: CLOCK_ORIGIN + t, data: {} });
}

/** A realistic log: two actions, a passing assertion, a failing one, an
 *  annotation span, a DOM stream, and one event type this build has never
 *  heard of. */
function sampleEvents(): ReplayEvent[] {
  return [
    rrweb(0, 4),
    rrweb(5, 2),
    ev(10, "annotate/span", { label: "AC-1", phase: "start", note: "checkout" }),
    ev(20, "action/call", { tool: "navigate", args: { url: "https://example.test/" } }),
    ev(60, "action/result", { tool: "navigate", ok: true }),
    rrweb(70, 3),
    ev(100, "action/call", { tool: "fill", args: { value: "x" } }),
    ev(140, "action/result", { tool: "fill", ok: false, error: "element detached" }),
    ev(150, "action/call", { tool: "verify_text", args: { text: "Saved" } }),
    ev(180, "assert/result", { tool: "verify_text", ok: true }),
    ev(200, "action/call", { tool: "verify_visible", args: {} }),
    ev(240, "assert/result", {
      tool: "verify_visible",
      ok: false,
      expected: "visible",
      actual: "hidden",
      failure: { kind: "not-visible", expected: "visible", actual: "hidden" },
    }),
    ev(250, "annotate/span", { label: "AC-1", phase: "end" }),
    ev(260, "console/message", { type: "error", text: "boom" }),
    // The forward-compatibility case: a type from a browxai that does not exist
    // yet, carrying a payload shape this build cannot interpret.
    ev(270, "telemetry/flamechart", { frames: [1, 2, 3], nested: { deep: true } }, 7),
    ev(280, "framework/redux-action", { type: "cart/add" }),
  ];
}

describe("player timeline model", () => {
  it("pairs each call with its result, derives before/after, and marks each step by kind", () => {
    const model = buildTimeline(sampleEvents());
    expect(model.steps.map((s) => s.tool)).toEqual([
      "navigate",
      "fill",
      "verify_text",
      "verify_visible",
    ]);
    const [navigate, fill] = model.steps;
    expect(navigate).toMatchObject({ kind: "action", ok: true, before: 20, after: 60 });
    expect(fill).toMatchObject({ kind: "action", ok: false, before: 100, after: 140 });
    expect(model.steps[3]).toMatchObject({
      kind: "assert",
      ok: false,
      before: 200,
      after: 240,
      expected: "visible",
      actual: "hidden",
    });
    expect(model.duration).toBe(280);
    // Each step is marked on the strip with the kind it colours by.
    const kinds = model.markers.filter((m) => m.kind !== "unknown").map((m) => m.kind);
    expect(kinds).toEqual(["action", "action-failed", "assert-pass", "assert-fail"]);
  });

  it("leaves a call with no result as a step with no verdict", () => {
    const model = buildTimeline([
      ev(0, "action/call", { tool: "click" }),
      ev(10, "action/call", { tool: "wait_for" }),
      ev(50, "action/result", { tool: "wait_for", ok: true }),
    ]);
    // Only the resulted tool becomes a step; the orphan click is simply not
    // marked as having succeeded, which is the honest reading of the log.
    expect(model.steps).toHaveLength(1);
    expect(model.steps[0]).toMatchObject({ tool: "wait_for", ok: true, before: 10 });
  });

  it("closes annotation spans on their end phase and runs an open span to the end", () => {
    const model = buildTimeline(sampleEvents());
    expect(model.spans).toEqual([
      { label: "AC-1", from: 10, to: 250, open: false, note: "checkout" },
    ]);

    const open = buildTimeline([
      ev(0, "annotate/span", { label: "AC-9", phase: "start" }),
      ev(900, "console/message", { type: "log", text: "still going" }),
    ]);
    expect(open.spans[0]).toMatchObject({ label: "AC-9", from: 0, to: 900, open: true });
  });

  it("finds the dead air between events so playback can skip it", () => {
    const gap = DEFAULT_IDLE_GAP_MS + 500;
    const model = buildTimeline([ev(0, "console/message", {}), ev(gap, "console/message", {})]);
    expect(model.idle).toEqual([{ from: 0, to: gap }]);
    expect(idleAt(model, 100)).toEqual({ from: 0, to: gap });
    expect(idleAt(model, gap)).toBeUndefined();
  });

  it("resolves the playhead to the step it is inside", () => {
    const model = buildTimeline(sampleEvents());
    expect(stepIndexAt(model, 0)).toBe(-1);
    expect(stepIndexAt(model, 30)).toBe(0);
    expect(stepIndexAt(model, 145)).toBe(1);
    expect(stepIndexAt(model, 10_000)).toBe(3);
  });
});

describe("keyboard", () => {
  it("moves the playhead from the strip and keeps it inside the recording", () => {
    expect(seekForKey("ArrowRight", 5000, 20_000)).toBe(5200);
    expect(seekForKey("ArrowLeft", 5000, 20_000)).toBe(4800);
    expect(seekForKey("PageUp", 5000, 20_000)).toBe(7000);
    expect(seekForKey("Home", 5000, 20_000)).toBe(0);
    expect(seekForKey("End", 5000, 20_000)).toBe(20_000);
    expect(seekForKey("ArrowLeft", 50, 20_000)).toBe(0);
    expect(seekForKey("ArrowRight", 19_990, 20_000)).toBe(20_000);
    // A short recording still moves by a step a person can see.
    expect(seekForKey("ArrowRight", 0, 1000)).toBe(100);
    for (const key of ["a", "Tab", "toString"]) expect(seekForKey(key, 0, 1000)).toBeUndefined();
  });

  it("moves between rows and tabs without leaving the list", () => {
    expect(moveIndex("ArrowDown", 0, 3, "vertical")).toBe(1);
    expect(moveIndex("ArrowDown", 2, 3, "vertical")).toBe(2);
    expect(moveIndex("ArrowUp", 0, 3, "vertical")).toBe(0);
    expect(moveIndex("End", 0, 3, "vertical")).toBe(2);
    expect(moveIndex("ArrowRight", 0, 3, "horizontal")).toBe(1);
    expect(moveIndex("ArrowRight", 0, 3, "vertical")).toBeUndefined();
    expect(moveIndex("ArrowDown", 0, 0, "vertical")).toBeUndefined();
  });
});

describe("the view in the URL", () => {
  it("round-trips the tab, the time and the filter choices", () => {
    const view = { tab: "console", t: "1200", status: "failed", level: "a&b=#c d" };
    expect(parseView(`#${formatView(view)}`)).toEqual(view);
  });

  it("round-trips the playback speed and Skip idle", () => {
    const view = { speed: "4", idle: "skip" };
    expect(parseView(`#${formatView(view)}`)).toEqual(view);
  });

  // Typed text can be sensitive, and a copied link carries the URL.
  it("keeps filter text out of the URL, in both directions", () => {
    expect(formatView({ tab: "network", net: "token", log: "secret" })).toBe("tab=network");
    expect(parseView("#net=token&log=secret")).toEqual({});
  });

  it("writes nothing for a default view and ignores keys it does not own", () => {
    expect(formatView({})).toBe("");
    expect(formatView({ tab: "", level: "" })).toBe("");
    expect(parseView("")).toEqual({});
    expect(parseView("#other=1&__proto__=x&tab=ws")).toEqual({ tab: "ws" });
  });

  it("caps a long value", () => {
    expect(parseView(`#tab=${"x".repeat(5000)}`).tab).toHaveLength(200);
  });

  it("writes a change to the fragment once, and reads a fragment the person changed", () => {
    const written: string[] = [];
    const timers: Array<() => void> = [];
    const handlers: Array<() => void> = [];
    const location = { href: "file:///r/replay.html", hash: "" };
    const win = {
      location,
      history: { replaceState: (_s: unknown, _t: string, url: string) => written.push(url) },
      addEventListener: (_type: string, fn: () => void) => handlers.push(fn),
      setTimeout: (fn: () => void) => timers.push(fn),
      clearTimeout: () => undefined,
    };
    const view = createViewState(win as unknown as Window);
    view.set("tab", "ws");
    view.set("t", "40");
    expect(timers).toHaveLength(1);
    timers[0]?.();
    expect(written).toEqual(["file:///r/replay.html#tab=ws&t=40"]);

    let told = 0;
    const stop = view.onNavigate(() => (told += 1));
    location.hash = "#tab=console";
    handlers.forEach((fn) => fn());
    expect([view.get("tab"), view.get("t"), told]).toEqual(["console", "", 1]);
    stop();
    handlers.forEach((fn) => fn());
    expect(told).toBe(1);
  });
});

describe("the filter text of a view", () => {
  it("is kept in the history entry and read back from it", () => {
    const written: Array<[unknown, string]> = [];
    const timers: Array<() => void> = [];
    const win = {
      location: { href: "file:///r/replay.html#tab=console", hash: "#tab=console" },
      history: {
        state: { log: "kept", tab: "ws" },
        replaceState: (state: unknown, _t: string, url: string) => written.push([state, url]),
      },
      addEventListener: () => undefined,
      setTimeout: (fn: () => void) => timers.push(fn),
      clearTimeout: () => undefined,
    };
    const view = createViewState(win as unknown as Window);
    expect([view.get("log"), view.get("tab")]).toEqual(["kept", "console"]);
    view.set("net", "token");
    timers[0]?.();
    expect(written).toEqual([[{ net: "token", log: "kept" }, "file:///r/replay.html#tab=console"]]);
  });
});

describe("stage fit", () => {
  it("shrinks a page wider than the stage and never enlarges one", () => {
    expect(fitScale(960, 1280)).toBe(0.75);
    expect(fitScale(1600, 1280)).toBe(1);
    expect(fitScale(0, 1280)).toBe(1);
    expect(fitScale(960, Number.NaN)).toBe(1);
  });
});

describe("jump to failure", () => {
  it.each<[string, () => ReplayEvent[], Record<string, unknown> | undefined]>([
    [
      // `fill` failed at t=140, the assertion at t=240. The assertion is the
      // reviewer's acceptance criterion; an action failure is often a retry.
      "prefers the first failed assertion over an earlier failed action",
      sampleEvents,
      { tool: "verify_visible", after: 240 },
    ],
    [
      "falls back to the first failed action when nothing asserted",
      () => [
        ev(0, "action/call", { tool: "click" }),
        ev(10, "action/result", { tool: "click", ok: true }),
        ev(20, "action/call", { tool: "fill" }),
        ev(30, "action/result", { tool: "fill", ok: false, error: "gone" }),
      ],
      { tool: "fill", error: "gone" },
    ],
    [
      "reports nothing on a clean run",
      () => [
        ev(0, "action/call", { tool: "click" }),
        ev(10, "action/result", { tool: "click", ok: true }),
      ],
      undefined,
    ],
  ])("%s", (_label, events, expected) => {
    const failure = findFirstFailure(buildTimeline(events()));
    if (expected === undefined) expect(failure).toBeUndefined();
    else expect(failure).toMatchObject(expected);
  });
});

describe("forward compatibility — an unknown event type", () => {
  it("becomes an unknown marker and never a step, a span or a DOM event", () => {
    const model = buildTimeline(sampleEvents());
    expect(model.unknownTypes).toEqual([{ type: "telemetry/flamechart", count: 1, firstT: 270 }]);
    const unknown = model.markers.filter((m) => m.kind === "unknown");
    expect(unknown).toEqual([{ t: 270, kind: "unknown", label: "telemetry/flamechart" }]);
    expect(model.steps.some((s) => s.tool.includes("flamechart"))).toBe(false);
    // `framework/redux-action` is in the schema's union with no v1 panel. It is
    // known, so the exact list above leaves it out.
  });

  it("survives a known type whose payload is the wrong shape entirely", () => {
    const model = buildTimeline([
      ev(0, "action/result", "not-an-object"),
      ev(10, "assert/result", null),
      ev(20, "annotate/span", 42),
      ev(30, "dom/rrweb", undefined),
      { t: 40, type: "action/call", v: 1, payload: { tool: 99 } },
    ]);
    expect(model.steps.map((s) => s.tool)).toEqual(["(unnamed)", "(unnamed)"]);
    expect(model.steps.every((s) => s.ok === undefined)).toBe(true);
    expect(model.spans).toEqual([]);
  });

  it("keeps a negative or non-numeric t from corrupting the timeline", () => {
    const model = buildTimeline([
      { t: -50, type: "console/message", v: 1, payload: {} },
      { t: Number.NaN, type: "console/message", v: 1, payload: {} },
      ev(120, "console/message", {}),
    ]);
    expect(model.duration).toBe(120);
    expect(model.idle).toEqual([]);
  });
});

describe("health reporting", () => {
  const manifest = (extra: Partial<ReplayManifest> = {}): ReplayManifest => ({
    schemaVersion: 1,
    sessionId: "s",
    clockOrigin: CLOCK_ORIGIN,
    tier: "replay",
    browxaiVersion: "0.10.0",
    engine: "chromium",
    counts: {},
    eventsDigest: "deadbeef",
    ...extra,
  });

  it("carries truncation through verbatim — the player must say it out loud", () => {
    const cut = { at: 900, reason: "size-cap" as const, droppedEvents: 412 };
    const health = healthOf(manifest({ truncated: cut }), buildTimeline(sampleEvents()), true);
    expect(health.truncated).toEqual(cut);
  });

  it("surfaces malformed lines and an unverified digest", () => {
    const model = buildTimeline(sampleEvents(), { malformed: 3 });
    const health = healthOf(manifest(), model, undefined);
    expect(health.malformed).toBe(3);
    expect(health.digestVerified).toBeUndefined();
    expect(health.unknownTypes).toHaveLength(1);
  });
});

describe("browser-side artifact reader", () => {
  let workspace: string;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), "browx-player-"));
  });
  afterAll(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  const write = async (
    events: readonly ReplayEvent[],
    extra: Partial<ReplayManifest> = {},
    name = "replay",
  ): Promise<Uint8Array> => {
    const jsonl = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const res = await writeArtifact({
      workspaceRoot: workspace,
      path: `${name}.browx`,
      manifest: {
        schemaVersion: 1,
        sessionId: "session-under-test",
        clockOrigin: CLOCK_ORIGIN,
        tier: "replay",
        browxaiVersion: "0.10.0",
        engine: "chromium",
        counts: {},
        ...extra,
      },
      events: jsonl,
    });
    return await readFile(res.path);
  };

  it("opens an artifact the Node writer produced and verifies the digest", async () => {
    const bytes = await write(sampleEvents());
    const opened = await openArtifact(bytes);
    expect(opened.manifest.sessionId).toBe("session-under-test");
    expect(opened.digestVerified).toBe(true);
    expect(opened.events).toHaveLength(sampleEvents().length);
    expect(opened.malformed).toBe(0);
    expect(opened.events[0]).toMatchObject({ type: "dom/rrweb", t: 0 });
  });

  it("reports progress and yields while it parses, instead of blocking on one parse", async () => {
    const many = Array.from({ length: 4000 }, (_, i) =>
      ev(i, "console/message", { text: `n${i}` }),
    );
    const bytes = await write(many, {}, "many");
    const phases: string[] = [];
    const opened = await openArtifact(bytes, { onProgress: (p) => phases.push(p.phase) });
    expect(opened.events).toHaveLength(4000);
    expect(phases[0]).toBe("directory");
    expect(phases).toContain("events");
    expect(phases.at(-1)).toBe("done");
  });

  it("keeps unknown envelope AND payload fields through the round trip", async () => {
    const bytes = await write(
      [{ t: 5, type: "telemetry/flamechart", v: 9, payload: { a: 1 }, targetId: "T1" }],
      {},
      "fwd",
    );
    const opened = await openArtifact(bytes);
    expect(opened.events[0]).toEqual({
      t: 5,
      type: "telemetry/flamechart",
      v: 9,
      payload: { a: 1 },
      targetId: "T1",
    });
  });

  it("counts an unparseable line instead of failing to open the log", async () => {
    const jsonl = `{"t":0,"type":"console/message","v":1,"payload":{}}\n{ this is not json\n[]\n`;
    const res = await writeArtifact({
      workspaceRoot: workspace,
      path: "broken.browx",
      manifest: {
        schemaVersion: 1,
        sessionId: "broken",
        clockOrigin: CLOCK_ORIGIN,
        tier: "actions",
        browxaiVersion: "0.10.0",
        engine: "chromium",
        counts: {},
      },
      events: jsonl,
    });
    const opened = await openArtifact(await readFile(res.path));
    expect(opened.events).toHaveLength(1);
    expect(opened.malformed).toBe(2);
  });

  it("says the digest is unverified rather than implying it checked", async () => {
    const bytes = await write(sampleEvents(), {}, "nohash");
    const opened = await openArtifact(bytes, { digestLimit: 1 });
    expect(opened.digestVerified).toBeUndefined();
  });

  it("reports a digest mismatch as false, not as a thrown open", async () => {
    const events = `{"t":0,"type":"console/message","v":1,"payload":{}}\n`;
    const zip = zipBuild([
      {
        name: "manifest.json",
        data: Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            sessionId: "tampered",
            clockOrigin: CLOCK_ORIGIN,
            tier: "actions",
            browxaiVersion: "0.10.0",
            engine: "chromium",
            counts: {},
            eventsDigest: sha256(Buffer.from("something else")),
          }),
        ),
      },
      { name: "events.jsonl.gz", data: gzipSync(Buffer.from(events)) },
    ]);
    const opened = await openArtifact(zip);
    expect(opened.digestVerified).toBe(false);
    expect(opened.events).toHaveLength(1);
  });

  it("refuses a file that is not a zip, with a message that says why", async () => {
    await expect(openArtifact(new Uint8Array(64))).rejects.toBeInstanceOf(ArtifactOpenError);
  });
});

describe("rrweb envelope adapter", () => {
  it("hands rrweb the payload, not the browxai envelope, and skips a non-object payload", () => {
    const payloads = domPayloads(sampleEvents());
    expect(payloads).toHaveLength(3);
    for (const p of payloads) {
      expect(p).not.toHaveProperty("payload");
      expect(typeof p.type).toBe("number");
    }
    // A dom/rrweb event whose payload is not an object is skipped.
    expect(domPayloads([ev(0, "dom/rrweb", null), ev(1, "dom/rrweb", "nope")])).toEqual([]);
  });

  it("calls a stream without a meta event or a full snapshot unplayable", () => {
    expect(isPlayable([])).toBe(false);
    expect(isPlayable([{ type: 4 }])).toBe(false);
    expect(isPlayable([{ type: 4 }, { type: 3 }])).toBe(false);
    expect(isPlayable([{ type: 4 }, { type: 2 }])).toBe(true);
  });

  it("takes connection hints out of a snapshot, an added node and an attribute change", () => {
    const link = (rel: unknown) => ({ type: 2, tagName: "link", attributes: { rel, href: "//h" } });
    const payloads = [
      {
        type: 2,
        data: { node: { type: 0, childNodes: [link("Preconnect"), link("stylesheet")] } },
      },
      { type: 3, data: { source: 0, adds: [{ node: link("icon dns-prefetch") }] } },
      { type: 3, data: { source: 0, attributes: [{ id: 4, attributes: { rel: "prefetch" } }] } },
      { type: 3, data: { source: 0, attributes: [{ id: 4, attributes: { rel: null } }] } },
      { type: 3, data: { source: 0, adds: [{ node: link(["preconnect"]) }] } },
    ];
    payloads.forEach(dropHostHints);
    const rels = [...JSON.stringify(payloads).matchAll(/"rel":("[^"]*"|null)/g)].map((m) => m[1]);
    expect(rels).toEqual(['""', '"stylesheet"', '"icon"', '""', "null", '""']);
  });

  it("returns no stage for a log with no DOM stream, instead of throwing", () => {
    const events = [ev(0, "console/message", { text: "only console here" })];
    const stage = ReplayStage.create(events, {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: stubRrweb({ startTime: 0, endTime: 0, totalTime: 0 }),
    });
    expect(stage).toBeUndefined();
  });

  it("does not let rrweb replay a recorded focus, which would take the player's keys", () => {
    let config: Record<string, unknown> | undefined;
    const base = stubRrweb({ startTime: CLOCK_ORIGIN, endTime: CLOCK_ORIGIN, totalTime: 0 });
    const stage = ReplayStage.create(sampleEvents(), {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: {
        Replayer: class extends base.Replayer {
          constructor(events: unknown[], given?: Record<string, unknown>) {
            super(events, given);
            config = given;
          }
        },
      },
    });
    expect(config?.triggerFocus).toBe(false);
    stage?.destroy();
  });

  it("gives the focus back when the recorded page takes it, until the stage is destroyed", async () => {
    const listeners = new Map<string, (e: unknown) => void>();
    const target = {
      addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const frame = { blur: () => calls.push("frame blur") };
    const button = { isConnected: true, focus: () => calls.push("button focus") };
    const calls: string[] = [];
    const doc = { ...target, defaultView: target, activeElement: frame as unknown };
    const stage = ReplayStage.create(sampleEvents(), {
      root: { ownerDocument: doc, contains: (n: unknown) => n === frame } as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: stubRrweb({ startTime: CLOCK_ORIGIN, endTime: CLOCK_ORIGIN, totalTime: 0 }),
    });

    // The player's button had the focus when the frame took it.
    listeners.get("focusout")?.({ target: button });
    listeners.get("blur")?.({});
    await Promise.resolve();
    expect(calls).toEqual(["button focus"]);

    // Nothing had it, or it left the button in an earlier turn.
    await new Promise((resolve) => setTimeout(resolve, 5));
    listeners.get("blur")?.({});
    await Promise.resolve();
    expect(calls).toEqual(["button focus", "frame blur"]);

    // The window lost the focus to another one: the frame does not have it.
    doc.activeElement = button;
    listeners.get("blur")?.({});
    await Promise.resolve();
    expect(calls).toHaveLength(2);

    stage?.destroy();
    expect(listeners.size).toBe(0);
  });

  it("translates browxai timeline ms into rrweb's offset from its first event", () => {
    const meta: RrwebMeta = {
      startTime: CLOCK_ORIGIN + 100,
      endTime: CLOCK_ORIGIN + 1100,
      totalTime: 1000,
    };
    const stage = ReplayStage.create(sampleEvents(), {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: stubRrweb(meta),
    });
    expect(stage).toBeDefined();
    // t=0 is before the DOM stream starts, so it clamps to the first frame.
    expect(stage?.offsetFor(0)).toBe(0);
    expect(stage?.offsetFor(600)).toBe(500);
    expect(stage?.offsetFor(999_999)).toBe(1000);
    stage?.destroy();
  });

  it("seeks one millisecond past the requested time so the event AT it is applied", () => {
    // rrweb applies an event synchronously only when `timestamp < baselineTime`
    // and hands anything landing exactly on the baseline to the playback timer,
    // which a seek then clears. Without the +1 the opening frame is an empty
    // iframe with the meta + full snapshot still queued.
    const stage = ReplayStage.create(sampleEvents(), {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: stubRrweb({
        startTime: CLOCK_ORIGIN,
        endTime: CLOCK_ORIGIN + 500,
        totalTime: 500,
      }),
    });
    expect(stage?.seekOffsetFor(0)).toBe(1);
    expect(stage?.seekOffsetFor(240)).toBe(241);
    // Unclamped at the top: past the end means "apply everything", which is the
    // correct final frame.
    expect(stage?.seekOffsetFor(10_000)).toBe(10_001);
    stage?.destroy();
  });

  it("strips meta http-equiv, base href, frame src/srcdoc, and cross-event meta mutations", () => {
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    const events: ReplayEvent[] = [
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
      ev(1, "dom/rrweb", {
        type: 2,
        timestamp: CLOCK_ORIGIN + 1,
        data: {
          node: {
            type: 0,
            childNodes: [
              {
                type: 2,
                id: 10,
                tagName: "meta",
                attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
              },
              {
                type: 2,
                id: 11,
                tagName: "base",
                attributes: { href: "http://evil.example/" },
              },
              {
                type: 2,
                id: 12,
                tagName: "iframe",
                attributes: { src: "http://evil.example/", srcdoc: "<p>bad</p>" },
              },
              {
                type: 2,
                id: 13,
                tagName: "frame",
                attributes: { src: "http://evil.example/" },
              },
              {
                type: 2,
                id: 14,
                tagName: "iframe",
                attributes: { src: "about:blank" },
              },
              {
                type: 2,
                id: 15,
                tagName: "meta",
                attributes: { name: "description", content: "safe" },
              },
            ],
          },
        },
      }),
      ev(5, "dom/rrweb", {
        type: 3,
        timestamp: CLOCK_ORIGIN + 5,
        data: {
          source: 2,
          attributes: [
            { id: 10, attributes: { content: "1;url=http://evil.example/later" } },
            { id: 15, attributes: { content: "still-safe" } },
          ],
        },
      }),
    ];
    const stage = ReplayStage.create(events, {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: {
        Replayer: class extends base.Replayer {
          constructor(payloads: unknown[], config?: Record<string, unknown>) {
            super(payloads, config);
            seen = payloads;
          }
        },
      },
    });
    expect(stage).toBeDefined();
    const snapshot = seen[1] as {
      data: { node: { childNodes: Array<{ id: number; attributes: Record<string, unknown> }> } };
    };
    const byId = new Map(snapshot.data.node.childNodes.map((n) => [n.id, n.attributes]));
    expect(byId.get(10)).toEqual({});
    expect(byId.get(11)).toEqual({});
    expect(byId.get(12)).toEqual({});
    expect(byId.get(13)).toEqual({});
    expect(byId.get(14)).toEqual({ src: "about:blank" });
    expect(byId.get(15)).toEqual({ name: "description", content: "safe" });
    const mutation = seen[2] as {
      data: { attributes: Array<{ id: number; attributes: Record<string, unknown> }> };
    };
    expect(mutation.data.attributes[0]?.attributes).toEqual({});
    expect(mutation.data.attributes[1]?.attributes).toEqual({ content: "still-safe" });
    stage?.destroy();
  });

  it("handles LIFO ordering, reversed keys, C0 frame src bypasses, and snapshot resets", () => {
    // Same-event `adds` + `attributes` in both normal and reversed JSON key order,
    // plus consecutive `attributes` mutations (`http-equiv` then `content`).
    const normalOrder = {
      type: 3,
      data: {
        source: 0,
        adds: [
          {
            node: {
              type: 2,
              id: 20,
              tagName: "meta",
              attributes: { "http-equiv": "refresh" },
            },
          },
          {
            node: {
              type: 2,
              id: 21,
              tagName: "iframe",
              attributes: { src: "\u0000\u0009about:srcdoc" },
            },
          },
          {
            node: {
              type: 2,
              id: 22,
              tagName: "iframe",
              attributes: { src: "\u0001\u0020ABOUT:BLANK\u000a" },
            },
          },
        ],
        attributes: [
          { id: 20, attributes: { content: "0;url=http://evil.example/" } },
          { id: 21, attributes: { src: "\u0000http://evil.example/" } },
          { id: 30, attributes: { "http-equiv": "refresh" } },
          { id: 30, attributes: { content: "0;url=http://evil.example/seq" } },
        ],
      },
    };
    const reversedOrder = {
      type: 3,
      data: {
        source: 0,
        attributes: [
          { id: 40, attributes: { content: "0;url=http://evil.example/rev" } },
          { id: 41, attributes: { src: "about:srcdoc" } },
        ],
        adds: [
          {
            node: {
              type: 2,
              id: 40,
              tagName: "meta",
              attributes: { "http-equiv": "refresh" },
            },
          },
          {
            node: {
              type: 2,
              id: 41,
              tagName: "iframe",
              attributes: { src: "\u0000about:srcdoc" },
            },
          },
        ],
      },
    };
    [normalOrder, reversedOrder].forEach(dropHostHints);
    expect(normalOrder.data.adds[0]?.node.attributes).toEqual({});
    expect(normalOrder.data.adds[1]?.node.attributes).toEqual({});
    expect(normalOrder.data.adds[2]?.node.attributes).toEqual({
      src: "\u0001\u0020ABOUT:BLANK\u000a",
    });
    expect(normalOrder.data.attributes[0]?.attributes).toEqual({});
    expect(normalOrder.data.attributes[1]?.attributes).toEqual({});
    expect(normalOrder.data.attributes[2]?.attributes).toEqual({});
    expect(normalOrder.data.attributes[3]?.attributes).toEqual({});
    expect(reversedOrder.data.attributes[0]?.attributes).toEqual({});
    expect(reversedOrder.data.attributes[1]?.attributes).toEqual({});

    // A second full snapshot resets tracked ID sets so reused IDs do not collide.
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        ev(1, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 1,
          data: {
            node: {
              type: 0,
              childNodes: [
                {
                  type: 2,
                  id: 50,
                  tagName: "meta",
                  attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
                },
                {
                  type: 2,
                  id: 51,
                  tagName: "base",
                  attributes: { href: "http://evil.example/" },
                },
              ],
            },
          },
        }),
        ev(5, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 5,
          data: {
            node: {
              type: 0,
              childNodes: [
                {
                  type: 2,
                  id: 50,
                  tagName: "meta",
                  attributes: { name: "description", content: "fresh-snapshot-safe" },
                },
                {
                  type: 2,
                  id: 51,
                  tagName: "a",
                  attributes: { href: "https://ok.example/" },
                },
              ],
            },
          },
        }),
        ev(6, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 6,
          data: {
            source: 2,
            attributes: [
              { id: 50, attributes: { content: "still-safe-after-reset" } },
              { id: 51, attributes: { href: "https://ok.example/2" } },
            ],
          },
        }),
      ],
      {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      },
    );
    expect(stage).toBeDefined();
    const mutation = seen[3] as {
      data: { attributes: Array<{ id: number; attributes: Record<string, unknown> }> };
    };
    expect(mutation.data.attributes[0]?.attributes).toEqual({
      content: "still-safe-after-reset",
    });
    expect(mutation.data.attributes[1]?.attributes).toEqual({
      href: "https://ok.example/2",
    });
    stage?.destroy();
  });

  it("ignores tagName spoofing in attribute mutations and sibling objects", () => {
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        ev(1, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 1,
          data: {
            node: {
              type: 0,
              childNodes: [
                {
                  type: 2,
                  id: 21,
                  tagName: "iframe",
                  attributes: { src: "about:blank" },
                },
                {
                  type: 2,
                  id: 51,
                  tagName: "base",
                  attributes: { href: "http://evil.example/" },
                },
              ],
            },
          },
        }),
        ev(2, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 2,
          data: {
            source: 2,
            attributes: [
              { id: 21, tagName: "div", attributes: { src: "http://evil.example/attr" } },
              { id: 51, tagName: "div", attributes: { href: "http://evil.example/base-attr" } },
            ],
          },
        }),
        ev(3, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 3,
          data: {
            source: 2,
            junk: { id: 21, tagName: "base" },
            junkBase: { id: 51, tagName: "iframe" },
            attributes: [
              { id: 21, attributes: { src: "http://evil.example/sibling" } },
              { id: 51, attributes: { href: "http://evil.example/base-sibling" } },
            ],
          },
        }),
      ],
      {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      },
    );
    expect(stage).toBeDefined();
    const attrSpoof = seen[2] as {
      data: { attributes: Array<{ id: number; attributes: Record<string, unknown> }> };
    };
    expect(attrSpoof.data.attributes[0]?.attributes).toEqual({});
    expect(attrSpoof.data.attributes[1]?.attributes).toEqual({});
    const siblingSpoof = seen[3] as {
      data: { attributes: Array<{ id: number; attributes: Record<string, unknown> }> };
    };
    expect(siblingSpoof.data.attributes[0]?.attributes).toEqual({});
    expect(siblingSpoof.data.attributes[1]?.attributes).toEqual({});
    stage?.destroy();
  });

  it("strips attributes for string and boolean node IDs across mutations", () => {
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        ev(1, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 1,
          data: {
            node: {
              type: 0,
              childNodes: [
                {
                  type: 2,
                  id: "21",
                  tagName: "iframe",
                  attributes: { src: "about:blank" },
                },
                {
                  type: 2,
                  id: "50",
                  tagName: "meta",
                  attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
                },
                {
                  type: 2,
                  id: "51",
                  tagName: "base",
                  attributes: { href: "http://evil.example/" },
                },
                {
                  type: 2,
                  id: true,
                  tagName: "iframe",
                  attributes: { src: "about:blank" },
                },
              ],
            },
          },
        }),
        ev(2, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 2,
          data: {
            source: 2,
            attributes: [
              { id: "21", attributes: { src: "http://evil.example/str-frame" } },
              { id: "50", attributes: { content: "1;url=http://evil.example/str-meta" } },
              { id: "51", attributes: { href: "http://evil.example/str-base" } },
              { id: true, attributes: { src: "http://evil.example/bool-frame" } },
            ],
          },
        }),
      ],
      {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      },
    );
    expect(stage).toBeDefined();
    const mutation = seen[2] as {
      data: { attributes: Array<{ id: unknown; attributes: Record<string, unknown> }> };
    };
    expect(mutation.data.attributes[0]?.attributes).toEqual({});
    expect(mutation.data.attributes[1]?.attributes).toEqual({});
    expect(mutation.data.attributes[2]?.attributes).toEqual({});
    expect(mutation.data.attributes[3]?.attributes).toEqual({});
    stage?.destroy();
  });

  it("does not clear tracked IDs on malformed full snapshots", () => {
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        ev(1, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 1,
          data: {
            node: {
              type: 0,
              childNodes: [
                {
                  type: 2,
                  id: 50,
                  tagName: "meta",
                  attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
                },
                {
                  type: 2,
                  id: 21,
                  tagName: "iframe",
                  attributes: { src: "about:blank" },
                },
                {
                  type: 2,
                  id: 51,
                  tagName: "base",
                  attributes: { href: "http://evil.example/" },
                },
              ],
            },
          },
        }),
        ev(2, "dom/rrweb", { type: 2, timestamp: CLOCK_ORIGIN + 2, data: null }),
        ev(3, "dom/rrweb", { type: 2, timestamp: CLOCK_ORIGIN + 3, data: { node: {} } }),
        ev(4, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 4,
          data: {
            source: 2,
            attributes: [
              { id: 50, attributes: { content: "1;url=http://evil.example/after-bad" } },
              { id: 21, attributes: { src: "http://evil.example/after-bad" } },
              { id: 51, attributes: { href: "http://evil.example/after-bad" } },
            ],
          },
        }),
      ],
      {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      },
    );
    expect(stage).toBeDefined();
    const mutation = seen[4] as {
      data: { attributes: Array<{ id: number; attributes: Record<string, unknown> }> };
    };
    expect(mutation.data.attributes[0]?.attributes).toEqual({});
    expect(mutation.data.attributes[1]?.attributes).toEqual({});
    expect(mutation.data.attributes[2]?.attributes).toEqual({});
    stage?.destroy();
  });

  it("sorts snapshots by timestamp so a future snapshot cannot clear earlier IDs", () => {
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 10_000,
      totalTime: 10_000,
    });
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        ev(1, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 1,
          data: {
            node: {
              type: 0,
              childNodes: [
                {
                  type: 2,
                  id: 50,
                  tagName: "meta",
                  attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
                },
                {
                  type: 2,
                  id: 21,
                  tagName: "iframe",
                  attributes: { src: "about:blank" },
                },
                {
                  type: 2,
                  id: 51,
                  tagName: "base",
                  attributes: { href: "http://evil.example/" },
                },
              ],
            },
          },
        }),
        ev(2, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 9999,
          data: { node: { type: 0, childNodes: [] } },
        }),
        ev(3, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 2,
          data: {
            source: 2,
            attributes: [
              { id: 50, attributes: { content: "1;url=http://evil.example/before-future" } },
              { id: 21, attributes: { src: "http://evil.example/before-future" } },
              { id: 51, attributes: { href: "http://evil.example/before-future" } },
            ],
          },
        }),
      ],
      {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      },
    );
    expect(stage).toBeDefined();
    const mutation = seen[3] as {
      data: { attributes: Array<{ id: number; attributes: Record<string, unknown> }> };
    };
    expect(mutation.data.attributes[0]?.attributes).toEqual({});
    expect(mutation.data.attributes[1]?.attributes).toEqual({});
    expect(mutation.data.attributes[2]?.attributes).toEqual({});
    stage?.destroy();
  });

  it("strips null and omitted node IDs without colliding with literal string IDs", () => {
    let seen: unknown[] = [];
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        ev(1, "dom/rrweb", {
          type: 2,
          timestamp: CLOCK_ORIGIN + 1,
          data: {
            node: {
              type: 0,
              childNodes: [
                { type: 2, id: null, tagName: "iframe", attributes: { src: "about:blank" } },
                {
                  type: 2,
                  id: null,
                  tagName: "base",
                  attributes: { href: "http://evil.example/" },
                },
                {
                  type: 2,
                  id: null,
                  tagName: "meta",
                  attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
                },
                { type: 2, tagName: "iframe", attributes: { src: "about:blank" } },
                { type: 2, tagName: "base", attributes: { href: "http://evil.example/" } },
                {
                  type: 2,
                  tagName: "meta",
                  attributes: { "http-equiv": "refresh", content: "0;url=http://evil.example/" },
                },
                {
                  type: 2,
                  id: "null",
                  tagName: "meta",
                  attributes: { name: "description", content: "keep-null-str" },
                },
                {
                  type: 2,
                  id: "undefined",
                  tagName: "meta",
                  attributes: { name: "description", content: "keep-undef-str" },
                },
              ],
            },
          },
        }),
        ev(2, "dom/rrweb", {
          type: 3,
          timestamp: CLOCK_ORIGIN + 2,
          data: {
            source: 2,
            attributes: [
              { id: null, attributes: { src: "http://evil.example/null-frame" } },
              { id: null, attributes: { href: "http://evil.example/null-base" } },
              { id: null, attributes: { content: "1;url=http://evil.example/null-meta" } },
              { attributes: { src: "http://evil.example/undef-frame" } },
              { attributes: { href: "http://evil.example/undef-base" } },
              { attributes: { content: "1;url=http://evil.example/undef-meta" } },
              { id: "null", attributes: { content: "safe-null-str" } },
              { id: "undefined", attributes: { content: "safe-undef-str" } },
            ],
          },
        }),
      ],
      {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      },
    );
    expect(stage).toBeDefined();
    const mutation = seen[2] as {
      data: { attributes: Array<{ attributes: Record<string, unknown> }> };
    };
    expect(mutation.data.attributes.slice(0, 6).map((a) => a.attributes)).toEqual([
      {},
      {},
      {},
      {},
      {},
      {},
    ]);
    expect(mutation.data.attributes[6]?.attributes).toEqual({ content: "safe-null-str" });
    expect(mutation.data.attributes[7]?.attributes).toEqual({ content: "safe-undef-str" });
    stage?.destroy();
  });

  it("strips boolean false frame src while keeping boolean true frame src", () => {
    const payload = {
      type: 2,
      data: {
        node: {
          type: 0,
          childNodes: [
            { type: 2, id: 1, tagName: "iframe", attributes: { src: false } },
            { type: 2, id: 2, tagName: "iframe", attributes: { src: true } },
          ],
        },
      },
    };
    dropHostHints(payload);
    expect(payload.data.node.childNodes[0]?.attributes).toEqual({});
    expect(payload.data.node.childNodes[1]?.attributes).toEqual({ src: true });
  });

  it("filters non-number and non-finite timestamps before isPlayable and Replayer", () => {
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 100,
      totalTime: 100,
    });
    let seen: unknown[] | undefined;
    const rrweb = {
      Replayer: class extends base.Replayer {
        constructor(payloads: unknown[], config?: Record<string, unknown>) {
          super(payloads, config);
          seen = payloads;
        }
      },
    };
    const makeSnap = (timestamp: unknown): ReplayEvent =>
      ev(1, "dom/rrweb", { type: 2, timestamp, data: { node: { type: 0, childNodes: [] } } });

    // Single valid snapshot + non-number snapshot becomes unplayable after filtering.
    const unplayable = ReplayStage.create(
      [ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }), makeSnap("1001")],
      { root: {} as never, clockOrigin: CLOCK_ORIGIN, rrweb },
    );
    expect(unplayable).toBeUndefined();
    expect(seen).toBeUndefined();

    // Non-number and non-finite timestamps are dropped before Replayer sees them.
    const stage = ReplayStage.create(
      [
        ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
        makeSnap(CLOCK_ORIGIN + 1),
        ev(2, "dom/rrweb", { type: 3, timestamp: "1001", data: {} }),
        ev(3, "dom/rrweb", { type: 3, timestamp: [1001], data: {} }),
        ev(4, "dom/rrweb", { type: 3, timestamp: null, data: {} }),
        ev(5, "dom/rrweb", { type: 3, timestamp: false, data: {} }),
        ev(6, "dom/rrweb", { type: 3, timestamp: "", data: {} }),
        ev(7, "dom/rrweb", { type: 3, timestamp: Number.NaN, data: {} }),
        ev(8, "dom/rrweb", { type: 3, timestamp: Number.POSITIVE_INFINITY, data: {} }),
      ],
      { root: {} as never, clockOrigin: CLOCK_ORIGIN, rrweb },
    );
    expect(stage).toBeDefined();
    expect(seen).toHaveLength(2);
    stage?.destroy();
  });

  it("defends all four rrweb control-flow epoch-reset bypasses", () => {
    const capture = (events: ReplayEvent[]): unknown[] => {
      let seen: unknown[] = [];
      const base = stubRrweb({
        startTime: CLOCK_ORIGIN,
        endTime: CLOCK_ORIGIN + 100,
        totalTime: 100,
      });
      const stage = ReplayStage.create(events, {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      });
      expect(stage).toBeDefined();
      stage?.destroy();
      return seen;
    };

    const dangerousSnap = (t: number): ReplayEvent =>
      ev(t, "dom/rrweb", {
        type: 2,
        timestamp: CLOCK_ORIGIN + t,
        data: {
          node: {
            type: 0,
            childNodes: [
              { type: 2, id: 50, tagName: "meta", attributes: { "http-equiv": "refresh" } },
              { type: 2, id: 21, tagName: "iframe", attributes: { src: "about:blank" } },
              { type: 2, id: 51, tagName: "base", attributes: { href: "http://evil.example/" } },
            ],
          },
        },
      });
    const benignSnap = (t: number): ReplayEvent =>
      ev(t, "dom/rrweb", {
        type: 2,
        timestamp: CLOCK_ORIGIN + t,
        data: {
          node: {
            type: 0,
            childNodes: [
              { type: 2, id: 50, tagName: "meta", attributes: { name: "description" } },
              { type: 2, id: 21, tagName: "div", attributes: {} },
              { type: 2, id: 51, tagName: "a", attributes: { href: "https://ok.example/" } },
            ],
          },
        },
      });
    const evilMut = (t: number): ReplayEvent =>
      ev(t, "dom/rrweb", {
        type: 3,
        timestamp: CLOCK_ORIGIN + t,
        data: {
          source: 2,
          attributes: [
            { id: 50, attributes: { content: "1;url=http://evil.example/m" } },
            { id: 21, attributes: { src: "http://evil.example/f" } },
            { id: 51, attributes: { href: "http://evil.example/b" } },
          ],
        },
      });
    const attrsOf = (payload: unknown): Array<Record<string, unknown>> =>
      (
        payload as { data: { attributes: Array<{ attributes: Record<string, unknown> }> } }
      ).data.attributes.map((a) => a.attributes);

    // 1. Pre-snapshot mutation (t=1001) before first valid full snapshot (t=1005).
    const preSnap = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN + 1000, data: {} }),
      evilMut(1001),
      dangerousSnap(1005),
    ]);
    expect(attrsOf(preSnap[1])).toEqual([{}, {}, {}]);

    // 2. Orphan Meta between Snapshot #2 and mutation prevents epoch reset.
    const orphanMeta = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
      dangerousSnap(1),
      benignSnap(5),
      ev(6, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN + 6, data: {} }),
      evilMut(7),
    ]);
    expect(attrsOf(orphanMeta[4])).toEqual([{}, {}, {}]);

    // 3. MouseMove (source: 1) with positive timeOffset before Snapshot #2 prevents reset.
    const posMouseMove = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
      dangerousSnap(1),
      ev(2, "dom/rrweb", {
        type: 3,
        timestamp: CLOCK_ORIGIN + 2,
        data: { source: 1, positions: [{ x: 1, y: 2, id: 1, timeOffset: 50 }] },
      }),
      benignSnap(5),
      evilMut(6),
    ]);
    expect(attrsOf(posMouseMove[4])).toEqual([{}, {}, {}]);

    // 4. Queued sub-document adds (node.type === 0) before Snapshot #2 prevents reset.
    const subDocAdd = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN, data: {} }),
      dangerousSnap(1),
      ev(2, "dom/rrweb", {
        type: 3,
        timestamp: CLOCK_ORIGIN + 2,
        data: { source: 0, adds: [{ node: { type: 0, childNodes: [] } }] },
      }),
      benignSnap(5),
      evilMut(6),
    ]);
    expect(attrsOf(subDocAdd[4])).toEqual([{}, {}, {}]);
  });

  it("disables epoch reset on tied snapshot timestamps and non-array positions", () => {
    const capture = (events: ReplayEvent[]): unknown[] => {
      let seen: unknown[] = [];
      const base = stubRrweb({
        startTime: CLOCK_ORIGIN,
        endTime: CLOCK_ORIGIN + 2000,
        totalTime: 2000,
      });
      const stage = ReplayStage.create(events, {
        root: {} as never,
        clockOrigin: CLOCK_ORIGIN,
        rrweb: {
          Replayer: class extends base.Replayer {
            constructor(payloads: unknown[], config?: Record<string, unknown>) {
              super(payloads, config);
              seen = payloads;
            }
          },
        },
      });
      expect(stage).toBeDefined();
      stage?.destroy();
      return seen;
    };

    const dangerousSnap = (t: number): ReplayEvent =>
      ev(t, "dom/rrweb", {
        type: 2,
        timestamp: CLOCK_ORIGIN + t,
        data: {
          node: {
            type: 0,
            childNodes: [
              { type: 2, id: 50, tagName: "meta", attributes: { "http-equiv": "refresh" } },
              { type: 2, id: 21, tagName: "iframe", attributes: { src: "about:blank" } },
              { type: 2, id: 51, tagName: "base", attributes: { href: "http://evil.example/" } },
            ],
          },
        },
      });
    const benignSnap = (t: number): ReplayEvent =>
      ev(t, "dom/rrweb", {
        type: 2,
        timestamp: CLOCK_ORIGIN + t,
        data: {
          node: {
            type: 0,
            childNodes: [
              { type: 2, id: 50, tagName: "meta", attributes: { name: "description" } },
              { type: 2, id: 21, tagName: "div", attributes: {} },
              { type: 2, id: 51, tagName: "a", attributes: { href: "https://ok.example/" } },
            ],
          },
        },
      });
    const evilMut = (t: number): ReplayEvent =>
      ev(t, "dom/rrweb", {
        type: 3,
        timestamp: CLOCK_ORIGIN + t,
        data: {
          source: 2,
          attributes: [
            { id: 50, attributes: { content: "1;url=http://evil.example/m" } },
            { id: 21, attributes: { src: "http://evil.example/f" } },
            { id: 51, attributes: { href: "http://evil.example/b" } },
          ],
        },
      });
    const attrsOf = (payload: unknown): Array<Record<string, unknown>> =>
      (
        payload as { data: { attributes: Array<{ attributes: Record<string, unknown> }> } }
      ).data.attributes.map((a) => a.attributes);

    // 1. Same-timestamp FullSnapshot #2 (t = 1005 === e1.timestamp) disables reset.
    const sameTsSnap = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN + 1000, data: {} }),
      dangerousSnap(1005),
      benignSnap(1005),
      evilMut(1010),
    ]);
    expect(attrsOf(sameTsSnap[3])).toEqual([{}, {}, {}]);

    // 2. Preceding non-snapshot event sharing FullSnapshot #2's timestamp (1005).
    const sameTsPrev = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN + 1000, data: {} }),
      dangerousSnap(1001),
      ev(1005, "dom/rrweb", { type: 3, timestamp: CLOCK_ORIGIN + 1005, data: { source: 2 } }),
      benignSnap(1005),
      evilMut(1010),
    ]);
    expect(attrsOf(sameTsPrev[4])).toEqual([{}, {}, {}]);

    // 3. Array-like, empty, or missing positions on MouseMove (1), TouchMove (6), Drag (12).
    const arrayLike = { 0: { x: 1, y: 2, id: 1, timeOffset: 50 }, length: 1 };
    for (const source of [1, 6, 12]) {
      for (const positions of [arrayLike, []]) {
        const unsafePos = capture([
          ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN + 1000, data: {} }),
          dangerousSnap(1001),
          ev(1002, "dom/rrweb", {
            type: 3,
            timestamp: CLOCK_ORIGIN + 1002,
            data: { source, positions },
          }),
          benignSnap(1005),
          evilMut(1010),
        ]);
        expect(attrsOf(unsafePos[4])).toEqual([{}, {}, {}]);
      }
    }
    const missingPos = capture([
      ev(0, "dom/rrweb", { type: 4, timestamp: CLOCK_ORIGIN + 1000, data: {} }),
      dangerousSnap(1001),
      ev(1002, "dom/rrweb", { type: 3, timestamp: CLOCK_ORIGIN + 1002, data: { source: 1 } }),
      benignSnap(1005),
      evilMut(1010),
    ]);
    expect(attrsOf(missingPos[4])).toEqual([{}, {}, {}]);
  });

  it("returns undefined cleanly when the rrweb Replayer constructor throws", () => {
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 500,
      totalTime: 500,
    });
    const stage = ReplayStage.create(sampleEvents(), {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: {
        Replayer: class extends base.Replayer {
          constructor(...args: ConstructorParameters<typeof base.Replayer>) {
            super(...args);
            throw new Error("boom");
          }
        },
      },
    });
    expect(stage).toBeUndefined();
  });

  it("swallows replayer errors in play, pause and seek and clears playing state", () => {
    let throwPlay = true;
    let throwPause = false;
    const base = stubRrweb({
      startTime: CLOCK_ORIGIN,
      endTime: CLOCK_ORIGIN + 500,
      totalTime: 500,
    });
    const stage = ReplayStage.create(sampleEvents(), {
      root: {} as never,
      clockOrigin: CLOCK_ORIGIN,
      rrweb: {
        Replayer: class extends base.Replayer {
          override play(): void {
            if (throwPlay) throw new Error("play failed");
          }
          override pause(): void {
            if (throwPause) throw new Error("pause failed");
          }
        },
      },
    });
    expect(stage).toBeDefined();
    expect(() => stage?.play(0)).not.toThrow();
    expect(stage?.isPlaying).toBe(false);

    throwPlay = false;
    throwPause = true;
    stage?.play(0);
    expect(stage?.isPlaying).toBe(true);
    expect(() => stage?.pause()).not.toThrow();
    expect(stage?.isPlaying).toBe(false);

    stage?.play(0);
    expect(stage?.isPlaying).toBe(true);
    expect(() => stage?.seek(100)).not.toThrow();
    expect(stage?.isPlaying).toBe(false);
    stage?.destroy();
  });
});

function stubRrweb(meta: RrwebMeta): RrwebGlobal {
  return {
    Replayer: class {
      constructor(
        public events: unknown[],
        public config?: Record<string, unknown>,
      ) {}
      play(): void {}
      pause(): void {}
      destroy(): void {}
      setConfig(): void {}
      getMetaData(): RrwebMeta {
        return meta;
      }
      getCurrentTime(): number {
        return 0;
      }
      on(): unknown {
        return this;
      }
    },
  };
}

describe("line parsing agrees with the Node reader", () => {
  it.each<[string, string, unknown]>([
    [
      "defaults a missing envelope field instead of dropping the line",
      '{"payload":{"a":1}}',
      { t: 0, type: "unknown", v: 0, payload: { a: 1 } },
    ],
    ["rejects an empty array line", "[]", undefined],
    ["rejects a null line", "null", undefined],
    ["rejects a malformed line", "{oops", undefined],
  ])("%s", (_label, line, expected) => {
    expect(parseEventLine(line)).toEqual(expected);
  });
});
