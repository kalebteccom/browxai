import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./tool-metadata.js";
import type {
  NativeLifecycle,
  NativeSessionHandle,
  NativeVideoExit,
  NativeVideoProcess,
} from "../engine/native-types.js";
import { hasEngine, registerEngine } from "../engine/registry.js";
import type { EngineKind } from "../engine/types.js";
import { stopNativeVideo } from "../page/native-video.js";
import type { VideoRecorderState } from "../page/video-types.js";
import { SessionRegistry, type SessionEntry } from "../session/registry.js";
import type { BrowserSession } from "../session/types.js";
import { resolveCapabilities } from "../util/capabilities.js";
import { ConfigStore } from "../util/config-store.js";
import { resolveWorkspace } from "../util/workspace.js";
import { jsonResultWithEstimate } from "./json-result.js";
import { buildSessionRegistry } from "./session-registry.js";
import {
  executeGetVideo,
  executeStopVideo,
  readBoundedRegularFileNoFollow,
} from "./video-tool-helpers.js";

function parseBody<T>(res: { content: Array<{ type: string; text?: string }> }): {
  text: string;
  body: T;
} {
  const text = (res.content[0] as { text: string }).text;
  return { text, body: JSON.parse(text) as T };
}

function makeEnv() {
  const okText = (body: Record<string, unknown>) => jsonResultWithEstimate(body);
  const errText = (tool: string, err: unknown) =>
    okText({ ok: false, tool, error: err instanceof Error ? err.message : String(err) });
  return { okText, errText };
}

function stubEntry(id: string, video: VideoRecorderState): SessionEntry {
  return {
    id,
    mode: "persistent",
    session: { mode: "managed", ownsBrowser: false, engine: "android-app", close: async () => {} },
    video,
    permission: { current: () => ({ mode: "raise" }) },
    notification: { current: () => ({ mode: "allow" }) },
    fsPicker: { current: () => ({ mode: "raise" }) },
  } as unknown as SessionEntry;
}

