import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isManagedRemoteVideoPath,
  pullVideoFileArgs,
  removeRemoteVideoFileArgs,
  screenrecordArgs,
} from "../engine/adapters/android-app/adb-commands.js";
import { recordVideoArgs } from "../engine/adapters/ios/simctl.js";
import type {
  NativeLifecycle,
  NativeSessionHandle,
  NativeVideoExit,
  NativeVideoProcess,
  NativeVideoSource,
} from "../engine/native-types.js";
import {
  makeRemoteAndroidVideoPath,
  NativeVideoController,
  resolveNativeVideoBasePath,
  segmentPathFor,
  startNativeVideo,
  stopNativeVideo,
} from "./native-video.js";
import { newVideoRecorderState } from "./video.js";
import { NativeVideoRefusalError } from "./video-types.js";

interface FakeVideoProc extends NativeVideoProcess {
  stopCount: number;
  finish(code?: number | null, signal?: string | null, stderr?: string): void;
}

function makeFakeProc(onStop?: () => void): FakeVideoProc {
  let resolveExit!: (exit: NativeVideoExit) => void;
  const exited = new Promise<NativeVideoExit>((resolve) => {
    resolveExit = resolve;
  });
  let done = false;
  let stopCount = 0;
  const finish = (code: number | null = 0, signal: string | null = null, stderr = ""): void => {
    if (done) return;
    done = true;
    resolveExit({ code, signal, stderr });
  };
  return {
    get done() {
      return done;
    },
    get stopCount() {
      return stopCount;
    },
    exited,
    finish,
    async stop() {
      stopCount += 1;
      onStop?.();
      finish(0, "SIGINT", "");
      return exited;
    },
  };
}

function stubHandle(videoRecorder?: NativeVideoSource): NativeSessionHandle {
  return {
    engine: "android-app",
    platform: "android",
    deviceId: "emulator-5554",
    app: { appId: "com.acme.app" },
    lifecycle: {} as NativeLifecycle,
    ...(videoRecorder ? { videoRecorder } : {}),
    close: async () => undefined,
  };
}

describe("native video argv and workspace path helpers", () => {
  let ws: string;

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "browx-native-video-unit-"));
  });

  afterEach(() => {
    rmSync(ws, { recursive: true, force: true });
  });

  it("confines Android remote paths to /data/local/tmp/browx-rec-*.mp4", () => {
    const valid = makeRemoteAndroidVideoPath("deadbeef1234", 0);
    expect(valid).toBe("/data/local/tmp/browx-rec-deadbeef1234-000.mp4");
    expect(isManagedRemoteVideoPath(valid)).toBe(true);
    expect(isManagedRemoteVideoPath("/sdcard/video.mp4")).toBe(false);
    expect(isManagedRemoteVideoPath("/data/local/tmp/../etc/passwd")).toBe(false);
    expect(isManagedRemoteVideoPath("/data/local/tmp/browx-rec-a;rm -rf /.mp4")).toBe(false);
  });

  it("builds fixed-argv Android screenrecord, pull, and rm commands and clamps time limit", () => {
    const remote = "/data/local/tmp/browx-rec-abc123-000.mp4";
    expect(
      screenrecordArgs(remote, {
        serial: "emulator-5554",
        timeLimitSec: 999,
        size: { width: 720, height: 1280 },
      }),
    ).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "screenrecord",
      "--time-limit",
      "180",
      "--size",
      "720x1280",
      `'${remote}'`,
    ]);
    expect(pullVideoFileArgs(remote, "/ws/v.mp4", "emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "pull",
      remote,
      "/ws/v.mp4",
    ]);
    expect(removeRemoteVideoFileArgs(remote, "emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "rm",
      "-f",
      `'${remote}'`,
    ]);
    expect(() => screenrecordArgs("/sdcard/evil.mp4")).toThrow(/android-video-remote-path-invalid/);
    expect(() => pullVideoFileArgs("/data/data/app/db", "/ws/x.mp4")).toThrow(
      /android-video-remote-path-invalid/,
    );
    expect(() => removeRemoteVideoFileArgs("/sdcard/DCIM/a.mp4")).toThrow(
      /android-video-remote-path-invalid/,
    );
  });

  it("builds fixed-argv iOS simctl recordVideo arguments", () => {
    expect(recordVideoArgs("SIM-UDID-1", "/ws/videos/run.mp4")).toEqual([
      "simctl",
      "io",
      "SIM-UDID-1",
      "recordVideo",
      "--codec=h264",
      "--force",
      "/ws/videos/run.mp4",
    ]);
  });

  it("resolves workspace-rooted .mp4 base and segment paths and rejects .webm and traversal", () => {
    const base = resolveNativeVideoBasePath(ws, "mob-1", "videos/demo.mp4", "open_session");
    expect(base).toBe(join(ws, "videos/demo.mp4"));
    expect(segmentPathFor(ws, base, 0)).toBe(base);
    expect(segmentPathFor(ws, base, 1)).toBe(join(ws, "videos/demo-seg001.mp4"));
    expect(segmentPathFor(ws, base, 12)).toBe(join(ws, "videos/demo-seg012.mp4"));

    const auto = resolveNativeVideoBasePath(ws, "mob-1", undefined, "open_session");
    expect(auto.startsWith(join(ws, "videos"))).toBe(true);
    expect(auto.endsWith(".mp4")).toBe(true);

    expect(() =>
      resolveNativeVideoBasePath(ws, "mob-1", "videos/out.webm", "open_session"),
    ).toThrow(NativeVideoRefusalError);
    expect(() =>
      resolveNativeVideoBasePath(ws, "mob-1", "../escape.mp4", "open_session"),
    ).toThrow();
  });
});

