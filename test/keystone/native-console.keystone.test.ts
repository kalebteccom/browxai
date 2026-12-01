// End-to-end keystone proof for `console_read` native device log tailing on
// `android-app` (emulator and physical device) through the shared POSIX
// fake-adb stand-in:
//
// 1. Emulator: starts lazily on first `console_read`, resolves PID via `pidof`,
//    spawns `logcat -v threadtime --pid=<pid>`, classifies V/D/I -> log,
//    W -> warn, E/F -> error, sanitises URLs, masks registered secrets BEFORE
//    the 8192-char cut, re-scopes on PID restart, and stops on `close_session`.
// 2. Physical device (RFC 0017): streams ONLY allowlisted app's `--pid=<pid>`,
//    refuses unscoped (`android-device-logcat-unscoped`) when PID is missing,
//    and refuses off-list foreground (`android-device-foreground-not-allowed`).

import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_CONSOLE_MESSAGE_CHARS } from "../../src/page/console.js";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the adb stand-in is a POSIX script"),
);

interface ConsoleRow {
  ts: number;
  type: string;
  text: string;
}

function parseText<T>(res: { content: Array<{ type: string; text?: string }> }): {
  text: string;
  body: T;
} {
  const text = (res.content[0] as { text: string }).text;
  return { text, body: JSON.parse(text) as T };
}

