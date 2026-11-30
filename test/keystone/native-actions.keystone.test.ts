// Keystone proof for native-session action gates using the shared fake-adb
// stand-in (no Android SDK or emulator required in CI).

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

describePosix("native-actions keystone: act_and_diff refuses on android-app", () => {
  let fakeAdb: FakeAdbHandle;
  let workspace: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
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
    workspace = mkdtempSync(join(tmpdir(), "browx-native-actions-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    server = await createServer({ headless: true, browserType: "android-app" });
  });

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    fakeAdb?.cleanup();
    delete process.env.BROWX_WORKSPACE;
    delete process.env.BROWX_CAPABILITIES;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("returns the standard engine refusal and never dispatches an adb tap", async () => {
    const session = "native-act-diff";
    const openedRes = await server.handlers.open_session!({ session, engine: "android-app" });
    const opened = JSON.parse((openedRes.content[0] as { text: string }).text) as { ok?: boolean };
    expect(opened.ok).toBe(true);

    const snapRes = await server.handlers.snapshot!({ session });
    const snapText = (snapRes.content[0] as { text: string }).text;
    const ref = /\[ref=(e\d+)]/.exec(snapText)?.[1];
    expect(ref, "snapshot minted at least one ref from the fake hierarchy").toBeTruthy();

    fakeAdb.clearLog();
    const res = await server.handlers.act_and_diff!({
      session,
      action: { tool: "click", args: { ref } },
    });
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok?: boolean;
      error?: string;
      engine?: string;
      hint?: string;
    };
    expect(body.ok).toBe(false);
    expect(body.engine).toBe("android-app");
    expect(body.error).toBe('tool "act_and_diff" is refused on the "android-app" engine');
    expect(body.hint).toContain("snapshot");
    expect(fakeAdb.readLogLines().some((line) => line.includes("input tap"))).toBe(false);
  });
});
