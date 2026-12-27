// Unit coverage for native `.browx` replay capture (RFC 0008 P3, RFC 0016):
// compact mask-before-cut hierarchy keyframes, password scrubbing, oldest-keyframe
// thinning under caps, device log streaming, relativePath-only video segment
// refs, ActionResult.structure preservation, close-during-start safety, and
// forward-compatible opening through both `readArtifact` and the offline player.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import type {
  DesktopDriver,
  DesktopGuard,
  DesktopSessionHandle,
  NativeLifecycle,
  NativeSessionHandle,
} from "../engine/index.js";
import type {
  NativeLogStream,
  NativeVideoExit,
  NativeVideoProcess,
} from "../engine/native-types.js";
import type { A11yNode } from "../page/a11y-types.js";
import { parseLogcatLine } from "../engine/adapters/android-app/adb-commands.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import { stopNativeDeviceLogs } from "../page/native-log-tail.js";
import { startNativeVideo, stopNativeVideo } from "../page/native-video.js";
import { RefRegistry } from "../page/refs.js";
import { newVideoRecorderState } from "../page/video.js";
import type { SessionEntry } from "../session/registry.js";
import type { BrowserSession } from "../session/types.js";
import { textCutFor } from "../util/frame-cap.js";
import { SecretRegistry } from "../util/secrets.js";
import type { Workspace } from "../util/workspace.js";
import { readArtifact, zipRead } from "./artifact.js";
import { activeNativeReplayFor, extractTouchPayload, secretTypedAlias } from "./native-capture.js";
import {
  compactNativeTree,
  KeyframeRing,
  MAX_KEYFRAME_TEXT_CHARS,
  mergeJsonlWithKeyframes,
} from "./native-tree.js";
import { openArtifact } from "./player/artifact-open.js";
import { buildTimeline } from "./player/model.js";
import { buildConsoleRows } from "./player/panels/console-panel.js";
import { indexEvents } from "./player/panels/event-index.js";
import { Redactor } from "./redact.js";
import { REPLAY_SCHEMA_VERSION, type NativeSecretTypedPayload } from "./schema.js";
import { ReplaySession } from "./session.js";
import {
  appLifecycleEvent,
  captureSegmentEvent,
  createClock,
  nativeHierarchyEvent,
  nativeSecretTypedEvent,
  nativeTouchEvent,
} from "./sources.js";

class FakeLogStream implements NativeLogStream {
  readonly scopeKey = "fake:scope";
  stopped = false;
  private lineListeners: Array<(line: string) => void> = [];
  onLine(listener: (line: string) => void): void {
    this.lineListeners.push(listener);
  }
  onError(_listener: (err: Error) => void): void {}
  onClose(_listener: () => void): void {}
  emit(line: string): void {
    if (this.stopped) return;
    for (const l of this.lineListeners) l(line);
  }
  stop(): void {
    this.stopped = true;
  }
}

