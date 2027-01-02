// Linux X11 + AT-SPI2 desktop helper keystone (RFC 0016 section 7.3).
//
// Gated on Linux, a real X11 DISPLAY, and BROWX_KEYSTONE_DESKTOP_HELPER
// pointing at the compiled `browxai-desktop-helper` binary. Exercises the live
// helper against the GTK 3 Python fixture (`test/fixtures/desktop/linux/`)
// under Xvfb + D-Bus + AT-SPI2.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  connectLinuxHelper,
  HELPER_PATH_ENV,
  type DesktopDriver,
  type DesktopNode,
} from "../../src/engine/index.js";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURE_DIR = join(ROOT, "test", "fixtures", "desktop", "linux");
const HELPER_BIN = process.env.BROWX_KEYSTONE_DESKTOP_HELPER?.trim() ?? "";
const HAS_DISPLAY = Boolean(process.env.DISPLAY?.trim());

const gate = hostGate(
  process.platform === "linux" && Boolean(HELPER_BIN) && existsSync(HELPER_BIN) && HAS_DISPLAY,
  "requires Linux, X11 DISPLAY, and BROWX_KEYSTONE_DESKTOP_HELPER pointing to browxai-desktop-helper",
);

async function spawnFixture(
  scriptName: string,
  args: string[] = [],
): Promise<{ child: ChildProcess; pid: number }> {
  const script = join(FIXTURE_DIR, scriptName);
  const child = spawn("python3", [script, ...args], {
    env: { ...process.env, GTK_MODULES: "gail:atk-bridge", NO_AT_BRIDGE: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = await new Promise<number>((resolvePid, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`${scriptName} did not print READY within 10s (stderr: ${stderr})`));
    }, 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const m = /READY pid=(\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolvePid(Number(m[1]));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${scriptName} exited early with code ${String(code)}: ${stderr}`));
    });
  });
  return { child, pid };
}

function walkNodes(root: DesktopNode): DesktopNode[] {
  const out: DesktopNode[] = [root];
  for (const child of root.children) out.push(...walkNodes(child));
  return out;
}

function parseJson(res: { content: readonly unknown[] }): Record<string, unknown> {
  const first = res.content[0] as { text?: string } | undefined;
  return JSON.parse(String(first?.text ?? "{}")) as Record<string, unknown>;
}

async function withDesktopServerEnv(
  overrides: Record<string, string>,
  run: (workspace: string) => Promise<void>,
): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_")) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  const workspace = mkdtempSync(join(tmpdir(), "browx-linux-desktop-ks-"));
  process.env.BROWX_WORKSPACE = workspace;
  for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
  try {
    await run(workspace);
  } finally {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) delete process.env[k];
    }
    for (const [k, v] of Object.entries(saved)) {
      if (v !== undefined) process.env[k] = v;
    }
    rmSync(workspace, { recursive: true, force: true });
  }
}

gatedDescribe(gate)("linux-app X11 + AT-SPI2 helper keystone", () => {
  let fixture: { child: ChildProcess; pid: number } | undefined;
  let blocker: { child: ChildProcess; pid: number } | undefined;
  let driver: DesktopDriver | undefined;
  let appIdentity = "";
  let windowId = "";

  beforeAll(async () => {
    fixture = await spawnFixture("fixture_app.py");
    driver = await connectLinuxHelper({
      ctx: {
        env: {
          ...process.env,
          [HELPER_PATH_ENV]: HELPER_BIN,
          BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
        },
        home: process.env.HOME ?? "/tmp",
        platform: "linux",
        uid: typeof process.getuid === "function" ? process.getuid() : undefined,
      },
    });
  }, 20_000);

  afterAll(async () => {
    await driver?.close().catch(() => undefined);
    for (const proc of [blocker, fixture]) {
      if (proc && !proc.child.killed) proc.child.kill("SIGTERM");
    }
  });

  it("answers hello with protocol 1 and platform linux", async () => {
    const hello = await driver!.hello();
    expect(hello.protocol).toBe(1);
    expect(hello.platform).toBe("linux");
    expect(hello.stopped).toBe(false);
    expect(hello.permissions).toEqual({
      accessibility: "not-applicable",
      screenRecording: "not-applicable",
    });
  });

  it("discovers the fixture app via AT-SPI2 and its top-level window via X11", async () => {
    const apps = await driver!.apps();
    const app = apps.find((a) => a.pid === fixture!.pid);
    expect(app).toBeDefined();
    expect(app!.identity.startsWith("exe:/")).toBe(true);
    appIdentity = app!.identity;

    const wins = await driver!.windows(fixture!.pid);
    expect(wins.length).toBeGreaterThan(0);
    const mainWin = wins.find((w) => w.title.includes("Browxai Linux Fixture")) ?? wins[0]!;
    expect(mainWin.frame.width).toBeGreaterThan(100);
    expect(mainWin.frame.height).toBeGreaterThan(100);
    windowId = mainWin.windowId;
  });

  it("walks the AT-SPI2 tree with identifiers, enforces budgets, and never reads password text", async () => {
    const tree = await driver!.tree(fixture!.pid, windowId, {
      maxNodes: 500,
      maxDepth: 20,
      maxMs: 5_000,
      includeHidden: false,
      scope: "window",
    });
    expect(tree.nodes).toBeGreaterThan(3);
    const all = walkNodes(tree.root);
    const btn = all.find((n) => n.role === "push button" && n.label === "Action Button");
    expect(btn).toBeDefined();
    const secret = all.find((n) => n.role === "password text");
    expect(secret).toBeDefined();
    expect(secret!.secure).toBe(true);
    expect(secret!.value).toBe("<secure>");
    expect(JSON.stringify(tree)).not.toContain("top-secret-fixture");

    const tiny = await driver!.tree(fixture!.pid, windowId, {
      maxNodes: 2,
      maxDepth: 20,
      maxMs: 5_000,
      includeHidden: false,
      scope: "window",
    });
    expect(tiny.nodes).toBeLessThanOrEqual(2);
    expect(tiny.truncated?.reason).toBe("nodes");
  });

  it("supports find, Action.DoAction, EditableText setValue, and refuses password setValue", async () => {
    const buttons = await driver!.find({
      pid: fixture!.pid,
      windowId,
      role: "push button",
      label: "Action Button",
    });
    expect(buttons.length).toBeGreaterThan(0);
    await driver!.act(buttons[0]!.path, "press");

    const afterPress = await driver!.find({
      pid: fixture!.pid,
      windowId,
      role: "label",
      label: "clicked:1",
    });
    expect(afterPress.length).toBeGreaterThan(0);

    const entries = await driver!.find({
      pid: fixture!.pid,
      windowId,
      role: "text",
      label: "Note Input",
    });
    expect(entries.length).toBeGreaterThan(0);
    await driver!.setValue(entries[0]!.path, "hello-atspi");

    const secrets = await driver!.find({
      pid: fixture!.pid,
      windowId,
      role: "password text",
    });
    expect(secrets.length).toBeGreaterThan(0);
    await expect(driver!.setValue(secrets[0]!.path, "blocked")).rejects.toThrow(
      /^desktop-secure-field: /,
    );
  });

  it("drives MCP read, action, mouse, and guard-rail tools through DesktopActionSubstrate", async () => {
    await withDesktopServerEnv(
      {
        BROWX_CAPABILITIES: "read,navigation,action,human,native-desktop,secrets",
        BROWX_DESKTOP_APPS: appIdentity,
        BROWX_DESKTOP_APP: appIdentity,
        BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
        [HELPER_PATH_ENV]: HELPER_BIN,
      },
      async () => {
        const server = await createServer({ headless: true });
        const session = "linux-mcp";
        try {
          const opened = parseJson(
            await server.handlers.open_session!({ session, engine: "linux-app" }),
          );
          expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });

          const snapRes = await server.handlers.snapshot!({ session });
          const snapText = String((snapRes.content[0] as { text?: string }).text ?? "");
          expect(snapText, snapText).toMatch(/\[ref=e\d+]/);
          expect(snapText, snapText).toContain("<secure>");
          expect(snapText).not.toContain("top-secret-fixture");

          const btnRef = /button "Action Button"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
          const noteRef = /textbox "Note Input"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
          const secretRef = /textbox "Secret Input"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
          expect(btnRef, snapText).toBeTruthy();
          expect(noteRef, snapText).toBeTruthy();
          expect(secretRef, snapText).toBeTruthy();

          const found = await server.handlers.find!({ session, query: "Action Button" });
          expect(String((found.content[0] as { text?: string }).text ?? "")).toContain(
            "Action Button",
          );

          const appsRes = parseJson(await server.handlers.desktop_app_list!({ session }));
          expect(appsRes, JSON.stringify(appsRes)).toMatchObject({ ok: true });
          const winsRes = parseJson(await server.handlers.desktop_window_list!({ session }));
          expect(winsRes, JSON.stringify(winsRes)).toMatchObject({ ok: true });
          expect((winsRes.windows as unknown[]).length).toBeGreaterThanOrEqual(1);

          const clicked = parseJson(await server.handlers.click!({ session, ref: btnRef }));
          expect(clicked, JSON.stringify(clicked)).toMatchObject({ ok: true });

          const filled = parseJson(
            await server.handlers.fill!({ session, ref: noteRef, value: "mcp-linux-fill" }),
          );
          expect(filled, JSON.stringify(filled)).toMatchObject({ ok: true });

          const hovered = parseJson(await server.handlers.hover!({ session, ref: btnRef }));
          expect(hovered, JSON.stringify(hovered)).toMatchObject({ ok: true });

          const pressed = parseJson(
            await server.handlers.press!({ session, ref: noteRef, key: "Tab" }),
          );
          expect(pressed, JSON.stringify(pressed)).toMatchObject({ ok: true });

          const scrolled = parseJson(
            await server.handlers.scroll!({ session, by: { x: 0, y: 40 } }),
          );
          expect(scrolled, JSON.stringify(scrolled)).toMatchObject({ ok: true });

          const moved = parseJson(
            await server.handlers.mouse_move!({ session, coords: { x: 40, y: 40 } }),
          );
          expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
          const down = parseJson(await server.handlers.mouse_down!({ session }));
          expect(down, JSON.stringify(down)).toMatchObject({ ok: true });
          const up = parseJson(await server.handlers.mouse_up!({ session }));
          expect(up, JSON.stringify(up)).toMatchObject({ ok: true });

          const secFill = parseJson(
            await server.handlers.fill!({ session, ref: secretRef, value: "blocked" }),
          );
          expect(secFill, JSON.stringify(secFill)).toMatchObject({ ok: false });
          expect(String(secFill.error)).toMatch(/^desktop-secure-field: /);

          const reg = parseJson(
            await server.handlers.register_secret!({
              session,
              name: "LINUX_SECRET",
              value: "linux-top-secret-99",
            }),
          );
          expect(reg, JSON.stringify(reg)).toMatchObject({ ok: true });

          const secretFillRaw = await server.handlers.fill!({
            session,
            ref: noteRef,
            value: "<LINUX_SECRET>",
          });
          const secretFillText = String((secretFillRaw.content[0] as { text?: string }).text ?? "");
          const secretFill = JSON.parse(secretFillText) as Record<string, unknown>;
          expect(secretFill, secretFillText).toMatchObject({ ok: false });
          expect(String(secretFill.error)).toMatch(/^native-secret-unsupported:/);
          expect(secretFillText).not.toContain("linux-top-secret-99");
        } finally {
          await server.shutdown().catch(() => undefined);
        }
      },
    );
  }, 30_000);

  it("sends input after input with the human-first pause on", async () => {
    await withDesktopServerEnv(
      {
        BROWX_CAPABILITIES: "read,navigation,action,human,native-desktop",
        BROWX_DESKTOP_APPS: appIdentity,
        BROWX_DESKTOP_APP: appIdentity,
        BROWX_DESKTOP_HUMAN_IDLE_MS: "1000",
        [HELPER_PATH_ENV]: HELPER_BIN,
      },
      async () => {
        const server = await createServer({ headless: true });
        const session = "linux-pause";
        try {
          const opened = parseJson(
            await server.handlers.open_session!({ session, engine: "linux-app" }),
          );
          expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
          // Input of the earlier tests came from another helper, so it reads as a person's.
          await new Promise((done) => setTimeout(done, 1_500));

          // An earlier test left the focus in the password field, where chords are refused.
          const snap = await server.handlers.snapshot!({ session });
          const tree = String((snap.content[0] as { text?: string }).text ?? "");
          const noteRef = /textbox "Note Input"[^\n]*\[ref=(e\d+)]/.exec(tree)?.[1];
          expect(noteRef, tree).toBeTruthy();
          const focused = parseJson(
            await server.handlers.press!({ session, ref: noteRef, key: "End" }),
          );
          expect(focused, JSON.stringify(focused)).toMatchObject({ ok: true });

          const dragged = parseJson(
            await server.handlers.drag!({
              session,
              from: { coords: { x: 40, y: 40 } },
              to: { coords: { x: 80, y: 60 } },
            }),
          );
          expect(dragged, JSON.stringify(dragged)).toMatchObject({ ok: true });
          const keys = parseJson(
            await server.handlers.shortcut!({ session, keys: ["Control+A", "Control+C"] }),
          );
          expect(keys, JSON.stringify(keys)).toMatchObject({ ok: true, sent: 2 });
        } finally {
          await server.shutdown().catch(() => undefined);
        }
      },
    );
  }, 30_000);

  it("types several chunks with the human-first pause on", async () => {
    const paused = await connectLinuxHelper({
      ctx: {
        env: {
          ...process.env,
          [HELPER_PATH_ENV]: HELPER_BIN,
          BROWX_DESKTOP_HUMAN_IDLE_MS: "1000",
        },
        home: process.env.HOME ?? "/tmp",
        platform: "linux",
        uid: typeof process.getuid === "function" ? process.getuid() : undefined,
      },
    });
    try {
      const note = { pid: fixture!.pid, windowId, role: "text", label: "Note Input" };
      const { rect } = (await paused.find(note))[0]!.node;
      const at = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      const target = { pid: fixture!.pid, windowId };
      // Input of the earlier tests came from another helper, so it reads as a person's.
      await new Promise((done) => setTimeout(done, 1_500));

      await paused.pointer(target, { kind: "click", at, button: "left" });
      const text = "0123456789".repeat(7);
      expect((await paused.text(target, text)).sent).toBe(text.length);
      await expect
        .poll(async () => (await paused.find(note))[0]?.node.value, { timeout: 2_000 })
        .toContain(text);
    } finally {
      await paused.close().catch(() => undefined);
    }
  }, 20_000);

  it("enforces BROWX_DESKTOP_MAX_INPUTS rate limit on linux-app MCP session", async () => {
    await withDesktopServerEnv(
      {
        BROWX_CAPABILITIES: "read,navigation,action,human,native-desktop",
        BROWX_DESKTOP_APPS: appIdentity,
        BROWX_DESKTOP_APP: appIdentity,
        BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
        BROWX_DESKTOP_MAX_INPUTS: "2",
        [HELPER_PATH_ENV]: HELPER_BIN,
      },
      async () => {
        const server = await createServer({ headless: true });
        const session = "linux-rate";
        try {
          const opened = parseJson(
            await server.handlers.open_session!({ session, engine: "linux-app" }),
          );
          expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });

          const first = parseJson(
            await server.handlers.click!({ session, coords: { x: 40, y: 40 } }),
          );
          expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
          const second = parseJson(
            await server.handlers.click!({ session, coords: { x: 40, y: 40 } }),
          );
          expect(second, JSON.stringify(second)).toMatchObject({ ok: true });

          const third = parseJson(
            await server.handlers.click!({ session, coords: { x: 40, y: 40 } }),
          );
          expect(third, JSON.stringify(third)).toMatchObject({ ok: false });
          expect(String(third.error)).toMatch(/^desktop-rate-limit: /);
        } finally {
          await server.shutdown().catch(() => undefined);
        }
      },
    );
  }, 20_000);

  it("drives XTest pointer click, keys, chunked text, captures PNG, and enforces fences", async () => {
    const buttons = await driver!.find({
      pid: fixture!.pid,
      windowId,
      role: "push button",
      label: "Action Button",
    });
    const rect = buttons[0]!.node.rect;
    const target = { pid: fixture!.pid, windowId };
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };

    await driver!.pointer(target, { kind: "click", at: center, button: "left" });
    await driver!.keys(target, { key: "Tab", modifiers: [] });
    const typed = await driver!.text(target, "abc123");
    expect(typed.sent).toBe(6);

    const shot = await driver!.captureWindow(windowId);
    expect(shot.width).toBeGreaterThan(100);
    expect(shot.height).toBeGreaterThan(100);
    expect(shot.png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const idle = await driver!.humanIdleMs();
    expect(idle).toBeGreaterThanOrEqual(0);

    // A popup the window manager does not list takes the click, so the point is not the fixture's.
    const popup = await spawnFixture("blocker_app.py", ["--popup"]);
    try {
      expect((await driver!.hitTest(center)).pid).toBe(popup.pid);
      await expect(
        driver!.pointer(target, { kind: "click", at: center, button: "left" }),
      ).rejects.toThrow(/^desktop-point-not-in-target: /);
    } finally {
      const exited = new Promise((done) => popup.child.once("exit", done));
      popup.child.kill("SIGTERM");
      await exited;
    }

    // Spawn a second window directly over the fixture to verify foreground fence + hit test.
    blocker = await spawnFixture("blocker_app.py");
    const hit = await driver!.hitTest(center);
    expect(hit.pid).toBe(blocker.pid);
    await expect(
      driver!.pointer(target, { kind: "click", at: center, button: "left" }),
    ).rejects.toThrow(/^desktop-target-not-frontmost: /);
  }, 20_000);
});
