// CI keystone for desktop read, input, lifecycle, ActionResult.structure,
// and every RFC 0016 guard rail over a real POSIX Unix domain socket fake
// helper (runs on Linux CI and macOS without macOS hardware).

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopHelperClient } from "../../src/engine/adapters/desktop/desktop-client.js";
import { connectDesktopSocket } from "../../src/engine/adapters/desktop/desktop-socket-transport.js";
import type { DesktopEngineKind } from "../../src/engine/index.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import {
  startFakeDesktopHelper,
  type FakeSocketDesktopHelper,
} from "./support/fake-desktop-helper.js";

let activeSocketPath = "";

vi.mock("../../src/engine/adapters/desktop/desktop-connect.js", () => ({
  connectorFor: (_kind: DesktopEngineKind) => async () => {
    const transport = await connectDesktopSocket(activeSocketPath);
    return new DesktopHelperClient(transport);
  },
}));

import { createServer } from "../../src/server.js";

const HOST_ENGINE: DesktopEngineKind = process.platform === "darwin" ? "macos-app" : "linux-app";

const describePosix = gatedDescribe(
  hostGate(process.platform !== "win32", "desktop fake helper uses a POSIX Unix domain socket"),
);

type Booted = Awaited<ReturnType<typeof createServer>>;

function parseJson(res: { content: readonly unknown[] }): Record<string, unknown> {
  const first = res.content[0] as { text?: string } | undefined;
  return JSON.parse(String(first?.text ?? "{}")) as Record<string, unknown>;
}

