import { describe, it, expect } from "vitest";
import type { SessionEntry } from "../session/registry.js";
import type { ToolResponse } from "./host.js";
import { beginHumanPrompt } from "./human-hold.js";
import {
  HeldCalls,
  SESSION_BUSY,
  enterHeldCall,
  heldCallsFor,
  startWhenIdle,
  type HeldCallDeps,
} from "./human-hold-inflight.js";

function sessions(...ids: string[]): Map<string, SessionEntry> {
  return new Map(ids.map((id) => [id, { id } as SessionEntry]));
}

function deps(map: Map<string, SessionEntry>, calls = new HeldCalls()): HeldCallDeps {
  return { peek: (id) => map.get(id), list: () => [...map.values()], calls };
}

function error(res: ToolResponse): string {
  return String((JSON.parse((res.content[0] as { text: string }).text) as { error: string }).error);
}

describe("held calls in flight", () => {
  it("counts a held call until it leaves, once", () => {
    const d = deps(sessions("a"));
    const admitted = enterHeldCall("click", { session: "a" }, "action", d);
    expect("leave" in admitted).toBe(true);
    expect(d.calls.running("a")).toBe(1);
    expect(d.calls.running("b")).toBe(0);
    if ("leave" in admitted) {
      admitted.leave();
      admitted.leave();
    }
    expect(d.calls.running("a")).toBe(0);
  });

  it("refuses a held call while its session has a prompt, and counts nothing", () => {
    const map = sessions("a");
    const d = deps(map);
    const release = beginHumanPrompt(map.get("a")!, { kind: "acknowledge", ticket: "t" });
    const admitted = enterHeldCall("click", { session: "a" }, "action", d);
    expect("refused" in admitted && error(admitted.refused)).toMatch(/^human-prompt-pending:/);
    expect(d.calls.running("a")).toBe(0);
    release();
  });

  it("holds desktop input while a prompt is pending on any session", () => {
    const map = sessions("browser", "desktop");
    const d = deps(map);
    const release = beginHumanPrompt(map.get("browser")!, { kind: "input", ticket: "t" });
    const desktop = enterHeldCall(
      "desktop_window_focus",
      { session: "desktop" },
      "native-desktop",
      d,
    );
    expect("refused" in desktop && error(desktop.refused)).toMatch(/session "browser"/);
    if ("refused" in desktop) {
      const parsed = JSON.parse((desktop.refused.content[0] as { text: string }).text) as {
        refusalCode?: string;
      };
      expect(parsed.refusalCode).toBe("human-prompt-pending");
    }
    // A browser tool on the other session is not held by it.
    expect("leave" in enterHeldCall("click", { session: "desktop" }, "action", d)).toBe(true);
    release();
  });

  it("a running desktop call makes a prompt on any session wait", () => {
    const d = deps(sessions("browser", "desktop"));
    const admitted = enterHeldCall(
      "desktop_app_launch",
      { session: "desktop" },
      "native-desktop",
      d,
    );
    expect(d.calls.running("browser")).toBe(1);
    if ("leave" in admitted) admitted.leave();
    expect(d.calls.running("browser")).toBe(0);
  });

  it("keeps one count per server", () => {
    const one = {};
    expect(heldCallsFor(one)).toBe(heldCallsFor(one));
    expect(heldCallsFor(one)).not.toBe(heldCallsFor({}));
  });
});

describe("startWhenIdle", () => {
  it("starts at once when nothing is running", async () => {
    const calls = new HeldCalls();
    await expect(startWhenIdle(calls, "a", () => "go", { waitMs: 0 })).resolves.toEqual({
      started: "go",
    });
  });

  it("waits for a running call to finish, then starts", async () => {
    const calls = new HeldCalls();
    const leave = calls.enter("a");
    let started = false;
    const waiting = startWhenIdle(calls, "a", () => (started = true), { waitMs: 2_000 });
    await Promise.resolve();
    expect(started).toBe(false);
    leave();
    await expect(waiting).resolves.toEqual({ started: true });
  });

  it("refuses with session-busy when a call outlasts the wait, and never starts", async () => {
    const calls = new HeldCalls();
    const leave = calls.enter("a");
    let started = false;
    const r = await startWhenIdle(calls, "a", () => (started = true), { waitMs: 60 });
    expect("busy" in r && r.busy).toMatch(new RegExp(`^${SESSION_BUSY}:`));
    expect(started).toBe(false);
    leave();
  });

  it("a cancel during the wait ends it at once, and never starts", async () => {
    const calls = new HeldCalls();
    const leave = calls.enter("a");
    const cancel = new AbortController();
    let started = false;
    const t0 = Date.now();
    const waiting = startWhenIdle(calls, "a", () => (started = true), {
      waitMs: 2_000,
      signal: cancel.signal,
    });
    cancel.abort();
    const r = await waiting;
    expect("cancelled" in r && r.cancelled).toMatch(/^human-cancelled:/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(started).toBe(false);
    leave();
  });

  it("a call cancelled before it starts never starts, even when idle", async () => {
    const cancel = new AbortController();
    cancel.abort();
    let started = false;
    const r = await startWhenIdle(new HeldCalls(), "a", () => (started = true), {
      signal: cancel.signal,
    });
    expect(r).toHaveProperty("cancelled");
    expect(started).toBe(false);
  });

  it("treats non-finite waitMs safely instead of spinning forever", async () => {
    const calls = new HeldCalls();
    const leave = calls.enter("a");
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 20);
    const r = await startWhenIdle(calls, "a", () => "never", {
      waitMs: Number.NaN,
      signal: cancel.signal,
    });
    expect(r).toHaveProperty("cancelled");
    leave();
  });
});
