// `open_session` on `macos-app` for a high-reach app the operator listed, end to
// end through the real server, with a fake in-memory desktop helper and a fake
// operator channel. No helper binary, no operator socket and no browser.
//
// The prompt goes to the operator channel before the session exists. An
// approval opens the session and the desktop tools then reach their handlers
// with no Page, no profile and no browser bridge. A deny, a prompt nobody
// answers within 90 seconds (fake clock), a dropped connection and a closed
// channel each refuse with `desktop-app-needs-person` and say which it was.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopEngineKind } from "../../src/engine/index.js";
import type { DesktopLaunchDeps } from "../../src/engine/adapters/desktop/desktop-launch.js";
import { DesktopHelperClient } from "../../src/engine/adapters/desktop/desktop-client.js";
import {
  defaultDesktop,
  fakeHelper,
  node,
  type FakeDesktopHelper,
} from "../../src/engine/adapters/desktop/__fixtures__/fake-helper.js";
import type {
  OperatorAnswer,
  OperatorAsk,
  OperatorChannel,
} from "../../src/helper/operator-channel.js";
import { operatorTimedOut } from "../../src/helper/operator-protocol.js";
import { withStartTimeCapability, type CapabilityConfig } from "../../src/util/capabilities.js";

const ARC = "company.thebrowser.Browser";

// ---------- the fake operator channel ----------

type Mode = "approve" | "deny" | "never" | "drop" | "closed";

const operator = {
  mode: "approve" as Mode,
  up: true,
  asks: [] as OperatorAsk[],
};

const fakeChannel: OperatorChannel = {
  ask(req: OperatorAsk): Promise<OperatorAnswer> {
    operator.asks.push(req);
    // The real channel keeps a request across a drop and denies it at its
    // timeout, as it does one nobody answers.
    const unanswered = (): Promise<OperatorAnswer> =>
      new Promise<OperatorAnswer>((_resolve, reject) => {
        setTimeout(() => reject(new Error(operatorTimedOut(req.timeoutMs))), req.timeoutMs);
      });
    switch (operator.mode) {
      case "approve":
        // A grant rides along and must change nothing.
        return Promise.resolve({
          decision: "approve",
          grant: { scope: "workspace", ttlSeconds: 3600 },
        });
      case "deny":
        return Promise.resolve({ decision: "deny" });
      case "closed":
        return Promise.reject(new Error("operator-channel: the channel is closed"));
      case "drop":
        operator.up = false;
        return unanswered();
      default:
        return unanswered();
    }
  },
  connected: () => operator.up,
  close: () => undefined,
};

vi.mock("../../src/helper/operator-channel.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/helper/operator-channel.js")>();
  return {
    ...real,
    openServerOperatorChannel: (caps: CapabilityConfig) => ({
      operator: fakeChannel,
      caps: withStartTimeCapability(caps, "operator-channel"),
    }),
  };
});

// ---------- the fake helper, on a macOS host ----------

const helpers: FakeDesktopHelper[] = [];

function arcDesktop() {
  const window = node({
    role: "AXWindow",
    label: "Arc",
    rect: { x: 0, y: 0, width: 800, height: 600 },
    children: [
      node({
        role: "AXGroup",
        rect: { x: 0, y: 0, width: 800, height: 600 },
        children: [
          node({
            role: "AXButton",
            label: "New Tab",
            identifier: "btn-new-tab",
            rect: { x: 20, y: 20, width: 100, height: 30 },
          }),
          node({
            role: "AXTextField",
            label: "Address",
            identifier: "input-address",
            value: "",
            rect: { x: 20, y: 60, width: 400, height: 28 },
          }),
        ],
      }),
    ],
  });
  return defaultDesktop({
    hello: {
      protocol: defaultDesktop().hello.protocol,
      helperVersion: "0.0.0-fake",
      platform: "macos",
      osVersion: "fake",
      permissions: { accessibility: true, screenRecording: true },
      stopped: false,
    },
    apps: [{ identity: ARC, pid: 100, name: "Arc", frontmost: true }],
    windows: [
      {
        windowId: "w1",
        pid: 100,
        title: "Arc",
        frame: { x: 0, y: 0, width: 800, height: 600 },
        onScreen: true,
        focused: true,
        minimized: false,
        tree: window,
      },
    ],
    frontmost: { pid: 100, identity: ARC, focusedWindowId: "w1" },
  });
}

vi.mock("../../src/engine/adapters/desktop/desktop-connect.js", () => ({
  connectorFor: (_kind: DesktopEngineKind) => async () => {
    const made = fakeHelper(arcDesktop());
    helpers.push(made.helper);
    return new DesktopHelperClient(made.transport);
  },
}));

