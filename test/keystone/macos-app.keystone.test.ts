// Manual macOS desktop helper keystone placeholder (RFC 0016 S2 / S4 evidence).
//
// Never runs in CI: skipped unless running on macOS with
// BROWX_KEYSTONE_DESKTOP_HELPER pointing at the running Browxai Desktop Helper
// Unix socket (for example ~/Library/Application Support/Browxai/run/desktop-helper.sock).
//
// Also prints node counts and walk times for three-app snapshot budget
// measurement (RFC 0016 section 3.3, D15). Set BROWX_KEYSTONE_MACOS_APPS to a
// comma-separated list of bundle IDs (defaults to the local AppKit fixture
// com.kalebtec.browxai.fixture-macos plus Calculator/TextEdit if running).

import { describe, expect, it } from "vitest";
import {
  connectMacosHelper,
  DEFAULT_TREE_BUDGET,
  type DesktopDriver,
} from "../../src/engine/index.js";
import { desktopHelperGate } from "./desktop-helper-gate.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";

const gate = desktopHelperGate({ platform: "macos" });

const describeGate = gatedDescribe(
  gate.kind === "absent" ? hostGate(false, gate.reason) : { run: true },
);

describeGate("macos-app desktop helper (manual Mac keystone)", () => {
  it("gate is ready (fails loudly when configured path is unusable)", () => {
    if (gate.kind === "unusable") {
      throw new Error(`macos-app keystone unusable: ${gate.reason}`);
    }
    expect(gate.kind).toBe("ready");
  });

  if (gate.kind === "ready") {
    describe("read-only observation and three-app budget measurement", () => {
      it("hello reports macOS helper, permissions, and walks running target apps", async () => {
        const driver: DesktopDriver = await connectMacosHelper({ socketPath: gate.helper });
        try {
          const hello = await driver.hello();
          expect(hello.platform).toBe("macos");
          expect(hello.permissions.accessibility).toBe(true);

          const apps = await driver.apps();
          const wanted = (
            process.env.BROWX_KEYSTONE_MACOS_APPS ??
            "com.kalebtec.browxai.fixture-macos,com.apple.TextEdit,com.apple.calculator"
          )
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);

          for (const bundleId of wanted) {
            const app = apps.find((a) => a.identity === bundleId);
            if (!app) continue;
            const wins = await driver.windows(app.pid);
            const first = wins.find((w) => w.onScreen && !w.minimized) ?? wins[0];
            if (!first) continue;
            const tree = await driver.tree(app.pid, first.windowId, DEFAULT_TREE_BUDGET);
            // Print node counts and times for RFC 0016 D15 budget measurement.
            console.info(
              `[macos-app budget] app=${bundleId} window=${first.windowId} nodes=${tree.nodes} ms=${tree.ms} truncated=${tree.truncated?.reason ?? "none"}`,
            );
            expect(tree.nodes).toBeGreaterThan(0);

            if (hello.permissions.screenRecording === true) {
              const shot = await driver.captureWindow(first.windowId);
              expect(shot.width).toBeGreaterThan(0);
              expect(shot.height).toBeGreaterThan(0);
              expect(shot.png.subarray(0, 4).toString("hex")).toBe("89504e47");
            }
          }
        } finally {
          await driver.close();
        }
      });

      it("enforces in-helper safety fences on out-of-target pointer input", async () => {
        const driver = await connectMacosHelper({ socketPath: gate.helper });
        try {
          await expect(
            driver.pointer(
              { pid: 1, windowId: "0" },
              { kind: "click", at: { x: 1, y: 1 }, button: "left" },
            ),
          ).rejects.toThrow(
            /^desktop-(target-not-frontmost|target-window-not-frontmost|human-active|point-not-in-target|stopped-by-operator): /,
          );
        } finally {
          await driver.close();
        }
      });
    });
  }
});
