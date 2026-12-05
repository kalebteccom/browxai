// End-to-end keystone proof for native video capture (`open_session({recordVideo})`,
// `stop_video`, `get_video`) on `android-app` (emulator and physical device) plus
// capability gates and desktop/format refusals through the shared POSIX fake-adb.

import { afterAll, beforeAll, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the adb stand-in is a POSIX script"),
);

function parseText<T>(res: { content: Array<{ type: string; text?: string }> }): {
  text: string;
  body: T;
} {
  const text = (res.content[0] as { text: string }).text;
  return { text, body: JSON.parse(text) as T };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return await predicate();
}

interface VideoSegmentEnvelope {
  index: number;
  relativePath: string;
  bytes: number;
  codec: string;
  startedAt: number;
  endedAt: number;
  gapMs: number;
  truncated?: boolean;
  truncatedCode?: string;
}

describePosix("native-video keystone: Android emulator/device recording and refusals", () => {
  const PHONE_SERIAL = "R5CTVIDEO9988";
  const APP_ID = "com.acme.app";
  let fakeAdb: FakeAdbHandle;
  let workspace: string;
  const savedEnv: Record<string, string | undefined> = {};

  function clearBrowxEnv(): void {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        delete process.env[k];
      }
    }
  }

  beforeAll(() => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    fakeAdb = createFakeAdb({
      devices: [
        { serial: "emulator-5554", model: "Pixel_8_API_34", release: "14", sdk: 34 },
        { serial: PHONE_SERIAL, model: "Pixel 8", release: "14", sdk: 34 },
      ],
      foreground: `${APP_ID}/.MainActivity`,
      packages: [APP_ID],
      screenrecordDurationMs: 15_000,
    });
    fakeAdb.installOnPath();
    workspace = mkdtempSync(join(tmpdir(), "browx-native-video-ks-"));
  });

  afterAll(() => {
    fakeAdb?.cleanup();
    clearBrowxEnv();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("refuses recordVideo without file-io capability before touching adb", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.clearLog();

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const denied = parseText<{ ok?: boolean; requiredCapability?: string }>(
        await server.handlers.open_session!({
          session: "no-file-io",
          engine: "android-app",
          recordVideo: { path: "videos/denied.mp4" },
        }),
      );
      expect(denied.body.ok, denied.text).toBe(false);
      expect(denied.body.requiredCapability, denied.text).toBe("file-io");
      expect(fakeAdb.readLog()).toEqual([]);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("records on Android emulator, finalizes on stop_video, serves get_video before and after close_session, and cleans remote files", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,file-io";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.update({ foreground: `${APP_ID}/.MainActivity`, screenrecordDurationMs: 15_000 });
    fakeAdb.clearLog();

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "emu-vid";
      const opened = parseText<{
        ok?: boolean;
        video?: {
          path: string;
          relativePath?: string;
          native?: boolean;
          codec?: string;
          segmented?: boolean;
          segmentTimeLimitSec?: number;
          finalizesOn?: string;
        };
      }>(
        await server.handlers.open_session!({
          session,
          engine: "android-app",
          recordVideo: { path: "videos/emu.mp4", size: { width: 720, height: 1280 } },
        }),
      );
      expect(opened.body.ok, opened.text).toBe(true);
      expect(opened.body.video?.native, opened.text).toBe(true);
      expect(opened.body.video?.codec, opened.text).toBe("mp4/h264");
      expect(opened.body.video?.segmented, opened.text).toBe(true);
      expect(opened.body.video?.segmentTimeLimitSec, opened.text).toBe(180);
      expect(opened.body.video?.finalizesOn, opened.text).toBe("stop_video");
      expect(opened.body.video?.relativePath, opened.text).toBe("videos/emu.mp4");

      // Early get_video while recording refuses cleanly.
      const early = parseText<{ ok?: boolean; error?: string }>(
        await server.handlers.get_video!({ session }),
      );
      expect(early.body.ok, early.text).toBe(false);
      expect(early.body.error, early.text).toMatch(/still in progress/i);

      // Wait for fake screenrecord to start and register its SIGINT handler (same sync tick as log append).
      const recReady = await waitForCondition(() =>
        fakeAdb.readLog().some((argv) => argv.includes("screenrecord")),
      );
      expect(recReady, JSON.stringify(fakeAdb.readLog())).toBe(true);
      // Bounded settle window: fake-adb logs argv before installing its SIGINT handler and exposes no ready sentinel.
      await new Promise((r) => setTimeout(r, 25));

      const stopped = parseText<{
        ok?: boolean;
        finalized?: boolean;
        segmentCount?: number;
        totalBytes?: number;
        segments?: VideoSegmentEnvelope[];
      }>(await server.handlers.stop_video!({ session }));
      expect(stopped.body.ok, stopped.text).toBe(true);
      expect(stopped.body.finalized, stopped.text).toBe(true);
      expect(stopped.body.segmentCount, stopped.text).toBe(1);
      expect(stopped.body.totalBytes, stopped.text).toBeGreaterThan(0);
      expect(stopped.body.segments?.[0]?.relativePath, stopped.text).toBe("videos/emu.mp4");
      expect("path" in (stopped.body.segments?.[0] ?? {})).toBe(false);
      expect(existsSync(join(workspace, "videos/emu.mp4"))).toBe(true);
      expect(readdirSync(fakeAdb.remoteDir)).toEqual([]);

      // Verify exact adb argv included --time-limit 180 and --size 720x1280.
      const recCall = fakeAdb.readLog().find((argv) => argv.includes("screenrecord"));
      expect(recCall, JSON.stringify(fakeAdb.readLog())).toBeTruthy();
      expect(recCall).toContain("--time-limit");
      expect(recCall).toContain("180");
      expect(recCall).toContain("--size");
      expect(recCall).toContain("720x1280");

      const gotBytes = parseText<{
        ok?: boolean;
        videoBase64?: string;
        bytes?: number;
        segments?: VideoSegmentEnvelope[];
      }>(await server.handlers.get_video!({ session, format: "bytes" }));
      expect(gotBytes.body.ok, gotBytes.text).toBe(true);
      expect(gotBytes.body.videoBase64, gotBytes.text).toBeTruthy();
      expect(Buffer.from(gotBytes.body.videoBase64!, "base64").includes(Buffer.from("ftyp"))).toBe(
        true,
      );

      // Post-close get_video still works from the closed-session video cache without reopening.
      await server.handlers.close_session!({ session });
      const postClose = parseText<{ ok?: boolean; segments?: VideoSegmentEnvelope[] }>(
        await server.handlers.get_video!({ session, format: "path" }),
      );
      expect(postClose.body.ok, postClose.text).toBe(true);
      expect(postClose.body.segments).toHaveLength(1);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("rotates segmented Android recordings across segment boundaries and finalizes on close_session without stop_video", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,file-io";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.update({ foreground: `${APP_ID}/.MainActivity`, screenrecordDurationMs: 250 });
    fakeAdb.clearLog();

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "emu-rot";
      const opened = parseText<{ ok?: boolean }>(
        await server.handlers.open_session!({
          session,
          engine: "android-app",
          recordVideo: { path: "videos/rot.mp4" },
        }),
      );
      expect(opened.body.ok, opened.text).toBe(true);

      // Wait until segment 0 exits naturally, gets pulled, and segment 1 starts.
      const rotated = await waitForCondition(
        () => fakeAdb.readLog().filter((argv) => argv.includes("screenrecord")).length >= 2,
      );
      expect(rotated, JSON.stringify(fakeAdb.readLog())).toBe(true);
      // Bounded settle window: fake-adb logs argv before installing segment 1's SIGINT handler and exposes no ready sentinel.
      await new Promise((r) => setTimeout(r, 25));

      // Close directly without calling stop_video; teardown finalizes and caches segments.
      const closed = parseText<{ ok?: boolean; wasOpen?: boolean }>(
        await server.handlers.close_session!({ session }),
      );
      expect(closed.body.ok, closed.text).toBe(true);
      expect(closed.body.wasOpen, closed.text).toBe(true);

      const got = parseText<{
        ok?: boolean;
        segmented?: boolean;
        segmentCount?: number;
        tooLargeToInline?: boolean;
        segments?: VideoSegmentEnvelope[];
      }>(await server.handlers.get_video!({ session, format: "bytes" }));
      expect(got.body.ok, got.text).toBe(true);
      expect(got.body.segmented, got.text).toBe(true);
      expect(got.body.segmentCount ?? 0, got.text).toBeGreaterThanOrEqual(2);
      expect(got.body.tooLargeToInline, got.text).toBe(true);
      expect(got.body.segments?.[0]?.relativePath, got.text).toBe("videos/rot.mp4");
      expect(got.body.segments?.[1]?.relativePath, got.text).toBe("videos/rot-seg001.mp4");
      expect(readdirSync(fakeAdb.remoteDir)).toEqual([]);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("enforces physical Android G5 foreground fence mid-recording, mirrors browser secrets policy, and never leaks serial", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,file-io,secrets";
    process.env.BROWX_ANDROID_DEVICE_ALLOWLIST = PHONE_SERIAL;
    process.env.BROWX_ANDROID_DEVICE_APPS = APP_ID;
    process.env.BROWX_ANDROID_APP_ID = APP_ID;
    fakeAdb.update({ foreground: `${APP_ID}/.MainActivity`, screenrecordDurationMs: 15_000 });
    fakeAdb.clearLog();

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "phone-vid";
      const opened = parseText<{ ok?: boolean }>(
        await server.handlers.open_session!({
          session,
          engine: "android-app",
          recordVideo: { path: "videos/phone.mp4" },
        }),
      );
      expect(opened.body.ok, opened.text).toBe(true);
      expect(opened.text).not.toContain(PHONE_SERIAL);

      const phoneRecReady = await waitForCondition(() =>
        fakeAdb.readLog().some((argv) => argv.includes("screenrecord")),
      );
      expect(phoneRecReady, JSON.stringify(fakeAdb.readLog())).toBe(true);
      // Bounded settle window: fake-adb logs argv before reading state.json and installing its SIGINT handler.
      await new Promise((r) => setTimeout(r, 25));

      // Leave the allowlisted app mid-recording -> G5 poll (1s) must stop and
      // discard the tainted segment without pulling it into $BROWX_WORKSPACE.
      fakeAdb.clearLog();
      fakeAdb.update({ foreground: "com.bank.private/.VaultActivity" });
      const fgFinalized = await waitForCondition(async () => {
        const probe = parseText<{ ok?: boolean }>(await server.handlers.get_video!({ session }));
        return probe.body.ok === true;
      });
      expect(fgFinalized, JSON.stringify(fakeAdb.readLog())).toBe(true);

      const stopped = parseText<{
        ok?: boolean;
        finalized?: boolean;
        segmentCount?: number;
        truncated?: boolean;
        truncatedCode?: string;
        segments?: VideoSegmentEnvelope[];
      }>(await server.handlers.stop_video!({ session }));
      expect(stopped.body.ok, stopped.text).toBe(true);
      expect(stopped.body.finalized, stopped.text).toBe(true);
      expect(stopped.body.truncated, stopped.text).toBe(true);
      expect(stopped.body.truncatedCode, stopped.text).toBe(
        "android-device-foreground-not-allowed",
      );
      expect(stopped.body.segmentCount, stopped.text).toBe(0);
      expect(stopped.body.segments, stopped.text).toEqual([]);
      expect(existsSync(join(workspace, "videos/phone.mp4"))).toBe(false);
      expect(fakeAdb.readLog().some((argv) => argv.includes("pull"))).toBe(false);
      expect(stopped.text).not.toContain(PHONE_SERIAL);

      const got = parseText<{
        ok?: boolean;
        segmentCount?: number;
        segments?: VideoSegmentEnvelope[];
        truncated?: boolean;
        truncatedCode?: string;
      }>(await server.handlers.get_video!({ session }));
      expect(got.body.ok, got.text).toBe(true);
      expect(got.body.segmentCount, got.text).toBe(0);
      expect(got.body.segments, got.text).toEqual([]);
      expect(got.body.truncated, got.text).toBe(true);
      expect(got.body.truncatedCode, got.text).toBe("android-device-foreground-not-allowed");
      expect(got.text).not.toContain(PHONE_SERIAL);
      expect(readdirSync(fakeAdb.remoteDir)).toEqual([]);

      await server.handlers.close_session!({ session });
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("refuses desktop engines, non-mp4/mov native paths, and workspace escapes with precise codes", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-device,native-desktop,file-io";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.clearLog();

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      for (const engine of ["macos-app", "windows-app", "linux-app"] as const) {
        const res = parseText<{ ok?: boolean; code?: string }>(
          await server.handlers.open_session!({
            session: `desk-${engine}`,
            engine,
            recordVideo: { path: "videos/desk.mp4" },
          }),
        );
        expect(res.body.ok, res.text).toBe(false);
        expect(res.body.code, res.text).toBe("desktop-video-unsupported");
      }

      for (const badExt of ["videos/bad.webm", "videos/bad.mkv", "videos/noext"]) {
        const bad = parseText<{ ok?: boolean; code?: string }>(
          await server.handlers.open_session!({
            session: "bad-ext",
            engine: "android-app",
            recordVideo: { path: badExt },
          }),
        );
        expect(bad.body.ok, bad.text).toBe(false);
        expect(bad.body.code, bad.text).toBe("native-video-format-unsupported");
      }

      const escape = parseText<{ ok?: boolean; error?: string }>(
        await server.handlers.open_session!({
          session: "bad-path",
          engine: "android-app",
          recordVideo: { path: "../outside.mp4" },
        }),
      );
      expect(escape.body.ok, escape.text).toBe(false);
      expect(fakeAdb.readLog()).toEqual([]);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });
});