vi.mock("../../src/engine/adapters/desktop/desktop-launch.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/engine/adapters/desktop/desktop-launch.js")>();
  return {
    ...real,
    // Only the host OS is faked, so a Linux runner can open a macos-app
    // session. The connector and the operator channel are the server's own.
    launchDesktopSession: (
      kind: DesktopEngineKind,
      opts: Parameters<typeof real.launchDesktopSession>[1],
      deps: DesktopLaunchDeps = {},
    ) => real.launchDesktopSession(kind, opts, { ...deps, hostPlatform: "darwin" }),
  };
});

import { createServer } from "../../src/server.js";

type Booted = Awaited<ReturnType<typeof createServer>>;

function parse(res: { content: readonly unknown[] }): Record<string, unknown> {
  const first = res.content[0] as { text?: string } | undefined;
  return JSON.parse(String(first?.text ?? "{}")) as Record<string, unknown>;
}

function text(res: { content: readonly unknown[] }): string {
  return String((res.content[0] as { text?: string } | undefined)?.text ?? "");
}

let server: Booted;
let workspace: string;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_")) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-desktop-open-approval-"));
  process.env.BROWX_WORKSPACE = workspace;
  process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-desktop";
  process.env.BROWX_DESKTOP_APPS = ARC;
  process.env.BROWX_DESKTOP_APP = ARC;
  server = await createServer({ headless: true });
});

afterAll(async () => {
  await server?.shutdown().catch(() => undefined);
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_")) delete process.env[k];
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v !== undefined) process.env[k] = v;
  }
  rmSync(workspace, { recursive: true, force: true });
});

async function open(session: string): Promise<Record<string, unknown>> {
  return parse(await server.handlers.open_session!({ session, engine: "macos-app" }));
}

function expectNeedsPerson(res: Record<string, unknown>, reason: RegExp): void {
  expect(res.ok, JSON.stringify(res)).toBe(false);
  const all = JSON.stringify(res);
  expect(all).toContain("desktop-app-needs-person");
  expect(all).toMatch(reason);
}