describePosix("desktop-input keystone (fake POSIX socket helper)", () => {
  const SECRET_VALUE = "desktop-top-secret-99";
  let helper: FakeSocketDesktopHelper;
  let workspace: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    workspace = mkdtempSync(join(tmpdir(), "browx-desktop-input-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    helper = await startFakeDesktopHelper(process.platform === "darwin" ? "macos" : "linux");
    activeSocketPath = helper.socketPath;
  });

  afterAll(async () => {
    await helper?.close();
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_")) delete process.env[k];
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v !== undefined) process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it("keeps native-desktop off by default and refuses open_session without it", async () => {
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human";
    process.env.BROWX_DESKTOP_APPS = helper.state.primaryIdentity;
    const server = await createServer({ headless: true });
    try {
      const res = parseJson(
        await server.handlers.open_session!({ session: "no-cap", engine: HOST_ENGINE }),
      );
      expect(res.ok).toBe(false);
      expect(res.requiredCapability).toBe("native-desktop");
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("drives read, actions, structure diffs, lifecycle, and every guard rail end-to-end", async () => {
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,native-desktop,secrets,self-approval";
    process.env.BROWX_DESKTOP_APPS = `${helper.state.primaryIdentity},${helper.state.secondaryIdentity}`;
    process.env.BROWX_DESKTOP_APP = helper.state.primaryIdentity;
    process.env.BROWX_DESKTOP_HUMAN_IDLE_MS = "1500";
    delete process.env.BROWX_DESKTOP_MAX_INPUTS;

    const server: Booted = await createServer({ headless: true });
    const session = "desk-main";
    try {
      const opened = parseJson(
        await server.handlers.open_session!({ session, engine: HOST_ENGINE }),
      );
      expect(opened.ok).toBe(true);

      // 1. Read surface: snapshot masks secure fields and mints refs; find ranks over the tree.
      const snapRes = await server.handlers.snapshot!({ session });
      const snapText = String((snapRes.content[0] as { text?: string }).text ?? "");
      expect(snapText).toMatch(/\[ref=e\d+]/);
      expect(snapText).toContain("<secure>");
      expect(snapText).not.toContain("should-never-appear");

      const saveRef = /button "Save Changes"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
      const nameRef = /textbox "Display Name"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
      const pwdRef = /textbox "Password"[^\n]*\[ref=(e\d+)]/.exec(snapText)?.[1];
      expect(saveRef).toBeTruthy();
      expect(nameRef).toBeTruthy();
      expect(pwdRef).toBeTruthy();

      const found = await server.handlers.find!({ session, query: "Save Changes" });
      expect(String((found.content[0] as { text?: string }).text ?? "")).toContain("Save Changes");

      // 2. App/window listing redacts unlisted apps into `notAllowed`.
      const apps = parseJson(await server.handlers.desktop_app_list!({ session }));
      expect(apps.ok).toBe(true);
      expect(apps.notAllowed).toBe(1);
      expect(JSON.stringify(apps)).not.toContain(helper.state.unlistedIdentity);

      const wins = parseJson(await server.handlers.desktop_window_list!({ session }));
      expect(wins.ok).toBe(true);
      expect((wins.windows as unknown[]).length).toBe(1);

      // 3. Action + ActionResult.structure diff: clicking Save opens dialog "Saved".
      helper.resetDialog();
      const clicked = parseJson(await server.handlers.click!({ session, ref: saveRef }));
      expect(clicked, JSON.stringify(clicked)).toMatchObject({ ok: true });
      expect((clicked.structure as { appeared?: unknown[] }).appeared).toEqual([
        expect.objectContaining({ role: "dialog", name: "Saved" }),
      ]);

      // 4. Fill, press, hover, scroll, double_click, drag (preflight + move), mouse_*.
      const filled = parseJson(
        await server.handlers.fill!({ session, ref: nameRef, value: "Grace" }),
      );
      expect(filled, JSON.stringify(filled)).toMatchObject({ ok: true });

      const pressed = parseJson(
        await server.handlers.press!({ session, ref: nameRef, key: "Control+S" }),
      );
      expect(pressed, JSON.stringify(pressed)).toMatchObject({ ok: true });

      const hovered = parseJson(await server.handlers.hover!({ session, ref: saveRef }));
      expect(hovered, JSON.stringify(hovered)).toMatchObject({ ok: true });

      const scrolled = parseJson(await server.handlers.scroll!({ session, by: { x: 0, y: 120 } }));
      expect(scrolled, JSON.stringify(scrolled)).toMatchObject({ ok: true });

      const dbl = parseJson(
        await server.handlers.double_click!({ session, target: { coords: { x: 30, y: 40 } } }),
      );
      expect(dbl, JSON.stringify(dbl)).toMatchObject({ ok: true });

      const preDrag = parseJson(
        await server.handlers.drag!({
          session,
          from: { coords: { x: 20, y: 20 } },
          preflight: true,
        }),
      );
      expect(preDrag, JSON.stringify(preDrag)).toMatchObject({ ok: true });

      const dragged = parseJson(
        await server.handlers.drag!({
          session,
          from: { coords: { x: 20, y: 20 } },
          to: { coords: { x: 80, y: 40 } },
          steps: 2,
        }),
      );
      expect(dragged, JSON.stringify(dragged)).toMatchObject({ ok: true });

      const moved = parseJson(
        await server.handlers.mouse_move!({ session, coords: { x: 50, y: 50 } }),
      );
      expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true });
      const down = parseJson(await server.handlers.mouse_down!({ session }));
      expect(down, JSON.stringify(down)).toMatchObject({ ok: true });
      const up = parseJson(await server.handlers.mouse_up!({ session }));
      expect(up, JSON.stringify(up)).toMatchObject({ ok: true });

      // 5. Lifecycle + native_desktop_app confirm hook (never grantable via approve_actions).
      const launched = parseJson(
        await server.handlers.desktop_app_launch!({
          session,
          id: helper.state.secondaryIdentity,
        }),
      );
      expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true });

      const quit = parseJson(
        await server.handlers.desktop_app_quit!({
          session,
          id: helper.state.secondaryIdentity,
        }),
      );
      expect(quit, JSON.stringify(quit)).toMatchObject({ ok: true });

      const unlistedLaunch = parseJson(
        await server.handlers.desktop_app_launch!({
          session,
          id: helper.state.unlistedIdentity,
        }),
      );
      expect(unlistedLaunch, JSON.stringify(unlistedLaunch)).toMatchObject({ ok: false });
      expect(String(unlistedLaunch.error)).toMatch(/native_desktop_app|person|human/i);

      const highReachLaunch = parseJson(
        await server.handlers.desktop_app_launch!({
          session,
          id: helper.state.highReachIdentity,
        }),
      );
      expect(highReachLaunch, JSON.stringify(highReachLaunch)).toMatchObject({ ok: false });
      expect(String(highReachLaunch.error)).toMatch(/high-reach/i);

      // 6. Guard rail: Foreground fence (G5) redacts unlisted app, focus restores it.
      helper.state.frontmost = {
        pid: 5200,
        identity: helper.state.unlistedIdentity,
        focusedWindowId: "other",
      };
      helper.clearCalls();
      const notFront = parseJson(await server.handlers.click!({ session, ref: saveRef }));
      expect(notFront, JSON.stringify(notFront)).toMatchObject({ ok: false });
      expect(String(notFront.error)).toMatch(/^desktop-target-not-frontmost: /);
      expect(String(notFront.error)).not.toContain(helper.state.unlistedIdentity);
      expect(helper.calls.some((c) => c.method === "act" || c.method === "pointer")).toBe(false);

      const focused = parseJson(await server.handlers.desktop_window_focus!({ session }));
      expect(focused, JSON.stringify(focused)).toMatchObject({ ok: true });

      // 6b. Window lock (G5): the target app is frontmost but another of its
      // windows has the key focus (the person's window). Nothing is sent.
      helper.state.frontmost = {
        pid: 5100,
        identity: helper.state.primaryIdentity,
        focusedWindowId: "w-person",
      };
      helper.clearCalls();
      const otherWindow = parseJson(await server.handlers.press!({ session, key: "Meta+t" }));
      expect(otherWindow, JSON.stringify(otherWindow)).toMatchObject({ ok: false });
      expect(String(otherWindow.error)).toMatch(/^desktop-target-window-not-frontmost: /);
      expect(helper.calls.some((c) => ["act", "pointer", "keys", "text"].includes(c.method))).toBe(
        false,
      );
      helper.state.frontmost = {
        pid: 5100,
        identity: helper.state.primaryIdentity,
        focusedWindowId: "w1",
      };

      // 7. Guard rail: Hit-test fence (G7) refuses occluded points.
      helper.state.hit = { pid: 5200, windowId: "other" };
      helper.clearCalls();
      const occluded = parseJson(
        await server.handlers.click!({ session, coords: { x: 40, y: 40 } }),
      );
      expect(occluded, JSON.stringify(occluded)).toMatchObject({ ok: false });
      expect(String(occluded.error)).toMatch(/^desktop-point-not-in-target: /);
      expect(helper.calls.some((c) => c.method === "pointer")).toBe(false);
      helper.state.hit = { pid: 5100, windowId: "w1" };

      // 8. Guard rail: Human-first pause (G8) refuses while idle < 1500 ms.
      helper.state.idleMs = 400;
      helper.clearCalls();
      const humanActive = parseJson(await server.handlers.click!({ session, ref: saveRef }));
      expect(humanActive, JSON.stringify(humanActive)).toMatchObject({ ok: false });
      expect(String(humanActive.error)).toMatch(/^desktop-human-active: /);
      expect(helper.calls.some((c) => c.method === "act")).toBe(false);
      helper.state.idleMs = 60_000;

      // 9. Guard rail: Secure field refuses fill before setValue / text.
      helper.clearCalls();
      const secFill = parseJson(
        await server.handlers.fill!({ session, ref: pwdRef, value: "not-allowed" }),
      );
      expect(secFill, JSON.stringify(secFill)).toMatchObject({ ok: false });
      expect(String(secFill.error)).toMatch(/^desktop-secure-field: /);
      expect(helper.calls.some((c) => c.method === "setValue" || c.method === "text")).toBe(false);

      // 10. Guard rail: Registered <SECRET> alias refused BEFORE any helper call.
      const reg = parseJson(
        await server.handlers.register_secret!({
          session,
          name: "DESKTOP_SECRET",
          value: SECRET_VALUE,
        }),
      );
      expect(reg, JSON.stringify(reg)).toMatchObject({ ok: true });

      helper.clearCalls();
      const secretFillRaw = await server.handlers.fill!({
        session,
        ref: nameRef,
        value: "<DESKTOP_SECRET>",
      });
      const secretFillText = String((secretFillRaw.content[0] as { text?: string }).text ?? "");
      const secretFill = JSON.parse(secretFillText) as { ok?: boolean; error?: string };
      expect(secretFill, secretFillText).toMatchObject({ ok: false });
      expect(secretFill.error).toMatch(/^native-secret-unsupported:/);
      expect(secretFillText).not.toContain(SECRET_VALUE);
      expect(helper.calls).toHaveLength(0);

      // 11. Page sub-interface gates remain closed on desktop sessions.
      const actDiff = parseJson(
        await server.handlers.act_and_diff!({
          session,
          action: { tool: "click", args: { ref: saveRef } },
        }),
      );
      expect(actDiff, JSON.stringify(actDiff)).toMatchObject({ ok: false, engine: HOST_ENGINE });

      const fillForm = parseJson(
        await server.handlers.fill_form!({
          session,
          fields: [{ ref: nameRef, value: "Ada" }],
        }),
      );
      expect(fillForm, JSON.stringify(fillForm)).toMatchObject({ ok: false, engine: HOST_ENGINE });

      const watched = parseJson(await server.handlers.watch!({ session, durationMs: 250 }));
      expect(watched, JSON.stringify(watched)).toMatchObject({ ok: false, engine: HOST_ENGINE });

      const actSample = parseJson(
        await server.handlers.act_and_sample!({
          session,
          action: { tool: "click", args: { ref: saveRef } },
          metric: "scrollTop",
          durationMs: 250,
        }),
      );
      expect(actSample, JSON.stringify(actSample)).toMatchObject({
        ok: false,
        engine: HOST_ENGINE,
      });
    } finally {
      await server.shutdown().catch(() => undefined);
    }
  });

  it("enforces BROWX_DESKTOP_MAX_INPUTS rate limit per session", async () => {
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-desktop";
    process.env.BROWX_DESKTOP_APPS = helper.state.primaryIdentity;
    process.env.BROWX_DESKTOP_APP = helper.state.primaryIdentity;
    process.env.BROWX_DESKTOP_MAX_INPUTS = "2";

    const server = await createServer({ headless: true });
    const session = "desk-rate";
    try {
      const opened = parseJson(
        await server.handlers.open_session!({ session, engine: HOST_ENGINE }),
      );
      expect(opened.ok).toBe(true);

      expect(
        parseJson(await server.handlers.click!({ session, coords: { x: 30, y: 30 } })).ok,
      ).toBe(true);
      expect(
        parseJson(await server.handlers.click!({ session, coords: { x: 30, y: 30 } })).ok,
      ).toBe(true);

      helper.clearCalls();
      const third = parseJson(await server.handlers.click!({ session, coords: { x: 30, y: 30 } }));
      expect(third.ok).toBe(false);
      expect(String(third.error)).toMatch(/^desktop-rate-limit: /);
      expect(helper.calls.some((c) => c.method === "pointer")).toBe(false);
    } finally {
      await server.shutdown().catch(() => undefined);
      delete process.env.BROWX_DESKTOP_MAX_INPUTS;
    }
  });
});
