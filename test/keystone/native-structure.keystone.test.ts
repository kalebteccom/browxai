// Keystone proof for `ActionResult.structure` on `android-app`: the fake adb
// stand-in serves hierarchy fixture A until `input tap` runs, then switches to
// fixture B holding an Android AlertDialog (`android:id/parentPanel`), and
// `click` reports it in `structure.appeared[0].role === "alertdialog"`.

import { afterAll, beforeAll, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { createFakeAdb, DEFAULT_FAKE_HIERARCHY, type FakeAdbHandle } from "./support/fake-adb.js";

const FIXTURE_B_WITH_ALERT =
  "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>" +
  '<hierarchy rotation="0">' +
  '<node index="0" text="" resource-id="" class="android.widget.FrameLayout" ' +
  'package="com.acme.app" content-desc="" checkable="false" checked="false" ' +
  'clickable="false" enabled="true" focusable="false" focused="false" ' +
  'scrollable="false" long-clickable="false" password="false" selected="false" ' +
  'bounds="[0,0][1080,2220]">' +
  '<node index="0" text="Submit" resource-id="com.acme.app:id/submit-btn" ' +
  'class="android.widget.Button" package="com.acme.app" content-desc="" ' +
  'checkable="false" checked="false" clickable="true" enabled="true" ' +
  'focusable="true" focused="false" scrollable="false" long-clickable="false" ' +
  'password="false" selected="false" bounds="[100,200][400,300]" />' +
  '<node index="1" text="" resource-id="android:id/parentPanel" ' +
  'class="android.widget.LinearLayout" package="com.acme.app" content-desc="Confirm order" ' +
  'checkable="false" checked="false" clickable="false" enabled="true" ' +
  'focusable="false" focused="false" scrollable="false" long-clickable="false" ' +
  'password="false" selected="false" bounds="[80,600][1000,1100]">' +
  '<node index="0" text="Confirm" resource-id="android:id/button1" ' +
  'class="android.widget.Button" package="com.acme.app" content-desc="" ' +
  'checkable="false" checked="false" clickable="true" enabled="true" ' +
  'focusable="true" focused="false" scrollable="false" long-clickable="false" ' +
  'password="false" selected="false" bounds="[600,960][940,1060]" />' +
  "</node></node></hierarchy>";

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "the adb stand-in is a POSIX script"),
);

describePosix("native-structure keystone: click populates ActionResult.structure", () => {
  let fakeAdb: FakeAdbHandle;
  let proxyDir: string;
  let workspace: string;
  let server: Awaited<ReturnType<typeof createServer>>;
  let priorPath: string | undefined;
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
      hierarchy: DEFAULT_FAKE_HIERARCHY,
    });
    // Thin wrapper in front of the shared fake-adb binary so `fake-adb.ts` stays
    // untouched across parallel branches: after `input tap` runs, flip the live
    // hierarchy in `state.json` from fixture A to fixture B (with an alert).
    proxyDir = mkdtempSync(join(tmpdir(), "browx-adb-tap-switch-"));
    const proxyBin = join(proxyDir, "bin");
    mkdirSync(proxyBin, { recursive: true });
    const switchScript = join(proxyDir, "switch-on-tap.mjs");
    writeFileSync(
      switchScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        `const STATE_PATH = ${JSON.stringify(fakeAdb.statePath)};`,
        `const NEXT_XML = ${JSON.stringify(FIXTURE_B_WITH_ALERT)};`,
        'const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));',
        "state.hierarchy = NEXT_XML;",
        "writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));",
        "",
      ].join("\n"),
    );
    const proxyAdb = join(proxyBin, "adb");
    writeFileSync(
      proxyAdb,
      [
        "#!/bin/sh",
        `${shQuote(join(fakeAdb.binDir, "adb"))} "$@"`,
        "rc=$?",
        'case " $* " in',
        '  *" input tap "*)',
        `    ${shQuote(process.execPath)} ${shQuote(switchScript)}`,
        "    ;;",
        "esac",
        "exit $rc",
        "",
      ].join("\n"),
    );
    chmodSync(proxyAdb, 0o755);

    priorPath = process.env.PATH;
    process.env.PATH = priorPath ? `${proxyBin}${delimiter}${priorPath}` : proxyBin;

    workspace = mkdtempSync(join(tmpdir(), "browx-native-structure-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    server = await createServer({ headless: true, browserType: "android-app" });
  });

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    fakeAdb?.cleanup();
    if (proxyDir) rmSync(proxyDir, { recursive: true, force: true });
    delete process.env.BROWX_WORKSPACE;
    delete process.env.BROWX_CAPABILITIES;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("reports an alertdialog in structure.appeared after click triggers fixture B", async () => {
    const session = "native-struct";
    const openedRes = await server.handlers.open_session!({ session, engine: "android-app" });
    const opened = JSON.parse((openedRes.content[0] as { text: string }).text) as { ok?: boolean };
    expect(opened.ok).toBe(true);

    const snapRes = await server.handlers.snapshot!({ session });
    const snapText = (snapRes.content[0] as { text: string }).text;
    const ref = /button "Submit"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
    expect(ref, "snapshot minted a ref for Submit").toBeTruthy();

    const clickRes = await server.handlers.click!({ session, ref });
    const body = JSON.parse((clickRes.content[0] as { text: string }).text) as {
      ok?: boolean;
      structure?: {
        appeared: Array<{ role: string; name?: string; ref: string }>;
        removed: Array<{ role: string; name?: string; ref: string }>;
        newTabs: unknown[];
      };
    };
    expect(body.ok).toBe(true);
    expect(body.structure?.appeared).toHaveLength(1);
    expect(body.structure?.appeared[0]?.role).toBe("alertdialog");
    expect(body.structure?.appeared[0]?.name).toBe("Confirm order");
    expect(body.structure?.removed).toEqual([]);
  });
});
