// Manual Windows UIA read-only desktop helper keystone (RFC 0016 section 12.3).
//
// Never runs in CI: skipped unless running on Windows (win32) with
// BROWX_KEYSTONE_DESKTOP_HELPER set to the helper's named pipe path
// (for example \\.\pipe\browxai-desktop-<user>).
//
// Run inside an interactive logged-on Windows session (see
// docs/ai-context/testing/windows-desktop-keystone.md for the scheduled-task
// workflow over SSH).

import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  connectWindowsHelper,
  type DesktopDriver,
  type DesktopNode,
} from "../../src/engine/index.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIXTURE_SCRIPT = join(ROOT, "test", "fixtures", "desktop", "windows", "fixture-form.ps1");
const HELPER_PIPE = process.env.BROWX_KEYSTONE_DESKTOP_HELPER?.trim() ?? "";

const gate = hostGate(
  process.platform === "win32" && HELPER_PIPE.startsWith("\\\\.\\pipe\\"),
  "requires Windows and BROWX_KEYSTONE_DESKTOP_HELPER set to a \\\\.\\pipe\\... path (manual keystone)",
);

function walkNodes(root: DesktopNode): DesktopNode[] {
  const out: DesktopNode[] = [root];
  for (const child of root.children) out.push(...walkNodes(child));
  return out;
}

async function startWinFormsFixture(): Promise<{ child: ChildProcess; pid: number }> {
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Unrestricted", "-File", FIXTURE_SCRIPT],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const pid = await new Promise<number>((resolvePid, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`WinForms fixture did not print READY within 15s (stderr: ${stderr})`));
    }, 15_000);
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
      reject(new Error(`WinForms fixture exited early (code=${String(code)}): ${stderr}`));
    });
  });
  return { child, pid };
}

gatedDescribe(gate)("windows-app UIA read-only helper keystone (manual)", () => {
  let fixture: { child: ChildProcess; pid: number } | undefined;
  let driver: DesktopDriver | undefined;
  let windowId = "";

  beforeAll(async () => {
    fixture = await startWinFormsFixture();
    driver = await connectWindowsHelper({ pipePath: HELPER_PIPE });
  }, 25_000);

  afterAll(async () => {
    await driver?.close().catch(() => undefined);
    if (fixture && !fixture.child.killed) fixture.child.kill();
  });

  it("answers hello with Windows version from RtlGetVersion and not-applicable permissions", async () => {
    const hello = await driver!.hello();
    expect(hello.protocol).toBe(1);
    expect(hello.platform).toBe("windows");
    expect(hello.osVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(hello.stopped).toBe(false);
    expect(hello.permissions).toEqual({
      accessibility: "not-applicable",
      screenRecording: "not-applicable",
    });
  });

  it("discovers the WinForms fixture app and its decimal HWND window", async () => {
    const apps = await driver!.apps();
    const app = apps.find((a) => a.pid === fixture!.pid);
    expect(app).toBeDefined();
    expect(app!.identity.startsWith("path:") || app!.identity.startsWith("aumid:")).toBe(true);

    const wins = await driver!.windows(fixture!.pid);
    expect(wins.length).toBeGreaterThan(0);
    const main = wins.find((w) => w.title.includes("Browxai Windows Fixture")) ?? wins[0]!;
    expect(main.windowId).toMatch(/^\d+$/);
    windowId = main.windowId;
  });

  it("walks UIA tree via CacheRequest, finds named controls, and never leaks PasswordBox", async () => {
    const tree = await driver!.tree(fixture!.pid, windowId, {
      maxNodes: 500,
      maxDepth: 20,
      maxMs: 5_000,
      includeHidden: false,
      scope: "window",
    });
    expect(tree.nodes).toBeGreaterThan(3);
    const all = walkNodes(tree.root);
    const saveBtn = all.find((n) => n.identifier === "SaveButton");
    expect(saveBtn?.role).toBe("Button");

    const pwd = all.find((n) => n.identifier === "PasswordBox");
    expect(pwd).toBeDefined();
    expect(pwd!.secure).toBe(true);
    expect(pwd!.value).toBe("<secure>");
    expect(JSON.stringify(tree)).not.toContain("top-secret-winforms-value");

    const found = await driver!.find({
      pid: fixture!.pid,
      windowId,
      identifier: "SaveButton",
    });
    expect(found.length).toBe(1);

    const fg = await driver!.frontmost();
    expect(fg.pid).toBeGreaterThan(0);
    expect(await driver!.humanIdleMs()).toBeGreaterThanOrEqual(0);
  });

  it("captures the fixture window as PNG and enforces in-helper pointer fences", async () => {
    const shot = await driver!.captureWindow(windowId);
    expect(shot.width).toBeGreaterThan(0);
    expect(shot.height).toBeGreaterThan(0);
    expect(shot.png.subarray(0, 4).toString("hex")).toBe("89504e47");

    await expect(
      driver!.pointer(
        { pid: 1, windowId: "99999999" },
        { kind: "click", at: { x: 1, y: 1 }, button: "left" },
      ),
    ).rejects.toThrow(
      /^(desktop-window-not-found|desktop-target-not-frontmost|desktop-human-active|windows-app-elevated-target): /,
    );
  });
});
