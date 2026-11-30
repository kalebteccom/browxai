// Keystone proof for native-session secret-alias refusal (Phase A) using the
// shared fake-adb stand-in:
// - With `secrets` on, registering `PASSWORD` and calling `fill({value:"<PASSWORD>"})`
//   refuses with `native-secret-unsupported`, dispatches zero `input text` calls,
//   and never leaks the secret value into the result or the adb log.
// - With `secrets` off, the same fill types the literal `<PASSWORD>` string.

import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the adb stand-in is a POSIX script"),
);

describePosix("native-secrets keystone: <NAME> alias refusal on android-app", () => {
  const SECRET_VALUE = "s3cr3t-value";
  let fakeAdb: FakeAdbHandle;
  let workspace: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    fakeAdb = createFakeAdb({
      devices: [{ serial: "emulator-5554" }],
    });
    fakeAdb.installOnPath();
    workspace = mkdtempSync(join(tmpdir(), "browx-native-secrets-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
  });

  afterAll(() => {
    fakeAdb?.cleanup();
    delete process.env.BROWX_WORKSPACE;
    delete process.env.BROWX_CAPABILITIES;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("refuses <PASSWORD> with native-secret-unsupported when secrets is on and leaks nothing", async () => {
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,secrets";
    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "native-secrets-on";
      const opened = JSON.parse(
        (
          (await server.handlers.open_session!({ session, engine: "android-app" })).content[0] as {
            text: string;
          }
        ).text,
      ) as { ok?: boolean };
      expect(opened.ok).toBe(true);

      const snapText = (
        (await server.handlers.snapshot!({ session })).content[0] as { text: string }
      ).text;
      const ref = /textbox "Password"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
      expect(ref, "snapshot minted a ref for Password textbox").toBeTruthy();

      const regRes = await server.handlers.register_secret!({
        session,
        name: "PASSWORD",
        value: SECRET_VALUE,
      });
      const regBody = JSON.parse((regRes.content[0] as { text: string }).text) as { ok?: boolean };
      expect(regBody.ok).toBe(true);

      fakeAdb.clearLog();
      const fillRes = await server.handlers.fill!({ session, ref, value: "<PASSWORD>" });
      const rawText = (fillRes.content[0] as { text: string }).text;
      const body = JSON.parse(rawText) as { ok?: boolean; error?: string };

      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/^native-secret-unsupported:/);
      expect(rawText).not.toContain(SECRET_VALUE);

      const logLines = fakeAdb.readLogLines();
      expect(logLines.some((l) => l.includes("input text"))).toBe(false);
      expect(logLines.some((l) => l.includes("input tap"))).toBe(false);
      expect(logLines.join("\n")).not.toContain(SECRET_VALUE);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("types the literal alias when the secrets capability is off", async () => {
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "native-secrets-off";
      const opened = JSON.parse(
        (
          (await server.handlers.open_session!({ session, engine: "android-app" })).content[0] as {
            text: string;
          }
        ).text,
      ) as { ok?: boolean };
      expect(opened.ok).toBe(true);

      const snapText = (
        (await server.handlers.snapshot!({ session })).content[0] as { text: string }
      ).text;
      const ref = /textbox "Password"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
      expect(ref, "snapshot minted a ref for Password textbox").toBeTruthy();

      fakeAdb.clearLog();
      const fillRes = await server.handlers.fill!({ session, ref, value: "<PASSWORD>" });
      const body = JSON.parse((fillRes.content[0] as { text: string }).text) as { ok?: boolean };
      expect(body.ok).toBe(true);

      const logLines = fakeAdb.readLogLines();
      expect(logLines.some((l) => l.includes("input text") && l.includes("<PASSWORD>"))).toBe(true);
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });
});