describePosix("native-console keystone: masked device log tail on android-app", () => {
  const SECRET = "ks-live-secret-99887766";
  const PHONE_SERIAL = "R5CT1234567";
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
    const longPrefix = "x".repeat(MAX_CONSOLE_MESSAGE_CHARS - 8);
    const userinfo = ["u", "p"].join(":");
    fakeAdb = createFakeAdb({
      devices: [
        { serial: "emulator-5554", model: "Pixel_8_API_34", release: "14", sdk: 34 },
        { serial: PHONE_SERIAL, model: "Pixel 8", release: "14", sdk: 34 },
      ],
      foreground: `${APP_ID}/.MainActivity`,
      packages: [APP_ID],
      pids: { [APP_ID]: 4242 },
      logcatByPid: {
        "4242": [
          "--------- beginning of main",
          "12-01 19:00:00.100  4242  4242 D AppInit: boot verbose",
          `12-01 19:00:00.200  4242  4242 W Net: GET https://${userinfo}@api.example.com/u/12345?k=${SECRET} tok=${SECRET}`,
          `12-01 19:00:00.300  4242  4242 E Crash: ${longPrefix}${SECRET}tail`,
        ],
        "9999": ["12-01 19:01:00.000  9999  9999 F Runtime: restarted-pid-9999"],
        "7777": [
          `12-01 19:02:00.000  7777  7777 I PhoneApp: signed-in ${SECRET}`,
          "12-01 19:02:00.100  7777  7777 W PhoneApp: low-memory",
        ],
      },
    });
    fakeAdb.installOnPath();
    workspace = mkdtempSync(join(tmpdir(), "browx-native-console-ks-"));
  });

  afterAll(() => {
    fakeAdb?.cleanup();
    clearBrowxEnv();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("streams scoped logcat lazily on emulator, masks secrets before cut, re-scopes on PID restart, and cleans up on close", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,secrets";
    process.env.BROWX_ANDROID_APP_SERIAL = "emulator-5554";
    fakeAdb.update({ foreground: `${APP_ID}/.MainActivity`, pids: { [APP_ID]: 4242 } });

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "emu-console";
      fakeAdb.clearLog();
      const opened = parseText<{ ok?: boolean }>(
        await server.handlers.open_session!({ session, engine: "android-app" }),
      );
      expect(opened.body.ok, opened.text).toBe(true);
      // Lazy start: no logcat spawned during open_session.
      expect(fakeAdb.readLog().some((argv) => argv.includes("logcat"))).toBe(false);

      const reg = parseText<{ ok?: boolean }>(
        await server.handlers.register_secret!({ session, name: "API_TOKEN", value: SECRET }),
      );
      expect(reg.body.ok, reg.text).toBe(true);

      const first = parseText<ConsoleRow[]>(
        await server.handlers.console_read!({ session, limit: 20 }),
      );
      expect(Array.isArray(first.body), first.text).toBe(true);
      expect(first.body).toHaveLength(3);
      expect(first.body.map((r) => r.type)).toEqual(["log", "warn", "error"]);
      expect(first.body[0]!.text).toBe("AppInit: boot verbose");
      expect(first.body[1]!.text).toContain("https://api.example.com/u/:id?…");
      expect(first.body[1]!.text).toContain("tok=<API_TOKEN>");
      expect(first.body[2]!.text).toContain("[truncated");
      expect(first.text).not.toContain(SECRET);
      expect(first.text).not.toContain("ks-live-secret");

      const firstLogcat = fakeAdb.readLog().find((argv) => argv.includes("logcat"));
      expect(firstLogcat).toEqual([
        "-s",
        "emulator-5554",
        "logcat",
        "-v",
        "threadtime",
        "--pid=4242",
      ]);

      // App restarts under PID 9999: next console_read re-resolves pidof and restarts logcat.
      fakeAdb.clearLog();
      fakeAdb.update({ pids: { [APP_ID]: 9999 } });
      const second = parseText<ConsoleRow[]>(
        await server.handlers.console_read!({ session, limit: 20 }),
      );
      expect(Array.isArray(second.body), second.text).toBe(true);
      expect(second.body.at(-1)).toMatchObject({
        type: "error",
        text: "Runtime: restarted-pid-9999",
      });
      const secondLogcat = fakeAdb.readLog().find((argv) => argv.includes("logcat"));
      expect(secondLogcat).toEqual([
        "-s",
        "emulator-5554",
        "logcat",
        "-v",
        "threadtime",
        "--pid=9999",
      ]);

      const closed = parseText<{ ok?: boolean }>(await server.handlers.close_session!({ session }));
      expect(closed.body.ok, closed.text).toBe(true);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("enforces PID-only allowlisted scoping and G5 foreground fence on a physical Android device", async () => {
    clearBrowxEnv();
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,secrets";
    process.env.BROWX_ANDROID_DEVICE_ALLOWLIST = PHONE_SERIAL;
    process.env.BROWX_ANDROID_DEVICE_APPS = APP_ID;
    process.env.BROWX_ANDROID_APP_ID = APP_ID;
    fakeAdb.update({ foreground: `${APP_ID}/.MainActivity`, pids: { [APP_ID]: 7777 } });

    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "phone-console";
      const opened = parseText<{ ok?: boolean }>(
        await server.handlers.open_session!({ session, engine: "android-app" }),
      );
      expect(opened.body.ok, opened.text).toBe(true);

      await server.handlers.register_secret!({ session, name: "API_TOKEN", value: SECRET });

      // Scoped read succeeds with --pid=7777 and masks registered secret.
      fakeAdb.clearLog();
      const okRead = parseText<ConsoleRow[]>(
        await server.handlers.console_read!({ session, limit: 10 }),
      );
      expect(Array.isArray(okRead.body), okRead.text).toBe(true);
      expect(okRead.body.map((r) => `${r.type}:${r.text}`)).toEqual([
        "log:PhoneApp: signed-in <API_TOKEN>",
        "warn:PhoneApp: low-memory",
      ]);
      expect(okRead.text).not.toContain(SECRET);
      expect(fakeAdb.readLog().find((argv) => argv.includes("logcat"))).toEqual([
        "-s",
        PHONE_SERIAL,
        "logcat",
        "-v",
        "threadtime",
        "--pid=7777",
      ]);

      // Missing PID refuses with android-device-logcat-unscoped and NEVER runs unscoped logcat.
      fakeAdb.update({ pids: { [APP_ID]: null } });
      fakeAdb.clearLog();
      const noPid = parseText<{ ok?: boolean; error?: string }>(
        await server.handlers.console_read!({ session, limit: 10 }),
      );
      expect(noPid.body.ok, noPid.text).toBe(false);
      expect(noPid.body.error).toMatch(/^android-device-logcat-unscoped:/);
      expect(fakeAdb.readLog().some((argv) => argv.includes("logcat"))).toBe(false);

      // Off-list foreground refuses with G5 android-device-foreground-not-allowed.
      fakeAdb.update({
        foreground: "com.bank.private/.VaultActivity",
        pids: { [APP_ID]: 7777 },
      });
      fakeAdb.clearLog();
      const fenced = parseText<{ ok?: boolean; error?: string }>(
        await server.handlers.console_read!({ session, limit: 10 }),
      );
      expect(fenced.body.ok, fenced.text).toBe(false);
      expect(fenced.body.error).toMatch(/^android-device-foreground-not-allowed:/);
      expect(fakeAdb.readLog().some((argv) => argv.includes("logcat"))).toBe(false);

      await server.handlers.close_session!({ session });
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });
});
