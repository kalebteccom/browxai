// The `native_desktop_app` confirm inside a session (`desktop_app_launch`) waits
// 90 seconds on the session bridge, refuses with the open's wording when nobody
// answers, and keeps no grant. Every other scope still waits 5 minutes. The
// bridge is real; the operator channel behind it is a fake that honours the
// request's timeout on a fake clock.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowxBridge } from "../helper/bridge.js";
import type { OperatorAnswer, OperatorAsk, OperatorChannel } from "../helper/operator-channel.js";
import { operatorTimedOut } from "../helper/operator-protocol.js";
import type { ConfirmHook } from "../util/capabilities.js";
import { resolveOriginPolicy } from "./origin.js";
import {
  ApprovalStore,
  confirmByobAction,
  confirmNativeDesktopApp,
  confirmNativeDeviceApp,
  confirmNavigation,
  type ConfirmContext,
} from "./confirm.js";

const APP = "company.thebrowser.Browser";
const WHY = "on the built-in high-reach list (browser), so every session open asks a person";

type Mode = "approve" | "deny" | "never" | "drop";

function fakeChannel(mode: Mode): OperatorChannel & { asks: OperatorAsk[] } {
  const asks: OperatorAsk[] = [];
  let up = true;
  return {
    asks,
    ask(req: OperatorAsk): Promise<OperatorAnswer> {
      asks.push(req);
      if (mode === "approve") {
        return Promise.resolve({
          decision: "approve",
          grant: { scope: "workspace", ttlSeconds: 3600 },
        });
      }
      if (mode === "deny") return Promise.resolve({ decision: "deny" });
      if (mode === "drop") up = false;
      return new Promise<OperatorAnswer>((_resolve, reject) => {
        setTimeout(() => reject(new Error(operatorTimedOut(req.timeoutMs))), req.timeoutMs);
      });
    },
    connected: () => up,
    close: () => undefined,
  };
}

function ctxWith(operator: OperatorChannel, over: Partial<ConfirmContext> = {}): ConfirmContext {
  const hooks: ReadonlySet<ConfirmHook> = new Set([
    "native_desktop_app",
    "native_device_app",
    "navigate_off_allowlist",
    "byob_action",
  ]);
  return {
    hooks,
    policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://ok.example" }),
    bridge: new BrowxBridge({ operator, sessionId: "arc" }),
    isByob: false,
    approvals: new ApprovalStore(),
    sessionId: "arc",
    ...over,
  };
}

const launch = (ctx: ConfirmContext) =>
  confirmNativeDesktopApp("desktop_app_launch", APP, WHY, ctx);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("native_desktop_app inside a session", () => {
  it("asks with a 90 second wait", async () => {
    const op = fakeChannel("approve");
    await launch(ctxWith(op));
    expect(op.asks).toHaveLength(1);
    expect(op.asks[0]).toMatchObject({
      session: "arc",
      timeoutMs: 90_000,
      prompt: { scope: "native_desktop_app", tool: "desktop_app_launch" },
    });
    expect(op.asks[0]?.prompt).not.toHaveProperty("grantable");
  });

  it("refuses at 90 seconds with no answer, naming the timeout and the retry", async () => {
    const pending = launch(ctxWith(fakeChannel("never")));
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(89_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({
      ok: false,
      reason:
        `native_desktop_app: nobody answered the prompt for desktop_app_launch on "${APP}" ` +
        "within 90 seconds, so desktop_app_launch did not run. Ask the operator to watch for " +
        "the prompt, then call again.",
      asked: true,
    });
  });

  it("says the connection dropped when the channel is down at the end of the wait", async () => {
    const pending = launch(ctxWith(fakeChannel("drop")));
    await vi.advanceTimersByTimeAsync(90_000);
    const decision = await pending;
    expect(decision.ok).toBe(false);
    expect(decision.reason).toBe(
      "native_desktop_app: the operator channel's connection dropped and was not back when " +
        `the 90 second wait ended, so nobody approved desktop_app_launch on "${APP}" and ` +
        "desktop_app_launch did not run. Ask the operator to check the daemon on the channel, " +
        "then call again.",
    );
  });

  it("an approval proceeds as before, and its grant is not kept", async () => {
    const ctx = ctxWith(fakeChannel("approve"));
    expect(await launch(ctx)).toEqual({ ok: true, reason: "human-approved", asked: true });
    expect(ctx.approvals!.list()).toEqual([]);
  });

  it("a deny refuses as before", async () => {
    expect(await launch(ctxWith(fakeChannel("deny")))).toEqual({
      ok: false,
      reason: "human-declined",
      asked: true,
    });
  });
});

describe("every other scope keeps the 5 minute wait", () => {
  it.each<[string, (ctx: ConfirmContext) => Promise<unknown>, Partial<ConfirmContext>]>([
    ["native_device_app", (ctx) => confirmNativeDeviceApp("app_launch", "com.x", "off", ctx), {}],
    ["navigate_off_allowlist", (ctx) => confirmNavigation("https://off.example/", ctx), {}],
    ["byob_action", (ctx) => confirmByobAction("click", ctx), { isByob: true }],
  ])("%s", async (_scope, run, over) => {
    const op = fakeChannel("never");
    const pending = run(ctxWith(op, over));
    await vi.advanceTimersByTimeAsync(90_000);
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(op.asks[0]?.timeoutMs).toBe(300_000);
    await vi.advanceTimersByTimeAsync(210_000);
    const decision = (await pending) as { ok: boolean; reason: string };
    expect(decision.ok).toBe(false);
    expect(decision.reason).toMatch(/^confirm prompt timed out or failed/);
  });
});