function makeWorkspace(): { workspace: Workspace; dispose: () => void } {
  const root = mkdtempSync(join(tmpdir(), "browx-native-replay-"));
  const workspace: Workspace = {
    root,
    sub: (name) => join(root, name),
    defaultProfile: () => join(root, "profile"),
  };
  return { workspace, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

function expectNowhereInArchive(absolutePath: string, needleText: string): void {
  const needle = Buffer.from(needleText, "utf8");
  const archive = readFileSync(absolutePath);
  expect(archive.includes(needle), `raw archive must not contain ${needleText}`).toBe(false);
  for (const [name, data] of zipRead(archive)) {
    expect(data.includes(needle), `entry ${name} must not contain ${needleText}`).toBe(false);
    if (name.endsWith(".gz")) {
      expect(
        gunzipSync(data).includes(needle),
        `gunzipped ${name} must not contain ${needleText}`,
      ).toBe(false);
    }
  }
}

describe("compactNativeTree, KeyframeRing, and source adapters", () => {
  it("masks secrets BEFORE cutting text and unconditionally scrubs SecureTextField / password nodes", () => {
    const secrets = new SecretRegistry();
    const secretVal = "TOP_SECRET_ALPHA_99887766";
    secrets.register({ name: "APP_KEY", value: secretVal });

    const straddlingName = `${"a".repeat(MAX_KEYFRAME_TEXT_CHARS - 6)}${secretVal}${"b".repeat(40)}`;
    const userinfo = ["alice", "s3cret"].join(":");
    const tree: A11yNode = {
      ref: "e0",
      role: "root",
      name: `https://${userinfo}@api.example.com/items/1234567890?token=${secretVal}`,
      children: [
        {
          ref: "e1",
          role: "textbox",
          name: straddlingName,
          value: `bearer ${secretVal}`,
          children: [],
        },
        {
          ref: "e2",
          role: "textbox",
          name: "PIN",
          tag: "XCUIElementTypeSecureTextField",
          value: "987654",
          text: "987654",
          children: [],
        },
        {
          ref: "e3",
          role: "textbox",
          name: "Password",
          inputType: "password",
          value: "hunter2",
          text: "hunter2",
          children: [],
        },
        {
          ref: "e4",
          role: "textbox",
          name: "Short iOS PIN",
          tag: "SecureTextField",
          value: "445566",
          text: "445566",
          children: [],
        },
        {
          ref: "e5",
          role: "textbox",
          name: "macOS Keychain",
          tag: "AXSecureTextField",
          value: "mac-pass-1",
          text: "mac-pass-1",
          children: [],
        },
        {
          ref: "e6",
          role: "textbox",
          name: "Linux ATSPI Secret",
          tag: "password text",
          value: "linux-pass-2",
          text: "linux-pass-2",
          children: [],
        },
        {
          ref: "e7",
          role: "password",
          name: "Role Password",
          value: "role-pass-3",
          text: "role-pass-3",
          children: [],
        },
        {
          ref: "e8",
          role: "textbox",
          name: "Windows UIA Secure",
          value: "win-pass-4",
          text: "win-pass-4",
          children: [],
          secure: true,
        } as A11yNode,
        {
          ref: "e9",
          role: "textbox",
          name: "Android Password Flag",
          value: "droid-pass-5",
          text: "droid-pass-5",
          children: [],
          password: true,
        } as A11yNode,
      ],
    };

    const res = compactNativeTree(tree, textCutFor(secrets));
    expect(res.nodeCount).toBe(10);
    expect(res.truncated).toBe(true);
    const json = JSON.stringify(res.tree);
    expect(json).not.toContain(secretVal);
    expect(json).not.toContain("TOP_SECRET");
    for (const rawPass of [
      "987654",
      "hunter2",
      "445566",
      "mac-pass-1",
      "linux-pass-2",
      "role-pass-3",
      "win-pass-4",
      "droid-pass-5",
    ]) {
      expect(json, `raw password ${rawPass} must not appear`).not.toContain(rawPass);
    }
    expect(json).not.toContain("alice:s3cret");
    expect(res.tree.children?.[0]?.value).toBe("bearer <APP_KEY>");
    for (let i = 1; i <= 8; i++) {
      expect(res.tree.children?.[i]?.value).toBe("<secure>");
      expect(res.tree.children?.[i]?.text).toBeUndefined();
    }
  });

  it("bounds node count and depth on deep/wide trees", () => {
    const root: A11yNode = { ref: "e0", role: "root", children: [] };
    let cur = root;
    for (let i = 1; i <= 50; i++) {
      const next: A11yNode = { ref: `e${i}`, role: "group", name: `level-${i}`, children: [] };
      cur.children.push(next);
      cur = next;
    }
    const res = compactNativeTree(root, undefined, { maxDepth: 5, maxNodes: 10 });
    expect(res.truncated).toBe(true);
    expect(res.nodeCount).toBeLessThanOrEqual(6);
  });

  it("thins oldest keyframes first under count and byte caps and merges chronologically", () => {
    const ring = new KeyframeRing(3, 500);
    ring.push(
      10,
      JSON.stringify({ t: 10, type: "native/hierarchy", v: 1, payload: { id: 1 } }) + "\n",
    );
    ring.push(
      20,
      JSON.stringify({ t: 20, type: "native/hierarchy", v: 1, payload: { id: 2 } }) + "\n",
    );
    ring.push(
      30,
      JSON.stringify({ t: 30, type: "native/hierarchy", v: 1, payload: { id: 3 } }) + "\n",
    );
    ring.push(
      40,
      JSON.stringify({ t: 40, type: "native/hierarchy", v: 1, payload: { id: 4 } }) + "\n",
    );
    expect(ring.count).toBe(3);
    expect(ring.thinnedCount).toBe(1);

    const base = Buffer.from(
      [
        JSON.stringify({ t: 15, type: "action/call", v: 1, payload: { tool: "click" } }),
        JSON.stringify({
          t: 35,
          type: "action/result",
          v: 1,
          payload: { tool: "click", ok: true },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const merged = mergeJsonlWithKeyframes(base, ring.drain(), { baseEvents: 2 });
    expect(merged.mergedKeyframes).toBe(3);
    expect(merged.extraThinned).toBe(0);
    const times = merged.buffer
      .toString("utf8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { t: number }).t);
    expect(times).toEqual([15, 20, 30, 35, 40]);
  });

  it("records a blind secret fill as its alias and app only (native/secret-typed)", () => {
    const names = ["APP_PASSWORD"];
    const fill = { ref: "e7", value: "<APP_PASSWORD>" };
    expect(secretTypedAlias("fill", fill, true, names)).toBe("<APP_PASSWORD>");
    // Only a successful fill of a registered alias counts.
    expect(secretTypedAlias("fill", fill, false, names)).toBeUndefined();
    expect(secretTypedAlias("press", { key: "<APP_PASSWORD>" }, true, names)).toBeUndefined();
    expect(secretTypedAlias("fill", fill, true, ["OTHER"])).toBeUndefined();
    expect(secretTypedAlias("fill", { ref: "e7", value: "hunter2" }, true, names)).toBeUndefined();
    expect(secretTypedAlias("fill", "not-an-object", true, names)).toBeUndefined();

    const ctx = { clock: createClock(1000), redact: new Redactor() };
    // A caller that passes a richer object cannot add a value, a length or a
    // chunk count: the builder copies the two fields it allows.
    const richer = {
      alias: "<APP_PASSWORD>",
      appId: "com.acme.app",
      length: 12,
      chunks: 1,
    } as unknown as NativeSecretTypedPayload;
    const ev = nativeSecretTypedEvent(ctx, richer, 1500);
    expect(ev.type).toBe("native/secret-typed");
    expect(ev.payload).toEqual({ alias: "<APP_PASSWORD>", appId: "com.acme.app" });
    expect(nativeSecretTypedEvent(ctx, { alias: "<APP_PASSWORD>" }).payload).toEqual({
      alias: "<APP_PASSWORD>",
    });
  });

  it("refuses absolute or traversal paths in captureSegmentEvent", () => {
    const ctx = { clock: createClock(1000), redact: new Redactor() };
    expect(() =>
      captureSegmentEvent(ctx, {
        index: 0,
        relativePath: "/tmp/leak/video.mp4",
        codec: "mp4/h264",
        bytes: 10,
        startOffsetMs: 0,
        durationMs: 100,
        gapMs: 0,
      }),
    ).toThrow(/workspace-relative path/);
    expect(() =>
      captureSegmentEvent(ctx, {
        index: 0,
        relativePath: "../escape.mp4",
        codec: "mp4/h264",
        bytes: 10,
        startOffsetMs: 0,
        durationMs: 100,
        gapMs: 0,
      }),
    ).toThrow(/workspace-relative path/);

    const ok = captureSegmentEvent(ctx, {
      index: 0,
      relativePath: "videos/run.mp4",
      codec: "mp4/h264",
      bytes: 64,
      startOffsetMs: 10,
      durationMs: 500,
      gapMs: 0,
    });
    expect(ok.type).toBe("capture/segment");
    expect(ok.v).toBe(1);
    expect(ok.payload.relativePath).toBe("videos/run.mp4");

    expect(
      nativeHierarchyEvent(ctx, { trigger: "start", platform: "android", tree: {}, nodeCount: 1 })
        .type,
    ).toBe("native/hierarchy");
    expect(nativeTouchEvent(ctx, { kind: "click", point: { x: 10, y: 20 } }).type).toBe(
      "native/touch",
    );
    expect(appLifecycleEvent(ctx, { event: "launch", appId: "com.acme.app" }).type).toBe(
      "app/lifecycle",
    );
  });
});

describe("ReplaySession on native mobile and desktop sessions", () => {
  let ws: { workspace: Workspace; dispose: () => void };
  beforeEach(() => {
    ws = makeWorkspace();
  });
  afterEach(() => {
    ws.dispose();
  });

  it("captures hierarchy keyframes, device logs, touch, lifecycle, structure diffs, and relativePath-only video segments on android-app", async () => {
    const secrets = new SecretRegistry();
    const earlySecret = "EARLY_NATIVE_SECRET_112233";
    const lateSecret = "LATE_NATIVE_SECRET_445566";
    secrets.register({ name: "EARLY_KEY", value: earlySecret });

    const logStream = new FakeLogStream();
    const PHONE_SERIAL = "R5CT-SECRET-SERIAL-999";
    let screenVersion = 0;

    let stopProc!: () => void;
    const makeVideoProc = (): NativeVideoProcess => {
      let done = false;
      const exited = new Promise<NativeVideoExit>((resolve) => {
        stopProc = () => {
          if (done) return;
          done = true;
          resolve({ code: 0, signal: "SIGINT", stderr: "" });
        };
      });
      return {
        get done() {
          return done;
        },
        exited,
        stop: async () => {
          stopProc();
          return exited;
        },
      };
    };

    const handle: NativeSessionHandle = {
      engine: "android-app",
      platform: "android",
      deviceId: PHONE_SERIAL,
      app: { appId: "com.acme.shop" },
      lifecycle: {} as NativeLifecycle,
      deviceLogs: {
        resolveScope: async () => ({
          kind: "ok",
          scopeKey: "app:com.acme.shop:pid:777",
          appKey: "com.acme.shop",
          start: async () => logStream,
        }),
        parseLine: parseLogcatLine,
      },
      videoRecorder: {
        kind: "segmented-pull",
        codec: "mp4/h264",
        segmentTimeLimitSec: 180,
        startSegment: async () => makeVideoProc(),
        pullSegment: async (_remote, localPath) => {
          const { writeFileSync } = await import("node:fs");
          writeFileSync(localPath, Buffer.from("fake-mp4-ftyp-bytes"));
        },
        removeRemoteSegment: async () => undefined,
      },
      close: async () => undefined,
    };

    const session: BrowserSession = {
      mode: "managed",
      ownsBrowser: false,
      engine: "android-app",
      native: () => handle,
      close: async () => undefined,
    };

    const videoState = newVideoRecorderState();
    await startNativeVideo(handle, videoState, {
      workspaceRoot: ws.workspace.root,
      sessionId: "android-s1",
      cfg: { path: "videos/shop.mp4" },
    });

    const entry = {
      id: "android-s1",
      secrets,
      session,
      refs: new RefRegistry(),
      video: videoState,
      snapshotSubstrate: {
        engine: "android-app",
        compose: async () => {
          screenVersion += 1;
          const tree: A11yNode = {
            ref: "e0",
            role: "root",
            name: "app://com.acme.shop/",
            children: [
              {
                ref: "e1",
                role: "button",
                name: `Checkout v${screenVersion} ${earlySecret} ${lateSecret}`,
                testId: "checkout-btn",
                children: [],
              },
              {
                ref: "e2",
                role: "textbox",
                name: "PIN",
                inputType: "password",
                value: "123456",
                children: [],
              },
            ],
          };
          return {
            tree,
            stats: {
              tier: "a11y" as const,
              a11yInteractive: 2,
              domWalkEntries: 0,
              domWalkNew: 0,
              domWalkCombined: 0,
            },
            warnings: [],
          };
        },
        a11yTree: async () => null,
      },
    } as unknown as SessionEntry;

    const replay = new ReplaySession(entry);
    await replay.start({ tier: "replay", maxKeyframes: 2 }, ws.workspace);
    expect(activeNativeReplayFor(session)).toBeDefined();

    // Emit live device log line containing both an early secret and a later secret.
    logStream.emit(`12-01 19:00:00.001  777  777 I Shop: token=${earlySecret} late=${lateSecret}`);

    // Dispatch actions that trigger touch, lifecycle, structure diff, and keyframes (3 total -> 1 thinned).
    replay.noteCall("click", { ref: "e1", coords: { x: 120, y: 340 } });
    replay.noteResult(
      "click",
      {
        ok: true,
        structure: { appeared: [{ role: "dialog", name: "Confirm" }], removed: [], newTabs: [] },
      },
      { ref: "e1", coords: { x: 120, y: 340 } },
    );

    replay.noteCall("app_foreground", {});
    replay.noteResult("app_foreground", { ok: true, appId: "com.acme.shop", activity: ".Pay" }, {});

    replay.noteCall("click", { ref: "e1" });
    replay.noteResult("click", { ok: true }, { ref: "e1" });

    // Finalize video segment before ending replay.
    await stopNativeVideo(handle, videoState);

    // Register lateSecret AFTER events were captured to verify remaskEventLog covers keyframes + logs.
    secrets.register({ name: "LATE_KEY", value: lateSecret });

    const end = await replay.end(ws.workspace);
    expect(activeNativeReplayFor(session)).toBeUndefined();
    expect(logStream.stopped).toBe(true);

    // No raw secret, no password, no device serial, and no host workspace path in the archive!
    expectNowhereInArchive(end.absolutePath, earlySecret);
    expectNowhereInArchive(end.absolutePath, lateSecret);
    expectNowhereInArchive(end.absolutePath, "123456");
    expectNowhereInArchive(end.absolutePath, PHONE_SERIAL);
    expectNowhereInArchive(end.absolutePath, ws.workspace.root);
    // Video pixels must NEVER be inlined inside the .browx zip!
    const zipEntries = zipRead(readFileSync(end.absolutePath));
    expect([...zipEntries.keys()].some((k) => k.endsWith(".mp4") || k.endsWith(".webm"))).toBe(
      false,
    );

    // Verify through Node reader (`readArtifact`) AND browser/offline player (`openArtifact` + `buildTimeline`).
    const art = await readArtifact(ws.workspace.root, end.path);
    expect(art.manifest.schemaVersion).toBe(REPLAY_SCHEMA_VERSION);
    expect(art.manifest.device).toEqual({ platform: "android", appId: "com.acme.shop" });
    expect(art.manifest.videoTotalGapMs).toBe(0);
    expect(art.manifest.thinnedKeyframes).toBe(1);
    expect(art.manifest.counts["native/hierarchy"]).toBe(2);
    expect(art.manifest.counts["capture/segment"]).toBe(1);
    expect(art.manifest.counts["native/touch"]).toBe(2);
    expect(art.manifest.counts["console/message"]).toBe(1);

    const segEv = art.events.find((e) => e.type === "capture/segment");
    expect(segEv?.payload).toMatchObject({
      index: 0,
      relativePath: "videos/shop.mp4",
      codec: "mp4/h264",
      gapMs: 0,
    });
    const clickRes = art.events.find(
      (e) => e.type === "action/result" && (e.payload as { tool?: string }).tool === "click",
    );
    expect(
      (clickRes?.payload as { structure?: { appeared?: unknown[] } }).structure?.appeared,
    ).toHaveLength(1);

    // Offline player opens the native archive with zero unknown types and renders device logs in console panel.
    const opened = await openArtifact(new Uint8Array(await readFile(end.absolutePath)));
    expect(opened.digestVerified).toBe(true);
    const model = buildTimeline(opened.events);
    expect(model.unknownTypes).toEqual([]);
    const index = indexEvents(opened.events);
    expect(index.count("native/hierarchy")).toBe(2);
    expect(index.count("capture/segment")).toBe(1);
    expect(model.steps.map((s) => s.tool)).toEqual(["click", "app_foreground", "click"]);
    const consoleRows = buildConsoleRows(index);
    expect(consoleRows).toHaveLength(1);
    expect(consoleRows[0]?.text).toBe("Shop: token=<EARLY_KEY> late=<LATE_KEY>");

    stopNativeDeviceLogs(handle);
  });

  it("captures hierarchy keyframes and lifecycle on desktop sessions (RFC 0016)", async () => {
    const desktopHandle: DesktopSessionHandle = {
      engine: "macos-app",
      platform: "macos",
      target: { identity: "com.apple.TextEdit", pid: 9001, name: "TextEdit", launched: false },
      driver: {} as DesktopDriver,
      guard: {} as DesktopGuard,
      windowLock: new SessionWindowLock(),
      close: async () => undefined,
    };
    const session: BrowserSession = {
      mode: "managed",
      ownsBrowser: false,
      engine: "macos-app",
      desktop: () => desktopHandle,
      close: async () => undefined,
    };
    const entry = {
      id: "desk-s1",
      secrets: new SecretRegistry(),
      session,
      refs: new RefRegistry(),
      snapshotSubstrate: {
        engine: "macos-app",
        compose: async () => ({
          tree: {
            ref: "e0",
            role: "window",
            name: "Untitled",
            children: [{ ref: "e1", role: "button", name: "Save", children: [] }],
          },
          stats: {
            tier: "a11y" as const,
            a11yInteractive: 1,
            domWalkEntries: 0,
            domWalkNew: 0,
            domWalkCombined: 0,
          },
          warnings: [],
        }),
        a11yTree: async () => null,
      },
    } as unknown as SessionEntry;

    const replay = new ReplaySession(entry);
    await replay.start({ tier: "replay" }, ws.workspace);
    replay.noteCall("click", { ref: "e1" });
    replay.noteResult("click", { ok: true }, { ref: "e1" });
    const end = await replay.end(ws.workspace);

    const art = await readArtifact(ws.workspace.root, end.path);
    expect(art.manifest.engine).toBe("macos-app");
    expect(art.manifest.device).toEqual({ platform: "macos", appId: "com.apple.TextEdit" });
    expect(art.manifest.counts["native/hierarchy"]).toBe(2);
    expect(art.manifest.counts["app/lifecycle"]).toBe(2);
    expect(art.manifest.counts["native/touch"]).toBe(1);
  });

  it("skips native/hierarchy at tier='actions' and gracefully tolerates refused device logs (real iPhone / G5)", async () => {
    let composeCalls = 0;
    const handle: NativeSessionHandle = {
      engine: "ios-app",
      platform: "ios",
      deviceId: "IPHONE-UDID-DO-NOT-LEAK",
      app: { appId: "com.acme.ios" },
      lifecycle: {} as NativeLifecycle,
      deviceLogs: {
        resolveScope: async () => ({
          kind: "refusal",
          error: "ios-device-log-unsupported: real device log streaming is not available",
        }),
        parseLine: () => null,
      },
      close: async () => undefined,
    };
    const session: BrowserSession = {
      mode: "managed",
      ownsBrowser: false,
      engine: "ios-app",
      native: () => handle,
      close: async () => undefined,
    };
    const entry = {
      id: "ios-actions",
      secrets: new SecretRegistry(),
      session,
      refs: new RefRegistry(),
      snapshotSubstrate: {
        engine: "ios-app",
        compose: async () => {
          composeCalls += 1;
          return {
            tree: { ref: "e0", role: "root", children: [] },
            stats: {
              tier: "empty" as const,
              a11yInteractive: 0,
              domWalkEntries: 0,
              domWalkNew: 0,
              domWalkCombined: 0,
            },
            warnings: [],
          };
        },
        a11yTree: async () => null,
      },
    } as unknown as SessionEntry;

    const replay = new ReplaySession(entry);
    await replay.start({ tier: "actions" }, ws.workspace);
    replay.noteCall("click", { ref: "e1" });
    replay.noteResult("click", { ok: true }, { ref: "e1" });
    const end = await replay.end(ws.workspace);

    expect(composeCalls).toBe(0);
    expectNowhereInArchive(end.absolutePath, "IPHONE-UDID-DO-NOT-LEAK");
    const art = await readArtifact(ws.workspace.root, end.path);
    expect(art.manifest.counts["native/hierarchy"]).toBeUndefined();
    expect(art.manifest.counts["console/message"]).toBeUndefined();
    expect(art.manifest.counts["app/lifecycle"]).toBe(2);
    stopNativeDeviceLogs(handle);
  });

  it("cleans up device log stream and temp jsonl when abort() races start() (close-during-start)", async () => {
    let releaseStream!: (s: NativeLogStream) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const lateStream = new FakeLogStream();
    const handle: NativeSessionHandle = {
      engine: "android-app",
      platform: "android",
      deviceId: "emulator-5554",
      app: { appId: "com.acme.race" },
      lifecycle: {} as NativeLifecycle,
      deviceLogs: {
        resolveScope: async () => ({
          kind: "ok",
          scopeKey: "app:com.acme.race:pid:888",
          appKey: "com.acme.race",
          start: () =>
            new Promise<NativeLogStream>((resolve) => {
              releaseStream = resolve;
              markEntered();
            }),
        }),
        parseLine: parseLogcatLine,
      },
      close: async () => undefined,
    };
    const session: BrowserSession = {
      mode: "managed",
      ownsBrowser: false,
      engine: "android-app",
      native: () => handle,
      close: async () => undefined,
    };
    const entry = {
      id: "race-s1",
      secrets: new SecretRegistry(),
      session,
      refs: new RefRegistry(),
    } as unknown as SessionEntry;

    const replay = new ReplaySession(entry);
    const startP = replay.start({ tier: "actions" }, ws.workspace);
    await entered;
    const abortP = replay.abort();
    releaseStream(lateStream);

    await expect(startP).rejects.toThrow(/aborted|closed/i);
    await abortP;
    expect(replay.active()).toBe(false);
    expect(activeNativeReplayFor(session)).toBeUndefined();
    expect(lateStream.stopped).toBe(true);
    stopNativeDeviceLogs(handle);
  });

  it("flushes a queued in-flight post-action keyframe on end() while abort() cancels it", async () => {
    let composeCount = 0;
    let releaseActionCompose!: () => void;
    let markActionComposeEntered!: () => void;
    let actionComposeEntered = new Promise<void>((resolve) => {
      markActionComposeEntered = resolve;
    });

    const desktopHandle: DesktopSessionHandle = {
      engine: "macos-app",
      platform: "macos",
      target: { identity: "com.apple.Notes", pid: 4001, name: "Notes", launched: false },
      driver: {} as DesktopDriver,
      guard: {} as DesktopGuard,
      windowLock: new SessionWindowLock(),
      close: async () => undefined,
    };
    const session: BrowserSession = {
      mode: "managed",
      ownsBrowser: false,
      engine: "macos-app",
      desktop: () => desktopHandle,
      close: async () => undefined,
    };
    const entry = {
      id: "flush-s1",
      secrets: new SecretRegistry(),
      session,
      refs: new RefRegistry(),
      snapshotSubstrate: {
        engine: "macos-app",
        compose: async () => {
          composeCount += 1;
          const idx = composeCount;
          if (idx === 2 || idx === 4) {
            await new Promise<void>((resolve) => {
              releaseActionCompose = resolve;
              markActionComposeEntered();
            });
          }
          return {
            tree: {
              ref: "e0",
              role: "window",
              name: `Screen-${idx}`,
              children: [],
            },
            stats: {
              tier: "a11y" as const,
              a11yInteractive: 1,
              domWalkEntries: 0,
              domWalkNew: 0,
              domWalkCombined: 0,
            },
            warnings: [],
          };
        },
        a11yTree: async () => null,
      },
    } as unknown as SessionEntry;

    // 1. Graceful end(): queued post-action keyframe (Screen-2) resolves AFTER end() begins and MUST land in archive.
    const replay = new ReplaySession(entry);
    await replay.start({ tier: "replay" }, ws.workspace);
    replay.noteCall("click", { ref: "e0" });
    replay.noteResult("click", { ok: true }, { ref: "e0" });
    await actionComposeEntered;

    const endP = replay.end(ws.workspace);
    releaseActionCompose();
    const ended = await endP;

    const art = await readArtifact(ws.workspace.root, ended.path);
    const hierarchies = art.events.filter((e) => e.type === "native/hierarchy");
    expect(hierarchies).toHaveLength(2);
    expect(JSON.stringify(hierarchies[1]?.payload)).toContain("Screen-2");

    // 2. abort(): queued post-action keyframe (Screen-4) is cancelled cleanly and recorder leaves WeakMap.
    actionComposeEntered = new Promise<void>((resolve) => {
      markActionComposeEntered = resolve;
    });
    await replay.start({ tier: "replay" }, ws.workspace);
    replay.noteCall("click", { ref: "e0" });
    replay.noteResult("click", { ok: true }, { ref: "e0" });
    await actionComposeEntered;

    const abortP = replay.abort();
    releaseActionCompose();
    await abortP;
    expect(replay.active()).toBe(false);
    expect(activeNativeReplayFor(session)).toBeUndefined();
  });

  it("leaves segment counters untouched if captureSegmentEvent rejects a non-relative path", async () => {
    const handle: NativeSessionHandle = {
      engine: "android-app",
      platform: "android",
      deviceId: "emulator-5554",
      app: { appId: "com.acme.badseg" },
      lifecycle: {} as NativeLifecycle,
      close: async () => undefined,
    };
    const session: BrowserSession = {
      mode: "managed",
      ownsBrowser: false,
      engine: "android-app",
      native: () => handle,
      close: async () => undefined,
    };
    const videoState = newVideoRecorderState();
    videoState.native = true;
    videoState.segments = [
      {
        index: 0,
        relativePath: "/etc/passwd",
        bytes: 42,
        codec: "mp4/h264",
        startedAt: Date.now(),
        endedAt: Date.now() + 100,
        gapMs: 250,
      },
    ];
    const entry = {
      id: "badseg-s1",
      secrets: new SecretRegistry(),
      session,
      refs: new RefRegistry(),
      video: videoState,
    } as unknown as SessionEntry;

    const replay = new ReplaySession(entry);
    await expect(replay.start({ tier: "actions" }, ws.workspace)).rejects.toThrow(
      /workspace-relative path/,
    );
    expect(replay.active()).toBe(false);
    expect(activeNativeReplayFor(session)).toBeUndefined();

    // Now start cleanly, then inject an invalid path on stop_video -> rejects without corrupting counters,
    // and replacing with a valid relative path emits index 0 cleanly.
    videoState.segments = [];
    await replay.start({ tier: "actions" }, ws.workspace);
    videoState.segments = [
      {
        index: 0,
        relativePath: "../escape.mp4",
        bytes: 42,
        codec: "mp4/h264",
        startedAt: Date.now(),
        endedAt: Date.now() + 100,
        gapMs: 500,
      },
    ];
    expect(() => replay.noteResult("stop_video", { ok: true }, {})).toThrow(
      /workspace-relative path/,
    );

    videoState.segments = [
      {
        index: 0,
        relativePath: "videos/clean.mp4",
        bytes: 64,
        codec: "mp4/h264",
        startedAt: Date.now(),
        endedAt: Date.now() + 100,
        gapMs: 12,
      },
    ];
    const ended = await replay.end(ws.workspace);
    const art = await readArtifact(ws.workspace.root, ended.path);
    expect(art.manifest.videoTotalGapMs).toBe(12);
    expect(art.manifest.counts["capture/segment"]).toBe(1);
  });
});

describe("native/touch payload", () => {
  const from = { x: 1, y: 2 };
  const to = { x: 30, y: 40 };

  it("records both ends of a drag between coords targets", () => {
    const args = { from: { coords: from }, to: { coords: to } };
    expect(extractTouchPayload("drag", args)).toEqual({ kind: "drag", point: from, to });
  });

  it("records both ends of a swipe given as bare points", () => {
    expect(extractTouchPayload("gesture_swipe", { from, to })).toEqual({
      kind: "gesture_swipe",
      point: from,
      to,
    });
  });
});
