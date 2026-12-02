// End-to-end CI keystone for `grant_permissions` and workspace file push/pull
// (`app_file_push`, `app_file_pull`) on `android-app` (emulator + physical
// device refusals) and `ios-app` Simulator through POSIX stand-in `adb` and
// `xcrun` fixtures plus a local WebDriverAgent HTTP stub.

import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";
import { createFakeXcrun, type FakeXcrunHandle } from "./support/fake-xcrun.js";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "fake-adb and fake-xcrun stand-ins require POSIX"),
);

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];

async function callJson<T = Record<string, unknown>>(
  handlers: Handlers,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; body: T }> {
  const fn = handlers[name];
  if (!fn) throw new Error(`missing tool handler "${name}"`);
  const res = await fn(args);
  const text = (res.content[0] as { text: string }).text;
  return { text, body: JSON.parse(text) as T };
}

describePosix("native permissions and workspace file push/pull keystone", () => {
  const PHONE_SERIAL = "R5CTPERM8877";
  const ANDROID_APP = "com.acme.app";
  const IOS_APP = "com.acme.ios";

  let fakeAdb: FakeAdbHandle;
  let fakeXcrun: FakeXcrunHandle;
  let wdaServer: HttpServer;
  let wdaUrl: string;
  let workspace: string;
  const savedEnv: Record<string, string | undefined> = {};

  function clearBrowxEnv(): void {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        delete process.env[k];
      }
    }
  }

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }

    wdaServer = createHttpServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/status") {
        res.end(JSON.stringify({ value: { ready: true, os: { version: "18.0" } } }));
        return;
      }
      if (req.method === "POST" && req.url === "/session") {
        res.end(JSON.stringify({ sessionId: "wda-sim-1", value: { sessionId: "wda-sim-1" } }));
        return;
      }
      if (req.method === "DELETE" && req.url?.startsWith("/session/")) {
        res.end(JSON.stringify({ value: null }));
        return;
      }
      if (req.method === "GET" && req.url?.endsWith("/wda/activeAppInfo")) {
        res.end(JSON.stringify({ value: { bundleId: IOS_APP, pid: 4321, name: "Acme" } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ value: { error: "unknown command", message: req.url ?? "" } }));
    });
    await new Promise<void>((resolve) => wdaServer.listen(0, "127.0.0.1", resolve));
    const port = (wdaServer.address() as { port: number }).port;
    wdaUrl = `http://127.0.0.1:${port}`;

    fakeAdb = createFakeAdb({
      devices: [
        {
          serial: "emulator-5554",
          state: "device",
          model: "Pixel_8_API_34",
          release: "14",
          sdk: 34,
        },
        { serial: PHONE_SERIAL, state: "device", model: "Pixel 8", release: "14", sdk: 34 },
      ],
      foreground: `${ANDROID_APP}/.MainActivity`,
      packages: [ANDROID_APP],
    });
    fakeAdb.installOnPath();

    fakeXcrun = createFakeXcrun({ udid: "SIM-UDID-7788-9900" });
    fakeXcrun.installOnPath();

    workspace = mkdtempSync(join(tmpdir(), "browx-native-pf-ks-"));
    writeFileSync(join(workspace, "hello.txt"), "hello-from-workspace");
    writeFileSync(join(workspace, "photo.png"), "fake-png-bytes");
  });

  afterAll(async () => {
    fakeXcrun?.cleanup();
    fakeAdb?.cleanup();
    await new Promise<void>((resolve) => wdaServer?.close(() => resolve()));
    clearBrowxEnv();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("requires file-io for app_file_push, app_file_pull, and media/storage permissions on native-device", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.clearLog();

    const server = await createServer({ headless: true });
    try {
      const pushDenied = await callJson<{ ok: boolean; requiredCapability?: string }>(
        server.handlers,
        "app_file_push",
        { session: "gated-file", path: "hello.txt" },
      );
      expect(pushDenied.body, pushDenied.text).toMatchObject({
        ok: false,
        requiredCapability: "file-io",
      });

      const pullDenied = await callJson<{ ok: boolean; requiredCapability?: string }>(
        server.handlers,
        "app_file_pull",
        { session: "gated-file", remoteName: "hello.txt" },
      );
      expect(pullDenied.body, pullDenied.text).toMatchObject({
        ok: false,
        requiredCapability: "file-io",
      });

      // Open emulator session, verify storage/photos grant requires file-io while camera works.
      const opened = await callJson<{ ok: boolean }>(server.handlers, "open_session", {
        session: "emu-no-fileio",
        engine: "android-app",
      });
      expect(opened.body, opened.text).toMatchObject({ ok: true });

      const photosDenied = await callJson<{ ok: boolean; requiredCapability?: string }>(
        server.handlers,
        "grant_permissions",
        { session: "emu-no-fileio", permissions: ["photos"] },
      );
      expect(photosDenied.body, photosDenied.text).toMatchObject({
        ok: false,
        requiredCapability: "file-io",
      });

      const camOk = await callJson<{ ok: boolean; applied?: string[] }>(
        server.handlers,
        "grant_permissions",
        { session: "emu-no-fileio", permissions: ["camera"] },
      );
      expect(camOk.body, camOk.text).toMatchObject({
        ok: true,
        applied: ["android.permission.CAMERA"],
      });
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("grants/revokes/resets permissions and pushes/pulls confined files on Android emulator, cleaning up scratch on close", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,file-io";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.update({ foreground: `${ANDROID_APP}/.MainActivity`, nonDebuggablePackages: [] });
    fakeAdb.clearLog();

    const server = await createServer({ headless: true });
    try {
      const session = "emu-pf";
      const opened = await callJson<{ ok: boolean }>(server.handlers, "open_session", {
        session,
        engine: "android-app",
      });
      expect(opened.body, opened.text).toMatchObject({ ok: true });

      // Personal data store refused before touching adb.
      const smsRefused = await callJson<{ ok: boolean; error?: string }>(
        server.handlers,
        "grant_permissions",
        { session, permissions: ["sms"] },
      );
      expect(smsRefused.body.ok, smsRefused.text).toBe(false);
      expect(smsRefused.body.error).toContain("native-permission-personal-data-refused");

      // Grant geolocation + storage (file-io on), revoke storage, then reset.
      const granted = await callJson<{ ok: boolean; appId?: string; applied?: string[] }>(
        server.handlers,
        "grant_permissions",
        { session, permissions: ["geolocation", "storage"] },
      );
      expect(granted.body, granted.text).toMatchObject({ ok: true, appId: ANDROID_APP });
      expect(granted.text).not.toContain("emulator-5554");

      const revoked = await callJson<{ ok: boolean; action?: string }>(
        server.handlers,
        "grant_permissions",
        { session, action: "revoke", permissions: ["storage"] },
      );
      expect(revoked.body, revoked.text).toMatchObject({ ok: true, action: "revoke" });

      const reset = await callJson<{ ok: boolean; action?: string }>(
        server.handlers,
        "grant_permissions",
        { session, permissions: [] },
      );
      expect(reset.body, reset.text).toMatchObject({ ok: true, action: "reset" });

      // Push workspace file to scratch, pull back, verify bytes and zero serial in output.
      const pushed = await callJson<{
        ok: boolean;
        remoteName?: string;
        remotePath?: string;
        bytes?: number;
      }>(server.handlers, "app_file_push", { session, path: "hello.txt", scope: "scratch" });
      expect(pushed.body, pushed.text).toMatchObject({
        ok: true,
        remoteName: "hello.txt",
        bytes: 20,
      });
      expect(pushed.text).not.toContain("emulator-5554");
      const scratchDir = pushed.body.remotePath!.replace(/\/hello\.txt$/, "");
      const hostScratchDir = join(fakeAdb.deviceFsDir, scratchDir.replace(/^\//, ""));
      expect(existsSync(join(hostScratchDir, "hello.txt"))).toBe(true);

      const pulled = await callJson<{
        ok: boolean;
        path?: string;
        relativePath?: string;
        bytes?: number;
      }>(server.handlers, "app_file_pull", {
        session,
        remoteName: "hello.txt",
        scope: "scratch",
        destPath: "pulled/from-emu.txt",
      });
      expect(pulled.body, pulled.text).toMatchObject({
        ok: true,
        relativePath: "pulled/from-emu.txt",
        bytes: 20,
      });
      expect(pulled.text).not.toContain("emulator-5554");
      expect(readFileSync(pulled.body.path!, "utf8")).toBe("hello-from-workspace");

      // Symlink inside scratch dir is refused BEFORE adb pull runs.
      symlinkSync("/etc/hosts", join(hostScratchDir, "bad-link.txt"));
      const linkPull = await callJson<{ ok: boolean; error?: string }>(
        server.handlers,
        "app_file_pull",
        { session, remoteName: "bad-link.txt", scope: "scratch" },
      );
      expect(linkPull.body.ok, linkPull.text).toBe(false);
      expect(linkPull.body.error).toContain("native-file-symlink-refused");

      // App-data push & pull via run-as.
      const pushedData = await callJson<{ ok: boolean; remotePath?: string }>(
        server.handlers,
        "app_file_push",
        { session, path: "hello.txt", name: "sub/data.txt", scope: "app-data" },
      );
      expect(pushedData.body, pushedData.text).toMatchObject({
        ok: true,
        remotePath: `app-data:${ANDROID_APP}/files/sub/data.txt`,
      });
      const pulledData = await callJson<{ ok: boolean; path?: string }>(
        server.handlers,
        "app_file_pull",
        { session, remoteName: "sub/data.txt", scope: "app-data", destPath: "pulled/app-data.txt" },
      );
      expect(pulledData.body, pulledData.text).toMatchObject({ ok: true });
      expect(readFileSync(pulledData.body.path!, "utf8")).toBe("hello-from-workspace");

      // Closing session removes per-session scratch dir from device.
      await callJson(server.handlers, "close_session", { session });
      expect(existsSync(hostScratchDir)).toBe(false);
      expect(fakeAdb.readLogLines().some((l) => l.includes(`rm -rf '${scratchDir}'`))).toBe(true);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("refuses grant_permissions and app_file_push/pull on a physical Android device", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,file-io";
    process.env.BROWX_ANDROID_DEVICE_ALLOWLIST = PHONE_SERIAL;
    process.env.BROWX_ANDROID_DEVICE_APPS = ANDROID_APP;
    process.env.BROWX_ANDROID_APP_ID = ANDROID_APP;
    fakeAdb.update({ foreground: `${ANDROID_APP}/.MainActivity` });
    fakeAdb.clearLog();

    const server = await createServer({ headless: true });
    try {
      const session = "phone-pf";
      const opened = await callJson<{ ok: boolean }>(server.handlers, "open_session", {
        session,
        engine: "android-app",
      });
      expect(opened.body, opened.text).toMatchObject({ ok: true });

      const perm = await callJson<{ ok: boolean; error?: string }>(
        server.handlers,
        "grant_permissions",
        { session, permissions: ["camera"] },
      );
      expect(perm.body.ok, perm.text).toBe(false);
      expect(perm.body.error).toContain("android-device-permissions-refused");
      expect(perm.text).not.toContain(PHONE_SERIAL);

      const push = await callJson<{ ok: boolean; error?: string }>(
        server.handlers,
        "app_file_push",
        { session, path: "hello.txt" },
      );
      expect(push.body.ok, push.text).toBe(false);
      expect(push.body.error).toContain("android-device-file-transfer-refused");
      expect(push.text).not.toContain(PHONE_SERIAL);

      const pull = await callJson<{ ok: boolean; error?: string }>(
        server.handlers,
        "app_file_pull",
        { session, remoteName: "hello.txt" },
      );
      expect(pull.body.ok, pull.text).toBe(false);
      expect(pull.body.error).toContain("android-device-file-transfer-refused");
      expect(pull.text).not.toContain(PHONE_SERIAL);

      await callJson(server.handlers, "close_session", { session });
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("handles grant_permissions, addmedia, container push/pull, and scratch cleanup on iOS Simulator without leaking UDID", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,file-io";
    process.env.BROWX_IOS_APP_ID = IOS_APP;
    process.env.BROWX_IOS_WDA_URL = wdaUrl;
    fakeXcrun.clearLog();

    const server = await createServer({ headless: true });
    try {
      const session = "ios-sim-pf";
      const opened = await callJson<{ ok: boolean }>(server.handlers, "open_session", {
        session,
        engine: "ios-app",
      });
      expect(opened.body, opened.text).toMatchObject({ ok: true });

      // Geolocation + photos granted via simctl privacy; camera refuses cleanly; reset scoped to bundleId.
      const permOk = await callJson<{ ok: boolean; applied?: string[] }>(
        server.handlers,
        "grant_permissions",
        { session, permissions: ["geolocation", "photos"] },
      );
      expect(permOk.body, permOk.text).toMatchObject({
        ok: true,
        applied: ["location", "photos"],
      });
      expect(permOk.text).not.toContain(fakeXcrun.udid);

      const camRefused = await callJson<{ ok: boolean; error?: string }>(
        server.handlers,
        "grant_permissions",
        { session, permissions: ["camera"] },
      );
      expect(camRefused.body.ok, camRefused.text).toBe(false);
      expect(camRefused.body.error).toContain("ios-simulator-permission-unsupported");

      const resetOk = await callJson<{ ok: boolean }>(server.handlers, "grant_permissions", {
        session,
        action: "reset",
      });
      expect(resetOk.body, resetOk.text).toMatchObject({ ok: true });
      expect(
        fakeXcrun
          .readLogLines()
          .some((l) => l.includes(`simctl privacy ${fakeXcrun.udid} reset all ${IOS_APP}`)),
      ).toBe(true);

      // Media push via simctl addmedia.
      const mediaPush = await callJson<{ ok: boolean; remotePath?: string }>(
        server.handlers,
        "app_file_push",
        { session, path: "photo.png", scope: "media" },
      );
      expect(mediaPush.body, mediaPush.text).toMatchObject({
        ok: true,
        remotePath: "photos:photo.png",
      });
      expect(mediaPush.text).not.toContain(fakeXcrun.udid);
      expect(
        fakeXcrun.readLogLines().some((l) => l.includes(`simctl addmedia ${fakeXcrun.udid}`)),
      ).toBe(true);

      // Container scratch push & pull, never exposing simulator UDID, cleaned on close.
      const simPush = await callJson<{ ok: boolean; remotePath?: string }>(
        server.handlers,
        "app_file_push",
        { session, path: "hello.txt", scope: "scratch" },
      );
      expect(simPush.body, simPush.text).toMatchObject({ ok: true });
      expect(simPush.text).not.toContain(fakeXcrun.udid);

      const simPull = await callJson<{ ok: boolean; path?: string }>(
        server.handlers,
        "app_file_pull",
        { session, remoteName: "hello.txt", scope: "scratch", destPath: "pulled/from-ios.txt" },
      );
      expect(simPull.body, simPull.text).toMatchObject({ ok: true });
      expect(simPull.text).not.toContain(fakeXcrun.udid);
      expect(readFileSync(simPull.body.path!, "utf8")).toBe("hello-from-workspace");

      const scratchToken = simPush.body.remotePath!.split("/")[1]!;
      const simScratchAbs = join(fakeXcrun.containerDir(IOS_APP), "Documents", scratchToken);
      expect(existsSync(simScratchAbs)).toBe(true);

      await callJson(server.handlers, "close_session", { session });
      expect(existsSync(simScratchAbs)).toBe(false);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });
});
