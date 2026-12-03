// Keystone proof for native-session secret aliases using the shared fake-adb
// stand-in:
// - With `secrets` on, registering `PASSWORD` and calling `fill({value:"<PASSWORD>"})`
//   refuses with `native-secret-unsupported`, dispatches zero `input text` calls,
//   and never leaks the secret value into the result or the adb log.
// - With `native-secrets` on, each gate refuses by its own code; with a helper
//   DEX override, the alias is typed only over the text helper's stdin (never
//   argv, env, `input text`, or the tool result), and focus leaving the field
//   after the first chunk stops the second (RFC 0019 S2).
// - With `secrets` off, the same fill types the literal `<PASSWORD>` string.

import { afterAll, beforeAll, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { DEFAULT_FAKE_HIERARCHY, createFakeAdb, type FakeAdbHandle } from "./support/fake-adb.js";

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

  type Server = Awaited<ReturnType<typeof createServer>>;

  /** Open an android-app session and return the Password and Submit refs. */
  async function openWithRefs(
    server: Server,
    session: string,
  ): Promise<{ password: string; submit: string }> {
    const opened = JSON.parse(
      (
        (await server.handlers.open_session!({ session, engine: "android-app" })).content[0] as {
          text: string;
        }
      ).text,
    ) as { ok?: boolean };
    expect(opened.ok).toBe(true);
    const snapText = ((await server.handlers.snapshot!({ session })).content[0] as { text: string })
      .text;
    const password = /textbox "Password"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
    const submit = /button "Submit"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
    expect(password, "snapshot minted a ref for the Password textbox").toBeTruthy();
    expect(submit, "snapshot minted a ref for the Submit button").toBeTruthy();
    return { password: password!, submit: submit! };
  }

  async function call(
    server: Server,
    tool: "fill" | "press" | "register_secret",
    args: Record<string, unknown>,
  ): Promise<{ raw: string; body: { ok?: boolean; error?: string } }> {
    const res = await server.handlers[tool]!(args);
    const raw = (res.content[0] as { text: string }).text;
    return { raw, body: JSON.parse(raw) as { ok?: boolean; error?: string } };
  }

  it("keeps native-secret-unsupported when native-secrets is off, even for a listed, scoped name", async () => {
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device,secrets";
    process.env.BROWX_NATIVE_SECRET_NAMES = "PASSWORD";
    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "native-secrets-gate-off";
      const { password } = await openWithRefs(server, session);
      const reg = await call(server, "register_secret", {
        session,
        name: "PASSWORD",
        value: SECRET_VALUE,
        scope: "app://com.acme.app",
      });
      expect(reg.body.ok).toBe(true);

      fakeAdb.clearLog();
      const fill = await call(server, "fill", { session, ref: password, value: "<PASSWORD>" });
      expect(fill.body.ok).toBe(false);
      expect(fill.body.error).toMatch(/^native-secret-unsupported:/);
      expect(fill.body.error).toContain("does not substitute secrets");
      expect(fill.body.error).not.toContain("every gate passed");
      expect(fill.raw).not.toContain(SECRET_VALUE);
      const logLines = fakeAdb.readLogLines();
      expect(logLines.some((l) => l.includes("input text"))).toBe(false);
      expect(logLines.join("\n")).not.toContain(SECRET_VALUE);
    } finally {
      delete process.env.BROWX_NATIVE_SECRET_NAMES;
      await server.shutdown().catch(() => undefined);
    }
  });

  it("with native-secrets on, each gate fails closed by its own code and nothing is typed", async () => {
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-device,secrets,native-secrets";
    process.env.BROWX_NATIVE_SECRET_NAMES = "PASSWORD";
    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "native-secrets-gate-on";
      const { password, submit } = await openWithRefs(server, session);
      const raws: string[] = [];
      const fillErr = async (ref: string, value: string): Promise<string | undefined> => {
        const r = await call(server, "fill", { session, ref, value });
        raws.push(r.raw);
        expect(r.body.ok).toBe(false);
        return r.body.error;
      };
      fakeAdb.clearLog();

      // A registered name off BROWX_NATIVE_SECRET_NAMES.
      await call(server, "register_secret", {
        session,
        name: "UNLISTED",
        value: SECRET_VALUE,
        scope: "app://com.acme.app",
      });
      expect(await fillErr(password, "<UNLISTED>")).toMatch(/^native-secret-name-not-allowed:/);

      // A listed name with no app scope.
      await call(server, "register_secret", { session, name: "PASSWORD", value: SECRET_VALUE });
      expect(await fillErr(password, "<PASSWORD>")).toMatch(/^native-secret-scope-required:/);

      // Scoped to the foreground app: an ordinary field refuses, a password
      // field passes every gate and stops at the transport, which has no
      // helper DEX configured here.
      await call(server, "register_secret", {
        session,
        name: "PASSWORD",
        value: SECRET_VALUE,
        scope: "app://com.acme.app",
      });
      expect(await fillErr(submit, "<PASSWORD>")).toMatch(/^native-secret-non-secure-field:/);
      expect(await fillErr(password, "<PASSWORD>")).toMatch(/^native-secret-helper-unavailable:/);

      // A literal value into the password field refuses on an emulator too.
      expect(await fillErr(password, "hunter2")).toMatch(/^android-device-secure-field:/);

      const press = await call(server, "press", { session, key: "<PASSWORD>" });
      raws.push(press.raw);
      expect(press.body.error).toMatch(/^native-secret-press-unsupported:/);

      for (const raw of raws) expect(raw).not.toContain(SECRET_VALUE);
      const logLines = fakeAdb.readLogLines();
      expect(logLines.some((l) => l.includes("input text"))).toBe(false);
      expect(logLines.some((l) => l.includes("input tap"))).toBe(false);
      expect(logLines.some((l) => l.includes("input keyevent"))).toBe(false);
      expect(logLines.join("\n")).not.toContain(SECRET_VALUE);
    } finally {
      delete process.env.BROWX_NATIVE_SECRET_NAMES;
      await server.shutdown().catch(() => undefined);
    }
  });

  /** The default fixture with the password field focused, as it is after the tap. */
  const FOCUSED_HIERARCHY = DEFAULT_FAKE_HIERARCHY.replace(
    'focused="false" scrollable="false" long-clickable="false" password="true"',
    'focused="true" scrollable="false" long-clickable="false" password="true"',
  );
  /** A canary assembled at runtime, long enough for two chunks (16 + 11). */
  const CANARY = ["Kp", "4!", "vZ", "-q", "8"].join("").repeat(3);

  /** A helper DEX override the host accepts: user-owned, 0400, in a 0700 dir. */
  function helperOverride(): string {
    const dir = mkdtempSync(join(tmpdir(), "browx-native-secrets-dex-"));
    chmodSync(dir, 0o700);
    const dexPath = join(dir, "helper.dex");
    writeFileSync(dexPath, Buffer.from("dex\n035\0keystone-text-helper", "utf8"));
    chmodSync(dexPath, 0o400);
    return dexPath;
  }

  it("types a gated alias over the helper's stdin only, and aborts when focus leaves the field", async () => {
    expect(FOCUSED_HIERARCHY).not.toBe(DEFAULT_FAKE_HIERARCHY);
    const dexPath = helperOverride();
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-device,secrets,native-secrets";
    process.env.BROWX_NATIVE_SECRET_NAMES = "PASSWORD";
    process.env.BROWX_ANDROID_PINCH_DEX_PATH = dexPath;
    fakeAdb.update({ hierarchy: FOCUSED_HIERARCHY, watchValues: [CANARY] });
    const server = await createServer({ headless: true, browserType: "android-app" });
    try {
      const session = "native-secrets-typed";
      const { password } = await openWithRefs(server, session);
      const reg = await call(server, "register_secret", {
        session,
        name: "PASSWORD",
        value: CANARY,
        scope: "app://com.acme.app",
      });
      expect(reg.body.ok, reg.raw).toBe(true);

      fakeAdb.clearLog();
      const before = fakeAdb.readTextRuns().length;
      const typed = await call(server, "fill", { session, ref: password, value: "<PASSWORD>" });
      expect(typed.body.ok, typed.raw).toBe(true);
      expect(typed.raw).not.toContain(CANARY);

      const runs = fakeAdb.readTextRuns().slice(before);
      expect(runs.map((r) => r.mode)).toEqual(["clear-type", "type"]);
      expect(runs.map((r) => r.stdin).join("")).toBe(CANARY);

      const lines = fakeAdb.readLogLines();
      expect(lines.some((l) => l.includes("input text"))).toBe(false);
      expect(lines.filter((l) => l.includes("input tap"))).toHaveLength(1);
      expect(lines.some((l) => l.includes("com.kalebtec.browxai.pinch.TextMain"))).toBe(true);
      for (const piece of [CANARY, CANARY.slice(0, 16), CANARY.slice(16)]) {
        expect(lines.join("\n")).not.toContain(piece);
      }
      expect(fakeAdb.readEnvHits()).toEqual([]);

      // Focus leaves the password field after the first chunk: the second is
      // never sent, and the refusal carries no part of the value.
      fakeAdb.update({
        hierarchy: FOCUSED_HIERARCHY,
        textFocusLossAfter: 1,
        hierarchyAfterText: DEFAULT_FAKE_HIERARCHY,
      });
      const mid = fakeAdb.readTextRuns().length;
      const lost = await call(server, "fill", { session, ref: password, value: "<PASSWORD>" });
      expect(lost.body.ok, lost.raw).toBe(false);
      expect(lost.body.error).toMatch(/^native-secret-focus-lost:/);
      expect(lost.raw).not.toContain(CANARY.slice(0, 16));
      expect(
        fakeAdb
          .readTextRuns()
          .slice(mid)
          .map((r) => r.mode),
      ).toEqual(["clear-type"]);
    } finally {
      delete process.env.BROWX_NATIVE_SECRET_NAMES;
      delete process.env.BROWX_ANDROID_PINCH_DEX_PATH;
      fakeAdb.update({
        hierarchy: DEFAULT_FAKE_HIERARCHY,
        textFocusLossAfter: null,
        hierarchyAfterText: null,
        watchValues: [],
      });
      rmSync(dirname(dexPath), { recursive: true, force: true });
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