describe("video-tool-helpers and SessionRegistry closedVideos security invariants", () => {
  let ws: string;
  let outsideDir: string;

  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "browx-vid-helpers-ws-"));
    outsideDir = mkdtempSync(join(tmpdir(), "browx-vid-helpers-out-"));
    mkdirSync(join(ws, "videos"), { recursive: true });
  });

  afterEach(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it("surfaces truncatedCode and segments: [] cleanly when all native segments were discarded or failed", async () => {
    const env = makeEnv();
    for (const code of ["android-device-foreground-not-allowed", "native-video-pull-failed"]) {
      const video: VideoRecorderState = {
        active: true,
        native: true,
        finalized: true,
        pendingFinalize: false,
        targetPath: join(ws, "videos/phone.mp4"),
        relativePath: "videos/phone.mp4",
        codec: "mp4/h264",
        segmented: true,
        segments: [],
        truncated: true,
        truncatedCode: code,
        truncatedReason: `truncated due to ${code}`,
      };
      const reg = new SessionRegistry(
        async (id) => stubEntry(id, video),
        async () => undefined,
      );
      await reg.get("s1");
      const res = parseBody<{
        ok: boolean;
        segmentCount?: number;
        segments?: unknown[];
        truncated?: boolean;
        truncatedCode?: string;
      }>(
        await executeGetVideo(
          { session: "s1", format: "path" },
          { registry: reg, entryFor: (s) => reg.get(s), workspaceRoot: ws, ...env },
        ),
      );
      expect(res.body.ok, res.text).toBe(true);
      expect(res.body.segmentCount, res.text).toBe(0);
      expect(res.body.segments, res.text).toEqual([]);
      expect(res.body.truncated, res.text).toBe(true);
      expect(res.body.truncatedCode, res.text).toBe(code);
    }
  });

  it("blocks symlink-swap TOCTOU outside $BROWX_WORKSPACE on both native and browser get_video({format:'bytes'})", async () => {
    if (process.platform === "win32") return;
    const env = makeEnv();
    const secretMarker = "outside-workspace-canary-value";
    const outsideFile = join(outsideDir, "outside-secret.bin");
    writeFileSync(outsideFile, secretMarker);

    // Native segment swapped with symlink pointing outside workspace.
    const nativeTarget = join(ws, "videos/seg.mp4");
    writeFileSync(nativeTarget, "legit");
    unlinkSync(nativeTarget);
    symlinkSync(outsideFile, nativeTarget);

    const nativeVideo: VideoRecorderState = {
      active: true,
      native: true,
      finalized: true,
      pendingFinalize: false,
      targetPath: nativeTarget,
      relativePath: "videos/seg.mp4",
      codec: "mp4/h264",
      segmented: true,
      segments: [
        {
          index: 0,
          relativePath: "videos/seg.mp4",
          bytes: 5,
          codec: "mp4/h264",
          startedAt: 1,
          endedAt: 2,
          gapMs: 0,
        },
      ],
    };
    const nativeReg = new SessionRegistry(
      async (id) => stubEntry(id, nativeVideo),
      async () => undefined,
    );
    await nativeReg.get("nat");
    await nativeReg.close("nat");

    const nativeRes = parseBody<{ ok: boolean; error?: string; videoBase64?: string }>(
      await executeGetVideo(
        { session: "nat", format: "bytes" },
        { registry: nativeReg, entryFor: (s) => nativeReg.get(s), workspaceRoot: ws, ...env },
      ),
    );
    expect(nativeRes.body.ok, nativeRes.text).toBe(false);
    expect(nativeRes.body.error, nativeRes.text).toMatch(
      /resolves through a link to a path outside/i,
    );
    expect(nativeRes.body.videoBase64).toBeUndefined();
    expect(nativeRes.text).not.toContain(secretMarker);

    // Browser .webm swapped with symlink pointing outside workspace.
    const browserTarget = join(ws, "videos/run.webm");
    symlinkSync(outsideFile, browserTarget);
    const browserVideo: VideoRecorderState = {
      active: true,
      finalized: true,
      pendingFinalize: false,
      targetPath: browserTarget,
    };
    const browserReg = new SessionRegistry(
      async (id) => stubEntry(id, browserVideo),
      async () => undefined,
    );
    await browserReg.get("web");
    await browserReg.close("web");

    const browserRes = parseBody<{ ok: boolean; error?: string; videoBase64?: string }>(
      await executeGetVideo(
        { session: "web", format: "bytes" },
        { registry: browserReg, entryFor: (s) => browserReg.get(s), workspaceRoot: ws, ...env },
      ),
    );
    expect(browserRes.body.ok, browserRes.text).toBe(false);
    expect(browserRes.body.error, browserRes.text).toMatch(
      /resolves through a link to a path outside/i,
    );
    expect(browserRes.body.videoBase64).toBeUndefined();
    expect(browserRes.text).not.toContain(secretMarker);
  });

  it("evicts closedVideos immediately when a reopen attempt fails on the same session id", async () => {
    let failFactory = false;
    const video: VideoRecorderState = {
      active: true,
      native: true,
      finalized: true,
      pendingFinalize: false,
      targetPath: join(ws, "videos/old.mp4"),
      relativePath: "videos/old.mp4",
      segments: [],
    };
    const reg = new SessionRegistry(
      async (id) => {
        if (failFactory) throw new Error("reopen-refused");
        return stubEntry(id, video);
      },
      async () => undefined,
    );

    await reg.get("reuse");
    await reg.close("reuse");
    expect(reg.lastClosedVideo("reuse")).toBeDefined();

    failFactory = true;
    await expect(reg.get("reuse")).rejects.toThrow("reopen-refused");
    expect(reg.lastClosedVideo("reuse")).toBeUndefined();
  });

  it("rejects unfinalized browser videos for both live and closed sessions", async () => {
    const env = makeEnv();
    const targetPath = join(ws, "videos/unfinalized.webm");
    writeFileSync(targetPath, "partial-webm");
    const unfinalizedBrowser: VideoRecorderState = {
      active: true,
      finalized: false,
      pendingFinalize: true,
      targetPath,
    };
    const reg = new SessionRegistry(
      async (id) =>
        ({
          ...stubEntry(id, unfinalizedBrowser),
          session: {
            mode: "managed",
            ownsBrowser: false,
            engine: "chromium",
            close: async () => {},
          },
        }) as unknown as SessionEntry,
      async () => undefined,
    );

    await reg.get("live-unfin");
    const liveRes = parseBody<{ ok: boolean; error?: string; videoBase64?: string }>(
      await executeGetVideo(
        { session: "live-unfin", format: "bytes" },
        { registry: reg, entryFor: (s) => reg.get(s), workspaceRoot: ws, ...env },
      ),
    );
    expect(liveRes.body.ok, liveRes.text).toBe(false);
    expect(liveRes.body.error, liveRes.text).toMatch(/not yet finalized/i);
    expect(liveRes.body.videoBase64).toBeUndefined();

    await reg.close("live-unfin");
    const closedRes = parseBody<{ ok: boolean; error?: string; videoBase64?: string }>(
      await executeGetVideo(
        { session: "live-unfin", format: "bytes" },
        { registry: reg, entryFor: (s) => reg.get(s), workspaceRoot: ws, ...env },
      ),
    );
    expect(closedRes.body.ok, closedRes.text).toBe(false);
    expect(closedRes.body.error, closedRes.text).toMatch(/not finalized/i);
    expect(closedRes.body.videoBase64).toBeUndefined();
  });

  it("peeks registry without calling entryFor on absent sessions for get_video and stop_video", async () => {
    const env = makeEnv();
    let entryForCalls = 0;
    const reg = new SessionRegistry(
      async (id) => {
        entryForCalls += 1;
        return stubEntry(id, { active: false, finalized: false, pendingFinalize: false });
      },
      async () => undefined,
    );

    const getRes = parseBody<{ ok: boolean; error?: string }>(
      await executeGetVideo(
        { session: "missing", format: "path" },
        {
          registry: reg,
          entryFor: async (s) => {
            entryForCalls += 1;
            return reg.get(s);
          },
          workspaceRoot: ws,
          ...env,
        },
      ),
    );
    expect(getRes.body.ok, getRes.text).toBe(false);
    expect(getRes.body.error, getRes.text).toMatch(/no active session/i);
    expect(entryForCalls).toBe(0);

    const stopRes = parseBody<{ ok: boolean; error?: string }>(
      await executeStopVideo(undefined, env, { session: "missing", registry: reg }),
    );
    expect(stopRes.body.ok, stopRes.text).toBe(false);
    expect(stopRes.body.error, stopRes.text).toMatch(/no active session/i);
    expect(entryForCalls).toBe(0);
  });

  it("readBoundedRegularFileNoFollow reads regular files and refuses missing, oversize, symlink, and FIFO", () => {
    const okPath = join(ws, "videos/ok.bin");
    writeFileSync(okPath, "hello");
    expect(readBoundedRegularFileNoFollow(okPath, 5)?.toString("utf8")).toBe("hello");
    expect(readBoundedRegularFileNoFollow(okPath, 4)).toBeUndefined();
    expect(readBoundedRegularFileNoFollow(join(ws, "videos/missing.bin"), 64)).toBeUndefined();
    expect(readBoundedRegularFileNoFollow(join(ws, "videos"), 64)).toBeUndefined();

    if (process.platform === "win32") return;
    const linkPath = join(ws, "videos/link.bin");
    symlinkSync(okPath, linkPath);
    expect(readBoundedRegularFileNoFollow(linkPath, 64)).toBeUndefined();

    const fifoPath = join(ws, "videos/pipe.fifo");
    execFileSync("mkfifo", [fifoPath]);
    expect(readBoundedRegularFileNoFollow(fifoPath, 64)).toBeUndefined();
  });

  it("closes session and stops spawned native video child if postWire throws after startNativeVideo", async () => {
    const FAIL_ENGINE = "synthetic-video-postwire-fail" as EngineKind;
    let sessionClosed = false;
    let procStopCount = 0;
    const removedRemote: string[] = [];

    const makeProc = (): NativeVideoProcess => {
      let resolveExit!: (e: NativeVideoExit) => void;
      const exited = new Promise<NativeVideoExit>((r) => {
        resolveExit = r;
      });
      let done = false;
      return {
        get done() {
          return done;
        },
        exited,
        async stop() {
          procStopCount += 1;
          if (!done) {
            done = true;
            resolveExit({ code: 0, signal: "SIGINT", stderr: "" });
          }
          return exited;
        },
      };
    };

    if (!hasEngine(FAIL_ENGINE)) {
      registerEngine({
        kind: FAIL_ENGINE,
        capabilities: {
          engine: FAIL_ENGINE,
          subInterfaces: new Set(["lifecycle", "capture"]),
          deep: false,
        },
        makeAdapter: async (): Promise<BrowserSession> => {
          const handle: NativeSessionHandle = {
            engine: FAIL_ENGINE,
            platform: "android",
            deviceId: "emulator-5554",
            app: { appId: "com.acme.app" },
            lifecycle: {} as NativeLifecycle,
            videoRecorder: {
              kind: "segmented-pull",
              codec: "mp4/h264",
              segmentTimeLimitSec: 180,
              startSegment: async () => makeProc(),
              pullSegment: async () => undefined,
              removeRemoteSegment: async (remote) => {
                removedRemote.push(remote);
              },
            },
            close: async () => {
              sessionClosed = true;
              await stopNativeVideo(handle);
            },
          };
          return {
            mode: "managed",
            ownsBrowser: false,
            engine: FAIL_ENGINE,
            native: () => handle,
            close: () => handle.close(),
          };
        },
        makeSubstrates: () => ({
          actions: () => ({}) as never,
          capture: () => ({}) as never,
          storage: () => ({}) as never,
          script: () => ({}) as never,
          emulation: () => ({}) as never,
          snapshot: () => ({}) as never,
          network: () =>
            ({
              http: {} as never,
              ws: {} as never,
              attach: async () => undefined,
              setSecrets: () => undefined,
            }) as never,
          target: () => ({}) as never,
          element: () => ({}) as never,
          events: () => ({ engine: FAIL_ENGINE, subscribe: () => () => undefined }),
        }),
        postWire: () => {
          throw new Error("postwire-boom");
        },
      });
    }

    const workspace = resolveWorkspace({ BROWX_WORKSPACE: ws });
    const configStore = new ConfigStore(workspace.root);
    const resolvedConfig = configStore.resolve();
    const caps = resolveCapabilities({
      BROWX_CAPABILITIES: "read,navigation,action,human,file-io",
    });
    const registry = buildSessionRegistry({
      opts: { headless: true, browserType: FAIL_ENGINE },
      resolvedConfig,
      configStore,
      caps,
      workspace,
      serverEngine: FAIL_ENGINE,
      serverDefaultMode: "persistent",
    });

    await expect(
      registry.get("pw-fail", {
        engine: FAIL_ENGINE,
        recordVideo: { path: "videos/boom.mp4" },
      }),
    ).rejects.toThrow("postwire-boom");
    expect(sessionClosed).toBe(true);
    expect(procStopCount).toBe(1);
    expect(removedRemote).toHaveLength(1);
  });
});
