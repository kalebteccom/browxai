// The re-apply path keeps one CDP session per page: a page that navigates (or
// calls `pushState`) in a loop while an override is active no longer opens a
// session per navigation.

import { describe, it, expect, vi } from "vitest";
import { EmulationRegistry } from "./emulation.js";
import { ClockRegistry } from "./clock.js";
import { ReapplySessions } from "./reapply-session.js";

function fakeSession(failSends = false) {
  return {
    send: vi.fn(async () => {
      if (failSends) throw new Error("Target closed");
      return {};
    }),
    detach: vi.fn(async () => undefined),
  };
}

function fakePage(sessions: Array<ReturnType<typeof fakeSession>>) {
  const handlers: Record<string, Array<(arg: unknown) => unknown>> = {};
  const opened = vi.fn(async () => sessions.shift() ?? fakeSession());
  const page = {
    on: (event: string, h: (arg: unknown) => unknown) => {
      (handlers[event] ??= []).push(h);
    },
    context: () => ({ newCDPSession: opened }),
    emit: async (event: string, arg?: unknown) => {
      for (const h of handlers[event] ?? []) await h(arg);
    },
  };
  return { page, opened };
}

const mainFrame = { parentFrame: () => null };

describe("re-apply CDP session reuse", () => {
  it("emulation opens one session for many navigations while an override is active", async () => {
    const s = fakeSession();
    const { page, opened } = fakePage([s]);
    const reg = new EmulationRegistry();
    const tool = fakeSession();
    await reg.applyNetwork(tool as never, page as never, { latencyMs: 100 });
    await reg.applyCpu(tool as never, page as never, { throttleRate: 4 });
    for (let i = 0; i < 50; i++) await page.emit("framenavigated", mainFrame);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledTimes(100);
  });

  it("clock opens one session for many navigations while frozen", async () => {
    const s = fakeSession();
    const { page, opened } = fakePage([s]);
    const reg = new ClockRegistry();
    await reg.apply(fakeSession() as never, page as never, {
      mode: "freeze",
      atIso: "2026-01-01T00:00:00Z",
    });
    for (let i = 0; i < 50; i++) await page.emit("framenavigated", mainFrame);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(s.send).toHaveBeenCalledTimes(50);
  });

  it("replaces a session whose send fails, once, and detaches the stale one", async () => {
    const stale = fakeSession(true);
    const fresh = fakeSession();
    const { page, opened } = fakePage([stale, fresh]);
    const reapply = new ReapplySessions();
    const send = vi.fn(async (cdp: { send: (m: string) => Promise<unknown> }) => {
      await cdp.send("Emulation.setCPUThrottlingRate");
    });
    await reapply.run(page as never, send as never);
    expect(opened).toHaveBeenCalledTimes(2);
    expect(stale.detach).toHaveBeenCalledTimes(1);
    expect(fresh.send).toHaveBeenCalledTimes(1);
    await reapply.run(page as never, send as never);
    expect(opened).toHaveBeenCalledTimes(2);
    expect(fresh.send).toHaveBeenCalledTimes(2);
  });

  it("detaches the session when the page closes", async () => {
    const s = fakeSession();
    const { page } = fakePage([s]);
    const reapply = new ReapplySessions();
    await reapply.run(page as never, async () => undefined);
    await page.emit("close");
    await vi.waitFor(() => expect(s.detach).toHaveBeenCalledTimes(1));
  });

  it("does not keep a failed open: the next navigation tries again", async () => {
    const s = fakeSession();
    const handlers: Record<string, Array<(arg: unknown) => unknown>> = {};
    let calls = 0;
    const page = {
      on: (event: string, h: (arg: unknown) => unknown) => {
        (handlers[event] ??= []).push(h);
      },
      context: () => ({
        newCDPSession: async () => {
          calls++;
          if (calls === 1) throw new Error("Target closed");
          return s;
        },
      }),
    };
    const reapply = new ReapplySessions();
    const send = vi.fn(async () => undefined);
    await reapply.run(page as never, send);
    expect(send).not.toHaveBeenCalled();
    await reapply.run(page as never, send);
    expect(calls).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a clock release and an emulation reset reach the re-apply session too", async () => {
    const s = fakeSession();
    const { page } = fakePage([s]);
    const clock = new ClockRegistry();
    const tool = fakeSession();
    await clock.apply(tool as never, page as never, {
      mode: "freeze",
      atIso: "2026-01-01T00:00:00Z",
    });
    await page.emit("framenavigated", mainFrame);
    await clock.apply(tool as never, page as never, { mode: "release" });
    const policies = s.send.mock.calls.map((c) => (c as unknown[])[1]);
    expect(policies.at(-1)).toEqual({ policy: "advance" });

    const s2 = fakeSession();
    const { page: page2 } = fakePage([s2]);
    const emulation = new EmulationRegistry();
    await emulation.applyNetwork(tool as never, page2 as never, { offline: true });
    await page2.emit("framenavigated", mainFrame);
    await emulation.applyNetwork(tool as never, page2 as never, {});
    const last = s2.send.mock.calls.at(-1) as unknown[];
    expect(last[0]).toBe("Network.emulateNetworkConditions");
    expect((last[1] as { offline: boolean }).offline).toBe(false);
  });
});