describe("open_session on macos-app for a listed high-reach app", () => {
  it("asks the operator, and an approval opens a session the desktop tools can drive", async () => {
    operator.mode = "approve";
    operator.asks.length = 0;
    const session = "arc";
    const opened = await open(session);
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    expect(operator.asks).toHaveLength(1);
    expect(operator.asks[0]).toMatchObject({
      session,
      timeoutMs: 90_000,
      prompt: {
        kind: "approval",
        scope: "native_desktop_app",
        tool: "open_session",
        summary:
          `open_session "${ARC}" on this desktop ` +
          "(on the built-in high-reach list (browser), so every session open asks a person)",
        app: ARC,
        category: "browser",
      },
    });
    expect(operator.asks[0]?.prompt).not.toHaveProperty("grantable");

    const snap = text(await server.handlers.snapshot!({ session }));
    const buttonRef = /button "New Tab"[^\n]*\[ref=(e\d+)]/.exec(snap)?.[1];
    const addressRef = /textbox "Address"[^\n]*\[ref=(e\d+)]/.exec(snap)?.[1];
    expect(buttonRef, snap).toBeTruthy();
    expect(addressRef, snap).toBeTruthy();

    const results: Array<[string, Record<string, unknown>]> = [
      ["desktop_window_list", parse(await server.handlers.desktop_window_list!({ session }))],
      ["desktop_window_focus", parse(await server.handlers.desktop_window_focus!({ session }))],
      ["click", parse(await server.handlers.click!({ session, ref: buttonRef }))],
      [
        "fill",
        parse(await server.handlers.fill!({ session, ref: addressRef, value: "example.com" })),
      ],
      ["press", parse(await server.handlers.press!({ session, ref: addressRef, key: "Enter" }))],
      ["shortcut", parse(await server.handlers.shortcut!({ session, keys: "Meta+L" }))],
    ];
    for (const [tool, res] of results) {
      expect(res.ok, `${tool}: ${JSON.stringify(res)}`).toBe(true);
    }
    const shot = await server.handlers.screenshot!({ session });
    expect(
      shot.content.some((c) => c.type === "image"),
      JSON.stringify(shot).slice(0, 500),
    ).toBe(true);
    const methods = helpers.at(-1)!.methods();
    expect(methods).toEqual(expect.arrayContaining(["tree", "focusWindow", "captureWindow"]));

    // One approval covered one open: the grant on it was not kept.
    expect(parse(await server.handlers.close_session!({ session })).ok).toBe(true);
    operator.mode = "deny";
    expectNeedsPerson(await open("arc-again"), /the operator denied open_session/);
  });

  it("a deny refuses and opens nothing", async () => {
    operator.mode = "deny";
    const before = helpers.length;
    expectNeedsPerson(await open("arc-deny"), /the operator denied open_session on/);
    expect(helpers.length).toBe(before);
  });

  it("a prompt nobody answers refuses at 90 seconds", async () => {
    operator.mode = "never";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = open("arc-never");
      await vi.advanceTimersByTimeAsync(89_000);
      let settled = false;
      void pending.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expectNeedsPerson(await pending, /nobody answered the prompt .* within 90 seconds/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a dropped connection refuses and says it dropped", async () => {
    operator.mode = "drop";
    operator.up = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = open("arc-drop");
      await vi.advanceTimersByTimeAsync(90_000);
      expectNeedsPerson(await pending, /connection dropped/);
    } finally {
      vi.useRealTimers();
      operator.up = true;
    }
  });

  it("a closed channel refuses and says it is closed", async () => {
    operator.mode = "closed";
    expectNeedsPerson(await open("arc-closed"), /the operator channel is closed/);
  });

  it("desktop_app_launch in a session asks on the session's bridge, over the same channel", async () => {
    // The app is listed and high-reach, so a launch asks a person too.
    operator.mode = "approve";
    const session = "arc-launch";
    expect((await open(session)).ok).toBe(true);
    operator.asks.length = 0;
    const launched = parse(await server.handlers.desktop_app_launch!({ session, id: ARC }));
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    expect(operator.asks).toHaveLength(1);
    // The same trusted app and category as the open, so the app answering it
    // asks for owner authentication on a launch too.
    expect(operator.asks[0]).toMatchObject({
      session,
      timeoutMs: 90_000,
      prompt: {
        kind: "approval",
        scope: "native_desktop_app",
        tool: "desktop_app_launch",
        summary:
          `desktop_app_launch "${ARC}" on this desktop ` +
          "(on the built-in high-reach list (browser), so every launch asks a person)",
        app: ARC,
        category: "browser",
      },
    });
    expect(operator.asks[0]?.prompt).not.toHaveProperty("grantable");
    operator.mode = "deny";
    const refused = parse(await server.handlers.desktop_app_launch!({ session, id: ARC }));
    expect(refused.ok).toBe(false);
    // A quit of a listed app asks nobody.
    operator.asks.length = 0;
    const quit = parse(await server.handlers.desktop_app_quit!({ session, id: ARC }));
    expect(quit.ok, JSON.stringify(quit)).toBe(true);
    expect(operator.asks).toHaveLength(0);
    await server.handlers.close_session!({ session });
  });
});

describe("the built-in block list, end to end", () => {
  it("open_session and desktop_app_launch refuse a listed blocked app with no prompt", async () => {
    operator.mode = "approve";
    const SETTINGS = "com.apple.systempreferences";
    const before = { apps: process.env.BROWX_DESKTOP_APPS, app: process.env.BROWX_DESKTOP_APP };
    process.env.BROWX_DESKTOP_APPS = `${ARC},${SETTINGS}`;
    process.env.BROWX_DESKTOP_APP = SETTINGS;
    operator.asks.length = 0;
    const helpersBefore = helpers.length;
    try {
      const refused = await open("settings");
      expect(refused).toMatchObject({
        ok: false,
        code: "desktop-app-permabanned",
        detail: { identity: SETTINGS, list: "built-in", listed: true },
      });
      // The text names the app, never its identity.
      expect(String(refused.error)).toMatch(/System Settings/);
      expect(String(refused.error)).not.toContain(SETTINGS);
      expect(operator.asks).toHaveLength(0);
      expect(helpers.length).toBe(helpersBefore);

      process.env.BROWX_DESKTOP_APP = ARC;
      const session = "arc-settings";
      expect((await open(session)).ok).toBe(true);
      operator.asks.length = 0;
      const launched = parse(await server.handlers.desktop_app_launch!({ session, id: SETTINGS }));
      expect(launched).toMatchObject({
        ok: false,
        code: "desktop-app-permabanned",
        detail: { identity: SETTINGS },
      });
      expect(operator.asks).toHaveLength(0);
      await server.handlers.close_session!({ session });
    } finally {
      process.env.BROWX_DESKTOP_APPS = before.apps;
      process.env.BROWX_DESKTOP_APP = before.app;
    }
  });
});
