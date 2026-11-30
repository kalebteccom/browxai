// Linux X11 + AT-SPI2 desktop helper keystone (RFC 0016 section 7.3).
//
// Gated on Linux, a real X11 DISPLAY, and BROWX_KEYSTONE_DESKTOP_HELPER
// pointing at the compiled `browxai-desktop-helper` binary. Exercises the live
// helper against the GTK 3 Python fixture (`test/fixtures/desktop/linux/`)
// under Xvfb + D-Bus + AT-SPI2.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  connectLinuxHelper,
  HELPER_PATH_ENV,
  type DesktopDriver,
  type DesktopNode,
} from "../../src/engine/index.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURE_DIR = join(ROOT, "test", "fixtures", "desktop", "linux");
const HELPER_BIN = process.env.BROWX_KEYSTONE_DESKTOP_HELPER?.trim() ?? "";
const HAS_DISPLAY = Boolean(process.env.DISPLAY?.trim());

const gate = hostGate(
  process.platform === "linux" && Boolean(HELPER_BIN) && existsSync(HELPER_BIN) && HAS_DISPLAY,
  "requires Linux, X11 DISPLAY, and BROWX_KEYSTONE_DESKTOP_HELPER pointing to browxai-desktop-helper",
);

async function spawnFixture(scriptName: string): Promise<{ child: ChildProcess; pid: number }> {
  const script = join(FIXTURE_DIR, scriptName);
  const child = spawn("python3", [script], {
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

gatedDescribe(gate)("linux-app X11 + AT-SPI2 helper keystone", () => {
  let fixture: { child: ChildProcess; pid: number } | undefined;
  let blocker: { child: ChildProcess; pid: number } | undefined;
  let driver: DesktopDriver | undefined;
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

    // Spawn a second window directly over the fixture to verify foreground fence + hit test.
    blocker = await spawnFixture("blocker_app.py");
    const hit = await driver!.hitTest(center);
    expect(hit.pid).toBe(blocker.pid);
    await expect(
      driver!.pointer(target, { kind: "click", at: center, button: "left" }),
    ).rejects.toThrow(/^desktop-target-not-frontmost: /);
  }, 20_000);
});
