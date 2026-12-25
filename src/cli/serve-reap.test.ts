import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SESSION_IDLE_REAP_MS,
  MAX_REAP_INTERVAL_MS,
  MIN_REAP_INTERVAL_MS,
  SESSION_IDLE_REAP_ENV,
  reapIntervalMs,
  reapSetting,
  startIdleReaper,
  systemReapClock,
  type ReapClock,
} from "./serve-reap.js";
import { SessionRegistry, type SessionEntry } from "../session/registry.js";
import { PermissionPolicyState } from "../session/permission.js";
import { NotificationPolicyState } from "../session/notification.js";
import { FsPickerPolicyState } from "../session/fs-picker.js";
import { newVideoRecorderState } from "../page/video.js";

function fakeEntry(id: string, lastActivityAt: number): SessionEntry {
  return {
    id,
    mode: "incognito",
    session: { close: vi.fn(async () => undefined) } as never,
    permission: new PermissionPolicyState(),
    notification: new NotificationPolicyState(),
    fsPicker: new FsPickerPolicyState(),
    video: newVideoRecorderState(),
    openedAt: lastActivityAt,
    lastActivityAt,
  } as unknown as SessionEntry;
}

describe("reapSetting", () => {
  it("is off when unset or blank, and its default is 0", () => {
    expect(DEFAULT_SESSION_IDLE_REAP_MS).toBe(0);
    expect(reapSetting({})).toEqual({ on: false });
    expect(reapSetting({ [SESSION_IDLE_REAP_ENV]: "   " })).toEqual({ on: false });
  });

  it("disables automatic reaping when set to 0", () => {
    expect(reapSetting({ [SESSION_IDLE_REAP_ENV]: "0" })).toEqual({ on: false });
  });

  it("accepts a positive integer timeout in ms", () => {
    expect(reapSetting({ [SESSION_IDLE_REAP_ENV]: "60000" })).toEqual({
      on: true,
      idleMs: 60_000,
    });
  });

  it("stays off with a warning on invalid values", () => {
    for (const bad of ["-5", "abc", "12.5"]) {
      const r = reapSetting({ [SESSION_IDLE_REAP_ENV]: bad });
      expect(r.on).toBe(false);
      expect(r.warning).toContain(SESSION_IDLE_REAP_ENV);
    }
  });
});

describe("reapIntervalMs", () => {
  it("clamps the sweep cadence to [MIN_REAP_INTERVAL_MS, MAX_REAP_INTERVAL_MS]", () => {
    expect(reapIntervalMs(500)).toBe(MIN_REAP_INTERVAL_MS);
    expect(reapIntervalMs(20_000)).toBe(10_000);
    expect(reapIntervalMs(30 * 60_000)).toBe(MAX_REAP_INTERVAL_MS);
  });
});

describe("startIdleReaper", () => {
  function fakeClock(): { clock: ReapClock; tick: () => void; cancelled: () => boolean } {
    let cb: (() => void) | undefined;
    let cancelled = false;
    return {
      clock: {
        every: (_ms, fn) => {
          cb = fn;
          return () => {
            cancelled = true;
            cb = undefined;
          };
        },
      },
      tick: () => cb?.(),
      cancelled: () => cancelled,
    };
  }

  it("reaps idle sessions via SessionRegistry.closeMatching, respects inflightCount > 0, and logs each reaped id", async () => {
    const now = Date.now();
    const entries = new Map<string, SessionEntry>([
      ["stale-a", fakeEntry("stale-a", now - 60_000)],
      ["busy-b", fakeEntry("busy-b", now - 60_000)],
      ["fresh-c", fakeEntry("fresh-c", now)],
    ]);
    const tornDown: string[] = [];
    const registry = new SessionRegistry(
      async (id) => entries.get(id)!,
      async (e) => {
        tornDown.push(e.id);
      },
    );

    await registry.get("stale-a");
    await registry.get("busy-b");
    await registry.get("fresh-c");
    // Re-backdate after get() touched lastActivityAt.
    entries.get("stale-a")!.lastActivityAt = now - 60_000;
    entries.get("busy-b")!.lastActivityAt = now - 60_000;
    const leaveBusy = registry.trackCall("busy-b");
    entries.get("busy-b")!.lastActivityAt = now - 60_000;

    const { clock, cancelled } = fakeClock();
    const reapedIds: string[] = [];
    const reaper = startIdleReaper({
      idleMs: 10_000,
      reap: (idleMs) => registry.closeMatching({ idleMs }),
      onReaped: (id) => reapedIds.push(id),
      clock,
    });

    const first = await reaper.sweep();
    expect(first).toEqual(["stale-a"]);
    expect(reapedIds).toEqual(["stale-a"]);
    expect(tornDown).toEqual(["stale-a"]);
    expect(registry.has("stale-a")).toBe(false);
    expect(registry.has("busy-b")).toBe(true);
    expect(registry.has("fresh-c")).toBe(true);

    // Once the in-flight call finishes and busy-b goes idle, the next sweep reaps it.
    leaveBusy();
    entries.get("busy-b")!.lastActivityAt = Date.now() - 60_000;
    const second = await reaper.sweep();
    expect(second).toEqual(["busy-b"]);
    expect(reapedIds).toEqual(["stale-a", "busy-b"]);

    reaper.stop();
    expect(cancelled()).toBe(true);
    expect(await reaper.sweep()).toEqual([]);
  });

  it("skips overlapping sweeps when a prior teardown is still running", async () => {
    let release!: (ids: string[]) => void;
    const reap = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          release = resolve;
        }),
    );
    const { clock } = fakeClock();
    const reapedIds: string[] = [];
    const reaper = startIdleReaper({
      idleMs: 10_000,
      reap,
      onReaped: (id) => reapedIds.push(id),
      clock,
    });

    const p1 = reaper.sweep();
    const p2 = reaper.sweep();
    expect(await p2).toEqual([]);
    expect(reap).toHaveBeenCalledTimes(1);

    release(["s1"]);
    expect(await p1).toEqual(["s1"]);
    expect(reapedIds).toEqual(["s1"]);
    reaper.stop();
  });

  it("uses an unref()'d timer on the system clock", () => {
    const unref = vi.fn();
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    const setSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);
    try {
      const cancel = systemReapClock.every(5_000, () => undefined);
      expect(setSpy).toHaveBeenCalledWith(expect.any(Function), 5_000);
      expect(unref).toHaveBeenCalledTimes(1);
      cancel();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
