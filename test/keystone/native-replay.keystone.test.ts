// End-to-end keystone proof for native `.browx` replay capture (RFC 0008 P3)
// over real MCP tool handlers (`open_session({recordVideo})`,
// `start_recording({replay})`, `snapshot`, `click`, `record_annotate`,
// `stop_video`, `end_recording`) using the shared POSIX fake-adb stand-in.

import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createServer } from "../../src/server.js";
import { readArtifact, zipRead } from "../../src/replay/artifact.js";
import { openArtifact } from "../../src/replay/player/artifact-open.js";
import { buildTimeline } from "../../src/replay/player/model.js";
import { buildConsoleRows } from "../../src/replay/player/panels/console-panel.js";
import { indexEvents } from "../../src/replay/player/panels/event-index.js";
import { waitFor } from "./fixture.js";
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

describePosix("native-replay keystone: Android .browx archive capture and gates", () => {
  const APP_ID = "com.acme.replay";
  const SECRET_VAL = "NATIVE_REPLAY_SECRET_667788";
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
    workspace = mkdtempSync(join(tmpdir(), "browx-native-replay-ks-"));
    const hierarchy = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<hierarchy rotation="0">',
      `  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="${APP_ID}" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,1920]">`,
      `    <node index="0" text="Pay now" resource-id="${APP_ID}:id/pay-btn" class="android.widget.Button" package="${APP_ID}" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,400][500,520]" />`,
      `    <node index="1" text="987654" resource-id="${APP_ID}:id/pin-input" class="android.widget.EditText" package="${APP_ID}" content-desc="PIN" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[100,600][500,720]" />`,
      "  </node>",
      "</hierarchy>",
    ].join("\n");

    fakeAdb = createFakeAdb({
      devices: [
        { serial: "emulator-5554", state: "device", model: "Pixel_8_API_34", release: "14" },
      ],
      foreground: `${APP_ID}/.MainActivity`,
      hierarchy,
      pids: { [APP_ID]: 4242 },
      logcatByPid: {
        "4242": [`12-01 20:00:00.100  4242  4242 I Checkout: opened screen secret=${SECRET_VAL}`],
      },
      screenrecordDurationMs: 15_000,
    });
    fakeAdb.installOnPath();
  });

  afterAll(() => {
    fakeAdb?.cleanup();
    clearBrowxEnv();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("refuses start_recording({replay}) on android-app when the replay capability is off", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const opened = parseText<{ ok?: boolean }>(
        await server.handlers.open_session!({ session: "gate-s1", engine: "android-app" }),
      );
      expect(opened.body.ok, opened.text).toBe(true);

      const refused = parseText<{ ok?: boolean; requiredCapability?: string }>(
        await server.handlers.start_recording!({
          session: "gate-s1",
          flowName: "gated",
          replay: { tier: "replay" },
        }),
      );
      expect(refused.body.ok, refused.text).toBe(false);
      expect(refused.body.requiredCapability, refused.text).toBe("replay");
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("records native/hierarchy, masked device logs, touch, lifecycle, structure diff, and relativePath-only capture/segment into one .browx archive", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-device,file-io,replay,secrets";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.clearLog();

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "replay-emu";
      const opened = parseText<{ ok?: boolean }>(
        await server.handlers.open_session!({
          session,
          engine: "android-app",
          recordVideo: { path: "videos/replay-emu.mp4" },
        }),
      );
      expect(opened.body.ok, opened.text).toBe(true);

      const reg = parseText<{ ok?: boolean }>(
        await server.handlers.register_secret!({
          session,
          name: "REPLAY_SECRET",
          value: SECRET_VAL,
        }),
      );
      expect(reg.body.ok, reg.text).toBe(true);

      const started = parseText<{ ok?: boolean; replay?: { ok?: boolean; path?: string } }>(
        await server.handlers.start_recording!({
          session,
          flowName: "android-checkout",
          replay: { tier: "replay" },
        }),
      );
      expect(started.body.ok, started.text).toBe(true);
      expect(started.body.replay?.ok, started.text).toBe(true);

      // Wait until both fake screenrecord and fake logcat have started and the
      // masked logcat line has been ingested into the shared native log ring
      // (which also delivers it synchronously to the replay subscriber).
      const ready = await waitFor(
        () => {
          const logs = fakeAdb.readLog();
          return (
            logs.some((argv) => argv.includes("screenrecord")) &&
            logs.some((argv) => argv.includes("logcat"))
          );
        },
        { timeoutMs: 5_000, intervalMs: 25, what: "fake screenrecord and logcat start" },
      )
        .then(() => true)
        .catch(() => false);
      expect(ready, JSON.stringify(fakeAdb.readLog())).toBe(true);
      await waitFor(
        async () => {
          const res = parseText<Array<{ text?: string }>>(
            await server.handlers.console_read!({ session }),
          );
          return (
            Array.isArray(res.body) &&
            res.body.some((row) => String(row.text ?? "").includes("<REPLAY_SECRET>"))
          );
        },
        { timeoutMs: 5_000, intervalMs: 25, what: "fake logcat line ingested into replay" },
      );

      const snapped = await server.handlers.snapshot!({ session });
      const snapText = (snapped.content[0] as { text: string }).text;
      expect(snapText).toContain("Pay now");
      expect(snapText).not.toContain("987654");

      const clicked = parseText<{ ok?: boolean }>(
        await server.handlers.click!({ session, selector: "~pay-btn" }),
      );
      expect(clicked.body.ok, clicked.text).toBe(true);

      await server.handlers.record_annotate!({
        session,
        copy: "Completed checkout tap",
        label: "AC-NATIVE-1",
        phase: "start",
      });

      const stoppedVid = parseText<{ ok?: boolean; segmentCount?: number }>(
        await server.handlers.stop_video!({ session }),
      );
      expect(stoppedVid.body.ok, stoppedVid.text).toBe(true);
      expect(stoppedVid.body.segmentCount, stoppedVid.text).toBe(1);

      const ended = parseText<{
        ok?: boolean;
        replay?: {
          ok?: boolean;
          path: string;
          absolutePath: string;
          counts: Record<string, number>;
        };
      }>(await server.handlers.end_recording!({ session }));
      expect(ended.body.replay?.ok, ended.text).toBe(true);
      const relPath = ended.body.replay!.path;
      const absPath = ended.body.replay!.absolutePath;

      // Secrets, password text, and host workspace path must not appear anywhere in the .browx archive.
      const archiveBytes = readFileSync(absPath);
      const entries = zipRead(archiveBytes);
      expect([...entries.keys()].some((k) => k.endsWith(".mp4"))).toBe(false);
      for (const [name, data] of entries) {
        const plain = name.endsWith(".gz")
          ? gunzipSync(data).toString("utf8")
          : data.toString("utf8");
        expect(plain, `entry ${name} leaked secret`).not.toContain(SECRET_VAL);
        expect(plain, `entry ${name} leaked password`).not.toContain("987654");
        expect(plain, `entry ${name} leaked host workspace path`).not.toContain(workspace);
      }

      const art = await readArtifact(workspace, relPath);
      expect(art.manifest.engine).toBe("android-app");
      expect(art.manifest.device).toEqual({ platform: "android", appId: APP_ID });
      expect(art.manifest.counts["native/hierarchy"]).toBeGreaterThanOrEqual(2);
      expect(art.manifest.counts["native/touch"]).toBeGreaterThanOrEqual(1);
      expect(art.manifest.counts["app/lifecycle"]).toBeGreaterThanOrEqual(2);
      expect(art.manifest.counts["capture/segment"]).toBe(1);
      expect(art.manifest.counts["annotate/span"]).toBe(1);
      expect(art.manifest.counts["console/message"]).toBeGreaterThanOrEqual(1);

      const segEv = art.events.find((e) => e.type === "capture/segment");
      expect(segEv?.payload).toMatchObject({
        index: 0,
        relativePath: "videos/replay-emu.mp4",
        codec: "mp4/h264",
      });

      const clickResult = art.events.find(
        (e) => e.type === "action/result" && (e.payload as { tool?: string }).tool === "click",
      );
      expect(clickResult?.payload).toMatchObject({
        tool: "click",
        ok: true,
        structure: {
          appeared: expect.any(Array),
          removed: expect.any(Array),
          newTabs: expect.any(Array),
        },
      });

      // Verify offline player opens and parses the native archive with zero unknown types.
      const openedArt = await openArtifact(new Uint8Array(await readFile(absPath)));
      expect(openedArt.digestVerified).toBe(true);
      const model = buildTimeline(openedArt.events);
      expect(model.unknownTypes).toEqual([]);
      expect(model.spans.map((s) => s.label)).toContain("AC-NATIVE-1");
      const consoleRows = buildConsoleRows(indexEvents(openedArt.events));
      expect(consoleRows.some((r) => String(r.text).includes("<REPLAY_SECRET>"))).toBe(true);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });
});