describe("NativeVideoController lifecycle, segmentation, caps, and race guards", () => {
  let ws: string;

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "browx-native-video-ctrl-"));
  });

  afterEach(() => {
    rmSync(ws, { recursive: true, force: true });
  });

  it("rotates Android segments across the platform limit, pulls, cleans remote files, and records gapMs", async () => {
    let clock = 1_000;
    const procs: FakeVideoProc[] = [];
    const pulled: Array<{ remote: string; local: string }> = [];
    const removed: string[] = [];

    const source: NativeVideoSource = {
      kind: "segmented-pull",
      codec: "mp4/h264",
      segmentTimeLimitSec: 180,
      startSegment: async ({ remotePath }) => {
        expect(remotePath).toBeTruthy();
        const p = makeFakeProc();
        procs.push(p);
        return p;
      },
      pullSegment: async (remote, local) => {
        pulled.push({ remote, local });
        writeFileSync(local, Buffer.from(`mp4:${pulled.length}`));
      },
      removeRemoteSegment: async (remote) => {
        removed.push(remote);
      },
    };

    const basePath = resolveNativeVideoBasePath(ws, "emu", "videos/run.mp4", "open_session");
    const ctrl = new NativeVideoController(
      source,
      { workspaceRoot: ws, basePath },
      { now: () => clock, token: "tok123", maxDurationMs: 600_000 },
    );

    await ctrl.start();
    expect(procs).toHaveLength(1);

    // Simulate segment 0 hitting the 180s platform limit.
    clock = 181_000;
    procs[0]!.finish(0, null, "");
    // Advance clock before segment 1 starts to observe a non-zero boundary gap.
    await new Promise((r) => setTimeout(r, 25));
    expect(procs).toHaveLength(2);
    expect(pulled).toHaveLength(1);
    expect(removed).toHaveLength(1);

    clock = 210_000;
    const summary = await ctrl.stop();
    expect(summary.truncated).toBe(false);
    expect(summary.segments).toHaveLength(2);
    expect(summary.segments[0]).toMatchObject({
      index: 0,
      relativePath: "videos/run.mp4",
      codec: "mp4/h264",
      gapMs: 0,
    });
    expect(summary.segments[1]).toMatchObject({
      index: 1,
      relativePath: "videos/run-seg001.mp4",
      codec: "mp4/h264",
    });
    expect(summary.segments[0]!.bytes).toBeGreaterThan(0);
    expect(summary.segments[1]!.bytes).toBeGreaterThan(0);
    expect(removed).toEqual([
      "/data/local/tmp/browx-rec-tok123-000.mp4",
      "/data/local/tmp/browx-rec-tok123-001.mp4",
    ]);
    expect(existsSync(join(ws, "videos/run.mp4"))).toBe(true);
    expect(existsSync(join(ws, "videos/run-seg001.mp4"))).toBe(true);
  });

  it("finalizes iOS Simulator direct-file capture on stop()", async () => {
    let targetFile = "";
    const proc = makeFakeProc(() => {
      writeFileSync(targetFile, Buffer.from("ios-h264-bytes"));
    });
    const source: NativeVideoSource = {
      kind: "direct-file",
      codec: "mp4/h264",
      startSegment: async ({ localPath }) => {
        targetFile = localPath;
        return proc;
      },
    };
    const basePath = resolveNativeVideoBasePath(ws, "sim", "videos/sim.mp4", "open_session");
    const ctrl = new NativeVideoController(source, { workspaceRoot: ws, basePath });
    await ctrl.start();
    const summary = await ctrl.stop();
    expect(proc.stopCount).toBe(1);
    expect(summary.truncated).toBe(false);
    expect(summary.segments).toHaveLength(1);
    expect(summary.segments[0]).toMatchObject({
      index: 0,
      path: basePath,
      relativePath: "videos/sim.mp4",
      codec: "mp4/h264",
      bytes: Buffer.byteLength("ios-h264-bytes"),
    });
  });

  it("refuses real iPhone unsupported source with ios-device-video-unsupported", async () => {
    const source: NativeVideoSource = {
      kind: "unsupported",
      codec: "mp4/h264",
      unsupported: {
        code: "ios-device-video-unsupported",
        error: "ios-device-video-unsupported: no recorder on physical iPhone.",
        hint: "Use simulator.",
      },
    };
    const basePath = resolveNativeVideoBasePath(ws, "phone", "videos/p.mp4", "open_session");
    const ctrl = new NativeVideoController(source, { workspaceRoot: ws, basePath });
    await expect(ctrl.start()).rejects.toMatchObject({
      name: "NativeVideoRefusalError",
      code: "ios-device-video-unsupported",
    });
  });

  it("enforces physical Android G5 foreground fence at start and truncates mid-recording", async () => {
    let allowed = false;
    let startedCount = 0;
    const removed: string[] = [];
    const basePath = resolveNativeVideoBasePath(ws, "phone", "videos/phone.mp4", "open_session");

    const source: NativeVideoSource = {
      kind: "segmented-pull",
      codec: "mp4/h264",
      segmentTimeLimitSec: 180,
      checkForeground: async () =>
        allowed
          ? { allowed: true }
          : {
              allowed: false,
              code: "android-device-foreground-not-allowed",
              reason: "frontmost app left allowlist",
            },
      startSegment: async () => {
        startedCount += 1;
        return makeFakeProc();
      },
      pullSegment: async (_r, local) => {
        writeFileSync(local, Buffer.from("partial-mp4"));
      },
      removeRemoteSegment: async (remote) => {
        removed.push(remote);
      },
    };

    // Refused before spawning screenrecord when foreground is off-list at start.
    const refusedCtrl = new NativeVideoController(source, { workspaceRoot: ws, basePath });
    await expect(refusedCtrl.start()).rejects.toMatchObject({
      code: "android-device-foreground-not-allowed",
    });
    expect(startedCount).toBe(0);

    // Mid-recording foreground drop triggers truncation, pulls prefix, and cleans remote file.
    allowed = true;
    const state = newVideoRecorderState();
    const ctrl = new NativeVideoController(
      source,
      { workspaceRoot: ws, basePath },
      { foregroundPollMs: 15, state, token: "fg1" },
    );
    await ctrl.start();
    expect(startedCount).toBe(1);

    allowed = false;
    await new Promise((r) => setTimeout(r, 60));
    const summary = await ctrl.stop();
    expect(summary.truncated).toBe(true);
    expect(summary.truncatedCode).toBe("android-device-foreground-not-allowed");
    expect(summary.segments).toHaveLength(1);
    expect(summary.segments[0]!.truncated).toBe(true);
    expect(summary.segments[0]!.truncatedCode).toBe("android-device-foreground-not-allowed");
    expect(state.finalized).toBe(true);
    expect(state.truncatedCode).toBe("android-device-foreground-not-allowed");
    expect(removed).toEqual(["/data/local/tmp/browx-rec-fg1-000.mp4"]);
    expect(startedCount).toBe(1);
  });

  it("enforces time cap, segment cap, and size cap with precise truncation codes", async () => {
    // Time cap.
    const timeProc = makeFakeProc();
    const timeBase = resolveNativeVideoBasePath(ws, "t", "videos/time.mp4", "open_session");
    const timeCtrl = new NativeVideoController(
      {
        kind: "direct-file",
        codec: "mp4/h264",
        startSegment: async ({ localPath }) => {
          writeFileSync(localPath, Buffer.from("abc"));
          return timeProc;
        },
      },
      { workspaceRoot: ws, basePath: timeBase },
      { maxDurationMs: 25 },
    );
    await timeCtrl.start();
    await new Promise((r) => setTimeout(r, 70));
    const timeSummary = await timeCtrl.stop();
    expect(timeSummary.truncated).toBe(true);
    expect(timeSummary.truncatedCode).toBe("native-video-time-cap");
    expect(timeProc.stopCount).toBe(1);

    // Segment cap.
    const segProcs: FakeVideoProc[] = [];
    const segBase = resolveNativeVideoBasePath(ws, "s", "videos/seg.mp4", "open_session");
    const segCtrl = new NativeVideoController(
      {
        kind: "segmented-pull",
        codec: "mp4/h264",
        segmentTimeLimitSec: 180,
        startSegment: async () => {
          const p = makeFakeProc();
          segProcs.push(p);
          return p;
        },
        pullSegment: async (_r, local) => {
          writeFileSync(local, Buffer.from("ok"));
        },
        removeRemoteSegment: async () => undefined,
      },
      { workspaceRoot: ws, basePath: segBase },
      { maxSegments: 2 },
    );
    await segCtrl.start();
    segProcs[0]!.finish(0);
    await new Promise((r) => setTimeout(r, 25));
    expect(segProcs).toHaveLength(2);
    segProcs[1]!.finish(0);
    await new Promise((r) => setTimeout(r, 25));
    const segSummary = await segCtrl.stop();
    expect(segProcs).toHaveLength(2);
    expect(segSummary.segments).toHaveLength(2);
    expect(segSummary.truncated).toBe(true);
    expect(segSummary.truncatedCode).toBe("native-video-segment-cap");

    // Size cap on Android segmented pull.
    const sizeProcs: FakeVideoProc[] = [];
    const sizeBase = resolveNativeVideoBasePath(ws, "sz", "videos/size.mp4", "open_session");
    const sizeCtrl = new NativeVideoController(
      {
        kind: "segmented-pull",
        codec: "mp4/h264",
        segmentTimeLimitSec: 180,
        startSegment: async () => {
          const p = makeFakeProc();
          sizeProcs.push(p);
          return p;
        },
        pullSegment: async (_r, local) => {
          writeFileSync(local, Buffer.alloc(128, 1));
        },
        removeRemoteSegment: async () => undefined,
      },
      { workspaceRoot: ws, basePath: sizeBase },
      { maxTotalBytes: 100 },
    );
    await sizeCtrl.start();
    sizeProcs[0]!.finish(0);
    await new Promise((r) => setTimeout(r, 25));
    const sizeSummary = await sizeCtrl.stop();
    expect(sizeProcs).toHaveLength(1);
    expect(sizeSummary.truncated).toBe(true);
    expect(sizeSummary.truncatedCode).toBe("native-video-size-cap");
  });

  it("closes newly spawned child and removes remote temp file when stop() races start()", async () => {
    let releaseStart!: (proc: NativeVideoProcess) => void;
    const lateProc = makeFakeProc();
    const removed: string[] = [];
    const basePath = resolveNativeVideoBasePath(ws, "race", "videos/race.mp4", "open_session");

    const ctrl = new NativeVideoController(
      {
        kind: "segmented-pull",
        codec: "mp4/h264",
        segmentTimeLimitSec: 180,
        startSegment: () =>
          new Promise<NativeVideoProcess>((resolve) => {
            releaseStart = resolve;
          }),
        pullSegment: async () => undefined,
        removeRemoteSegment: async (remote) => {
          removed.push(remote);
        },
      },
      { workspaceRoot: ws, basePath },
      { token: "race1" },
    );

    const startPromise = ctrl.start();
    const stopPromise = ctrl.stop();
    releaseStart(lateProc);

    await Promise.all([startPromise, stopPromise]);
    expect(lateProc.stopCount).toBe(1);
    expect(lateProc.done).toBe(true);
    expect(removed).toEqual(["/data/local/tmp/browx-rec-race1-000.mp4"]);
  });

  it("coalesces concurrent stop() calls and isolates per-handle WeakMap state", async () => {
    let pullCount = 0;
    const makeSource = (): NativeVideoSource => ({
      kind: "segmented-pull",
      codec: "mp4/h264",
      segmentTimeLimitSec: 180,
      startSegment: async () => makeFakeProc(),
      pullSegment: async (_r, local) => {
        pullCount += 1;
        writeFileSync(local, Buffer.from("vid"));
      },
      removeRemoteSegment: async () => undefined,
    });

    const h1 = stubHandle(makeSource());
    const h2 = stubHandle(makeSource());
    const s1 = newVideoRecorderState();
    const s2 = newVideoRecorderState();

    await startNativeVideo(h1, s1, {
      workspaceRoot: ws,
      sessionId: "sess1",
      cfg: { path: "videos/s1.mp4" },
    });
    await startNativeVideo(h2, s2, {
      workspaceRoot: ws,
      sessionId: "sess2",
      cfg: { path: "videos/s2.mp4" },
    });

    const [r1a, r1b] = await Promise.all([stopNativeVideo(h1, s1), stopNativeVideo(h1, s1)]);
    expect(r1a?.segments).toHaveLength(1);
    expect(r1b?.segments).toHaveLength(1);
    expect(pullCount).toBe(1);
    expect(s1.finalized).toBe(true);
    expect(s2.finalized).toBe(false);

    await stopNativeVideo(h2, s2);
    expect(s2.finalized).toBe(true);
    expect(pullCount).toBe(2);
  });
});
