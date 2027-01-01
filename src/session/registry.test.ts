import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { DeadlineError } from "../util/deadline.js";
import "../engine/register-engines.js";
import { engineStartTimeoutMs } from "../engine/registry.js";
import { finalizeIncognitoSession, finalizeManagedSession } from "./launch-options.js";
import {
  SESSION_START_TIMEOUT_MS,
  SessionRegistry,
  SessionDeadError,
  DEFAULT_SESSION_ID,
  type SessionEntry,
} from "./registry.js";
import { WedgeTracker } from "./wedge.js";
import { SessionMetrics } from "./metrics.js";
import { DialogPolicyState } from "./dialog.js";
import { PermissionPolicyState } from "./permission.js";
import { NotificationPolicyState } from "./notification.js";
import { FsPickerPolicyState } from "./fs-picker.js";
import { newEmulationState } from "./emulation.js";
import { DeviceEmulationState as WebDeviceEmulationState } from "./device-emu.js";
import { newHarRecorderState } from "../page/har.js";
import { newVideoRecorderState } from "../page/video.js";

// Fake entry — only the registry's own bookkeeping is under test here; the
// browser wiring is exercised by integration, not unit, tests.
function fakeEntry(id: string): SessionEntry {
  return {
    id,
    mode: "persistent",

    session: { close: vi.fn(async () => undefined) } as any,

    refs: { __tag: `refs-${id}` } as any,

    snapshotSubstrate: {} as any,

    networkSubstrate: {} as any,

    frames: {} as any,

    console: {} as any,

    network: {} as any,

    ws: {} as any,

    bridge: { detach: vi.fn(async () => undefined) } as any,

    recorder: {} as any,

    replay: {} as any,

    feedback: {} as any,

    clipboard: {} as any,

    wsInteractive: {} as any,

    workers: { dispose: () => undefined } as any,

    regions: {} as any,

    emulation: {} as any,

    clock: {} as any,

    seededRandom: {} as any,
    perf: {} as any,

    coverage: {} as any,
    wedge: new WedgeTracker(),
    metrics: new SessionMetrics(),
    dialog: new DialogPolicyState(),
    permission: new PermissionPolicyState(),
    notification: new NotificationPolicyState(),
    fsPicker: new FsPickerPolicyState(),
    deviceEmulation: newEmulationState(),
    webDeviceEmulation: new WebDeviceEmulationState(false),
    har: newHarRecorderState(),
    video: newVideoRecorderState(),

    secrets: {} as any,
    extensions: { loaded: [] },

    downloads: {} as any,

    artifacts: {} as any,
    openedAt: Date.now(),
    lastActivityAt: Date.now(),
  };
}

describe("SessionRegistry", () => {
  it("lazily creates the default entry on first get()", async () => {
    const factory = vi.fn(async (id: string) => fakeEntry(id));
    const reg = new SessionRegistry(factory, async () => undefined);
    expect(reg.has(DEFAULT_SESSION_ID)).toBe(false);
    const e = await reg.get();
    expect(e.id).toBe("default");
    expect(reg.has("default")).toBe(true);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("concurrent first-calls for the same id share one factory invocation", async () => {
    let resolve!: (e: SessionEntry) => void;
    const factory = vi.fn(
      () =>
        new Promise<SessionEntry>((r) => {
          resolve = r;
        }),
    );
    const reg = new SessionRegistry(factory, async () => undefined);
    const p1 = reg.get("x");
    const p2 = reg.get("x");
    resolve(fakeEntry("x"));
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toBe(e2);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("refuses a spec while the same id is being created", async () => {
    let resolve!: (e: SessionEntry) => void;
    const factory = vi.fn(
      () =>
        new Promise<SessionEntry>((r) => {
          resolve = r;
        }),
    );
    const reg = new SessionRegistry(factory, async () => undefined);
    const first = reg.get("x");
    const second = reg.get("x", { mode: "incognito" });
    second.catch(() => undefined);
    resolve(fakeEntry("x"));
    await expect(second).rejects.toThrow(/^session-opening: /);
    expect((await first).id).toBe("x");
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("a spec with no option set shares the creation in flight", async () => {
    let resolve!: (e: SessionEntry) => void;
    const factory = vi.fn(() => new Promise<SessionEntry>((r) => (resolve = r)));
    const reg = new SessionRegistry(factory, async () => undefined);
    const first = reg.get("x");
    const second = reg.get("x", { mode: undefined, hars: undefined });
    resolve(fakeEntry("x"));
    expect(await second).toBe(await first);
  });

  it("a failed creation does not poison the id — next get() retries", async () => {
    let attempt = 0;
    const factory = vi.fn(async (id: string) => {
      attempt++;
      if (attempt === 1) throw new Error("launch failed");
      return fakeEntry(id);
    });
    const reg = new SessionRegistry(factory, async () => undefined);
    await expect(reg.get("flaky")).rejects.toThrow("launch failed");
    const e = await reg.get("flaky"); // retry succeeds
    expect(e.id).toBe("flaky");
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("close() tears down + removes; returns false when not open", async () => {
    const teardown = vi.fn(async () => undefined);
    const reg = new SessionRegistry(async (id) => fakeEntry(id), teardown);
    expect(await reg.close("ghost")).toBe(false);
    const e = await reg.get("real");
    expect(await reg.close("real")).toBe(true);
    expect(teardown).toHaveBeenCalledWith(e);
    expect(reg.has("real")).toBe(false);
  });

  it("closeMatching({ prefix }) tears down only id-prefixed sessions", async () => {
    const teardown = vi.fn(async () => undefined);
    const reg = new SessionRegistry(async (id) => fakeEntry(id), teardown);
    await reg.get("agentA-host");
    await reg.get("agentA-fan1");
    await reg.get("agentB-host");
    const closed = await reg.closeMatching({ prefix: "agentA-" });
    expect(closed.sort()).toEqual(["agentA-fan1", "agentA-host"]);
    expect(reg.list().map((e) => e.id)).toEqual(["agentB-host"]);
    expect(teardown).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: "closeMatching({ idleMs }) reaps only stale sessions; get() touches activity",
      ids: ["stale", "fresh"],
      touch: "fresh",
      filter: { idleMs: 60_000 },
      closed: ["stale"],
      survivor: "fresh",
    },
    {
      label: "closeMatching ANDs prefix + idleMs",
      ids: ["a-1", "b-1"],
      touch: undefined,
      filter: { prefix: "a-", idleMs: 60_000 },
      closed: ["a-1"],
      survivor: "b-1",
    },
  ])("$label", async ({ ids, touch, filter, closed, survivor }) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-05-19T10:00:00Z"));
      const reg = new SessionRegistry(
        async (id) => fakeEntry(id),
        async () => undefined,
      );
      for (const id of ids) await reg.get(id);
      vi.setSystemTime(new Date("2026-05-19T10:10:00Z"));
      if (touch) await reg.get(touch); // resets lastActivityAt to now
      expect(await reg.closeMatching(filter)).toEqual(closed);
      expect(reg.peek(survivor)?.id).toBe(survivor);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closeAll() tears every session down at once, so a wedged one delays none", async () => {
    let release!: () => void;
    const wedged = new Promise<void>((r) => (release = r));
    const started: string[] = [];
    const reg = new SessionRegistry(
      async (id) => fakeEntry(id),
      async (e) => {
        started.push(e.id);
        if (e.id === "wedged") await wedged;
        if (e.id === "failing") throw new Error("close failed");
      },
    );
    for (const id of ["wedged", "failing", "last"]) await reg.get(id);
    let done = false;
    const all = reg.closeAll().then(() => (done = true));
    await new Promise((r) => setImmediate(r));
    expect(started).toEqual(["wedged", "failing", "last"]);
    expect(done).toBe(false);
    release();
    await all;
    expect(reg.list()).toEqual([]);
  });

  it("closeAll() waits for a close that is already running", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const teardown = vi.fn(() => held);
    const reg = new SessionRegistry(async (id) => fakeEntry(id), teardown);
    await reg.get("s");
    const closing = reg.close("s");
    let done = false;
    const all = reg.closeAll().then(() => (done = true));
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    release();
    await Promise.all([closing, all]);
    expect(teardown).toHaveBeenCalledTimes(1);
  });

  it("a reopen waits for the teardown of the same name, and other names do not", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const steps: string[] = [];
    const reg = new SessionRegistry(
      async (id) => {
        steps.push(`open ${id}`);
        return fakeEntry(id);
      },
      async (e) => {
        await held;
        steps.push(`closed ${e.id}`);
      },
    );
    const first = await reg.get("s");
    const closing = reg.close("s");
    const reopened = reg.get("s");
    await reg.get("other");
    expect(steps).toEqual(["open s", "open other"]);
    release();
    await closing;
    expect(await reopened).not.toBe(first);
    expect(steps).toEqual(["open s", "open other", "closed s", "open s"]);
  });

  it("a reopen goes ahead after a teardown that failed", async () => {
    const reg = new SessionRegistry(
      async (id) => fakeEntry(id),
      async () => {
        throw new Error("close failed");
      },
    );
    await reg.get("s");
    const closing = reg.close("s");
    const reopened = reg.get("s");
    await expect(closing).rejects.toThrow("close failed");
    expect((await reopened).id).toBe("s");
  });

  it("closing a name whose reopen still waits opens nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const factory = vi.fn(async (id: string) => fakeEntry(id));
    const reg = new SessionRegistry(factory, () => held);
    await reg.get("s");
    const closing = reg.close("s");
    const reopened = expect(reg.get("s")).rejects.toThrow(/^session-closed-during-start/);
    const second = reg.close("s");
    release();
    await Promise.all([closing, second, reopened]);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("opens no session once closeAll() has run", async () => {
    const factory = vi.fn(async (id: string) => fakeEntry(id));
    const reg = new SessionRegistry(factory, async () => undefined);
    await reg.closeAll();
    await expect(reg.get("late")).rejects.toThrow(/^server-stopping/);
    expect(factory).not.toHaveBeenCalled();
  });

  it("passes the OpenSpec through to the factory on creation only", async () => {
    const factory = vi.fn(async (id: string) => fakeEntry(id));
    const reg = new SessionRegistry(factory, async () => undefined);
    await reg.get("s", { mode: "incognito", profile: "p1" });
    expect(factory).toHaveBeenCalledWith("s", { mode: "incognito", profile: "p1" });
    // A second get() with a *different* spec must NOT re-create or re-spec.
    await reg.get("s", { mode: "persistent" });
    expect(factory).toHaveBeenCalledTimes(1);
  });

  describe("ask-human memory across close", () => {
    const withPolicies = (
      id: string,
      p: { perm?: string; notif?: string; pick?: string },
    ): SessionEntry => {
      const e = fakeEntry(id);
      e.permission = new PermissionPolicyState({ mode: (p.perm ?? "raise") as "raise" });
      e.notification = new NotificationPolicyState({ mode: (p.notif ?? "allow") as "allow" });
      e.fsPicker = new FsPickerPolicyState({ mode: (p.pick ?? "raise") as "raise" });
      return e;
    };

    it("records the ask-human policies a name held at close, and only those", async () => {
      const reg = new SessionRegistry(
        async (id) => withPolicies(id, { perm: "ask-human", notif: "allow" }),
        async () => undefined,
      );
      await reg.get("s");
      expect(reg.heldAskHuman("s")).toBeUndefined();
      await reg.close("s");
      expect(reg.heldAskHuman("s")).toEqual({ permission: { mode: "ask-human" } });
    });

    it("catches an ask-human per-key override under a different top-level mode", async () => {
      const reg = new SessionRegistry(
        async (id) => {
          const e = withPolicies(id, {});
          e.fsPicker = new FsPickerPolicyState({
            mode: "allow",
            perAPI: { showSaveFilePicker: "ask-human" },
          });
          return e;
        },
        async () => undefined,
      );
      await reg.get("s");
      await reg.closeMatching({ all: true });
      expect(reg.heldAskHuman("s")?.fsPicker?.perAPI?.showSaveFilePicker).toBe("ask-human");
    });

    it("a reopen inherits a policy the spec leaves out and keeps one it names", async () => {
      const factory = vi.fn(async (id: string) => withPolicies(id, { perm: "ask-human" }));
      const reg = new SessionRegistry(factory, async () => undefined);
      await reg.get("s");
      await reg.close("s");
      await reg.get("s", { notificationPolicy: { mode: "deny" } });
      expect(factory).toHaveBeenLastCalledWith("s", {
        permissionPolicy: { mode: "ask-human" },
        notificationPolicy: { mode: "deny" },
        fsPickerPolicy: undefined,
      });
    });

    it("a name that never held ask-human gets its spec untouched", async () => {
      const factory = vi.fn(async (id: string) => withPolicies(id, { perm: "allow" }));
      const reg = new SessionRegistry(factory, async () => undefined);
      await reg.get("s", { permissionPolicy: { mode: "allow" } });
      await reg.close("s");
      expect(reg.heldAskHuman("s")).toBeUndefined();
      await reg.get("s", { permissionPolicy: { mode: "allow" } });
      expect(factory).toHaveBeenLastCalledWith("s", { permissionPolicy: { mode: "allow" } });
    });

    it("records the profile directory, and finds the hold by it under another name", async () => {
      const reg = new SessionRegistry(
        async (id) => {
          const e = withPolicies(id, { perm: "ask-human" });
          e.session = {
            close: vi.fn(async () => undefined),
            profileDir: `/ws/profiles/${id}`,
          } as any;
          return e;
        },
        async () => undefined,
      );
      await reg.get("held");
      await reg.close("held");
      expect(reg.heldAskHuman("held")?.profileDir).toBe("/ws/profiles/held");
      expect(reg.heldOnProfile("/ws/profiles/held")?.permission).toEqual({ mode: "ask-human" });
      expect(reg.heldOnProfile("/ws/profiles/other")).toBeUndefined();
    });

    it("a hold moved off ask-human before close is released", async () => {
      const reg = new SessionRegistry(
        async (id) => withPolicies(id, { perm: "ask-human" }),
        async () => undefined,
      );
      const e = await reg.get("s");
      e.permission.set({ mode: "allow" });
      await reg.close("s");
      expect(reg.heldAskHuman("s")).toBeUndefined();
    });
  });

  describe("dead session detection and recovery", () => {
    it("marks an entry dead when session.onDead fires and throws SessionDeadError on get()", async () => {
      let fireDead!: (reason: string) => void;
      const reg = new SessionRegistry(
        async (id) => {
          const e = fakeEntry(id);
          e.session = {
            close: vi.fn(async () => undefined),
            onDead: (fn: (reason: string) => void) => {
              fireDead = fn;
              return () => undefined;
            },
          } as any;
          return e;
        },
        async () => undefined,
      );
      const e = await reg.get("zombie");
      fireDead("browser disconnected");
      expect(e.dead?.reason).toBe("browser disconnected");
      await expect(reg.get("zombie")).rejects.toThrow(SessionDeadError);
      const err = await reg.get("zombie").catch((x: unknown) => x);
      expect(err).toBeInstanceOf(SessionDeadError);
      expect((err as SessionDeadError).code).toBe("session-dead");
      expect((err as SessionDeadError).hint).toContain("close_session");
      expect((err as SessionDeadError).hint).toContain("open_session");

      // Closing the dead entry allows a fresh open.
      expect(await reg.close("zombie")).toBe(true);
      const fresh = await reg.get("zombie");
      expect(fresh).not.toBe(e);
      expect(fresh.dead).toBeUndefined();
    });

    it("excludes dead entries from live open session counts used for daemon drain", async () => {
      let fireDead!: (reason: string) => void;
      const reg = new SessionRegistry(
        async (id) => {
          const e = fakeEntry(id);
          e.session = {
            close: vi.fn(async () => undefined),
            onDead: (fn: (reason: string) => void) => {
              fireDead = fn;
              return () => undefined;
            },
          } as any;
          return e;
        },
        async () => undefined,
      );
      await reg.get("s1");
      expect(reg.list().filter((e) => !e.dead).length).toBe(1);
      fireDead("browser disconnected");
      expect(reg.list().filter((e) => !e.dead).length).toBe(0);
    });

    it.each([
      {
        mode: "managed" as const,
        signal: "context-close" as const,
        expectedReason: "browser context closed",
      },
      {
        mode: "incognito" as const,
        signal: "browser-disconnect" as const,
        expectedReason: "browser disconnected",
      },
    ])(
      "marks $mode session dead when closing last tab triggers $signal and rejects get() with SessionDeadError",
      async ({ mode, signal, expectedReason }) => {
        let closeLastTab!: () => Promise<void>;
        const reg = new SessionRegistry(
          async (id) => {
            const browser = Object.assign(new EventEmitter(), {
              close: vi.fn(async () => undefined),
            });
            const tabs: EventEmitter[] = [];
            const context = Object.assign(new EventEmitter(), {
              close: vi.fn(async () => undefined),
              browser: () => browser,
              pages: () => [...tabs],
            });
            const page = new EventEmitter();
            tabs.push(page);
            closeLastTab = async () => {
              tabs.length = 0;
              page.emit("close");
              if (signal === "context-close") context.emit("close");
              else browser.emit("disconnected");
            };
            const e = fakeEntry(id);
            e.session =
              mode === "managed"
                ? await finalizeManagedSession("chromium", {}, "/tmp/profile", {
                    context: context as unknown as BrowserContext,
                    page: page as unknown as Page,
                  })
                : finalizeIncognitoSession("chromium", {
                    browser: browser as unknown as Browser,
                    context: context as unknown as BrowserContext,
                    page: page as unknown as Page,
                  });
            return e;
          },
          async (e) => {
            await e.session.close();
          },
        );

        const first = await reg.get("last-tab");
        expect(first.dead).toBeUndefined();

        await closeLastTab();
        expect(first.dead?.reason).toBe(expectedReason);
        await expect(reg.get("last-tab")).rejects.toThrow(SessionDeadError);
        expect(reg.list().filter((e) => !e.dead)).toHaveLength(0);

        // Replacing the dead session cleanly opens a fresh live entry.
        expect(await reg.close("last-tab")).toBe(true);
        const replacement = await reg.get("last-tab");
        expect(replacement).not.toBe(first);
        expect(replacement.dead).toBeUndefined();
      },
    );
  });

  describe("bounded session start and close deadlines", () => {
    it("fails a hung factory within startTimeoutMs and tears down any late result", async () => {
      let resolveLate!: (e: SessionEntry) => void;
      const teardown = vi.fn(async () => undefined);
      const reg = new SessionRegistry(
        () =>
          new Promise<SessionEntry>((r) => {
            resolveLate = r;
          }),
        teardown,
        { startTimeoutMs: 30, closeInflightMs: 30 },
      );
      await expect(reg.get("hung")).rejects.toThrow(DeadlineError);
      expect(reg.has("hung")).toBe(false);

      const lateEntry = fakeEntry("hung");
      resolveLate(lateEntry);
      await vi.waitFor(() => expect(teardown).toHaveBeenCalledWith(lateEntry));
    });

    it("close() returns in bounded time on a hung start and tears down any late entry", async () => {
      let resolveLate!: (e: SessionEntry) => void;
      const teardown = vi.fn(async () => undefined);
      const reg = new SessionRegistry(
        () =>
          new Promise<SessionEntry>((r) => {
            resolveLate = r;
          }),
        teardown,
        { startTimeoutMs: 5_000, closeInflightMs: 30 },
      );
      const pendingOpen = reg.get("wedged-start").catch(() => "aborted");
      await new Promise((r) => setTimeout(r, 5));
      expect(await reg.close("wedged-start")).toBe(true);

      const lateEntry = fakeEntry("wedged-start");
      resolveLate(lateEntry);
      await pendingOpen;
      await vi.waitFor(() => expect(teardown).toHaveBeenCalledWith(lateEntry));
    });

    it("closeAll() returns in bounded time even when a start is hung", async () => {
      const reg = new SessionRegistry(
        () => new Promise<SessionEntry>(() => undefined),
        async () => undefined,
        { startTimeoutMs: 5_000, closeInflightMs: 30 },
      );
      const pendingOpen = reg.get("hung-all").catch(() => undefined);
      await new Promise((r) => setTimeout(r, 5));
      await reg.closeAll();
      void pendingOpen;
      expect(reg.list()).toEqual([]);
    });

    it("closeAll() abandons hung starts so a late rejection releases its profile claim", async () => {
      let rejectLate!: (err: Error) => void;
      const reg = new SessionRegistry(
        (id) => {
          reg.profiles.claim("/ws/profile-all", id);
          return new Promise<SessionEntry>((_r, rej) => {
            rejectLate = rej;
          });
        },
        async () => undefined,
        { startTimeoutMs: 5_000, closeInflightMs: 25 },
      );
      const pendingOpen = reg.get("hung-profile").catch(() => "aborted");
      await new Promise((r) => setTimeout(r, 5));
      await reg.closeAll();
      expect(reg.profiles.list()).toEqual([
        { id: "hung-profile", session: { profileDir: "/ws/profile-all" } },
      ]);
      rejectLate(new Error("late launch failure"));
      await pendingOpen;
      await vi.waitFor(() => expect(reg.profiles.list()).toEqual([]));
    });

    it("keeps profile claim held across abandoned close() and start timeout until late teardown finishes", async () => {
      let resolveLate!: (e: SessionEntry) => void;
      let releaseTeardown!: () => void;
      const teardownGate = new Promise<void>((r) => {
        releaseTeardown = r;
      });
      const events: string[] = [];
      let attempt = 0;
      const reg = new SessionRegistry(
        (id) => {
          attempt += 1;
          events.push(`start-${attempt}`);
          if (attempt === 1) {
            reg.profiles.claim("/ws/profile", id);
            return new Promise<SessionEntry>((r) => {
              resolveLate = r;
            });
          }
          reg.profiles.claim("/ws/profile", id);
          return Promise.resolve(fakeEntry(id));
        },
        async () => {
          events.push("teardown-start");
          await teardownGate;
          events.push("teardown-end");
        },
        { startTimeoutMs: 5_000, closeInflightMs: 25 },
      );

      const pendingOpen = reg.get("s1").catch(() => "aborted");
      await new Promise((r) => setTimeout(r, 5));
      expect(await reg.close("s1")).toBe(true);
      // Profile claim must still be held while the abandoned launch is in flight.
      expect(reg.profiles.list()).toEqual([{ id: "s1", session: { profileDir: "/ws/profile" } }]);

      // A concurrent reopen of the same id waits for the abandoned launch's teardown.
      const reopen = reg.get("s1");
      await new Promise((r) => setTimeout(r, 15));
      expect(events).toEqual(["start-1"]);

      // Late launch resolves and begins teardown; profile stays held until teardown settles.
      resolveLate(fakeEntry("s1"));
      await vi.waitFor(() => expect(events).toEqual(["start-1", "teardown-start"]));
      expect(reg.profiles.list()).toEqual([{ id: "s1", session: { profileDir: "/ws/profile" } }]);

      releaseTeardown();
      await pendingOpen;
      const fresh = await reopen;
      expect(fresh.id).toBe("s1");
      expect(events).toEqual(["start-1", "teardown-start", "teardown-end", "start-2"]);
    });

    it("releases profile claim immediately when an abandoned or timed-out start rejects with no browser", async () => {
      let rejectLate!: (err: Error) => void;
      const reg = new SessionRegistry(
        (id) => {
          reg.profiles.claim("/ws/profile", id);
          return new Promise<SessionEntry>((_r, rej) => {
            rejectLate = rej;
          });
        },
        async () => undefined,
        { startTimeoutMs: 25, closeInflightMs: 25 },
      );

      await expect(reg.get("timed-out")).rejects.toThrow(DeadlineError);
      expect(reg.profiles.list()).toEqual([
        { id: "timed-out", session: { profileDir: "/ws/profile" } },
      ]);

      rejectLate(new Error("launch failed late"));
      await vi.waitFor(() => expect(reg.profiles.list()).toEqual([]));
    });

    it("supports per-spec startTimeoutMs and configures longer start budgets for mobile engines", async () => {
      const reg = new SessionRegistry(
        async (id) => {
          await new Promise((r) => setTimeout(r, 40));
          return fakeEntry(id);
        },
        async () => undefined,
        {
          startTimeoutMs: (spec) => (spec?.engine === "ios-app" ? 200 : 15),
        },
      );
      await expect(reg.get("fast-fail", { engine: "chromium" })).rejects.toThrow(DeadlineError);
      const ios = await reg.get("ios-ok", { engine: "ios-app" });
      expect(ios.id).toBe("ios-ok");

      expect(SESSION_START_TIMEOUT_MS).toBe(45_000);
      expect(engineStartTimeoutMs("ios-app")).toBe(150_000);
      expect(engineStartTimeoutMs("android-app")).toBe(60_000);
      expect(engineStartTimeoutMs("chromium")).toBeUndefined();
    });
  });

  describe("closeMatching safety, in-flight protection, and parallel teardown", () => {
    it("rejects an empty prefix instead of closing every session", async () => {
      const reg = new SessionRegistry(
        async (id) => fakeEntry(id),
        async () => undefined,
      );
      await reg.get("keep-me");
      await expect(reg.closeMatching({ prefix: "" })).rejects.toThrow(/non-empty/i);
      expect(reg.has("keep-me")).toBe(true);
    });

    it("rejects empty selectors and non-positive or non-finite idleMs", async () => {
      const reg = new SessionRegistry(
        async (id) => fakeEntry(id),
        async () => undefined,
      );
      await reg.get("keep-me");
      await expect(reg.closeMatching({})).rejects.toThrow(/all: true/i);
      await expect(reg.closeMatching({ all: false })).rejects.toThrow(/all: true/i);
      for (const idleMs of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        0,
        -5,
      ]) {
        await expect(reg.closeMatching({ idleMs })).rejects.toThrow(/finite positive/i);
      }
      expect(reg.has("keep-me")).toBe(true);
    });

    it("skips sessions with active in-flight calls during idleMs reaping and touches activity on completion", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-05-19T10:00:00Z"));
        const reg = new SessionRegistry(
          async (id) => fakeEntry(id),
          async () => undefined,
        );
        await reg.get("busy");
        await reg.get("idle");
        const finishCall = reg.trackCall("busy");

        // Advance well past idleMs while the call on "busy" is still running.
        vi.setSystemTime(new Date("2026-05-19T10:30:00Z"));
        expect(await reg.closeMatching({ idleMs: 60_000 })).toEqual(["idle"]);
        expect(reg.has("busy")).toBe(true);
        expect(reg.inflightCount("busy")).toBe(1);

        // Finishing the call touches lastActivityAt to 10:30:00.
        finishCall();
        expect(reg.inflightCount("busy")).toBe(0);
        vi.setSystemTime(new Date("2026-05-19T10:30:30Z"));
        expect(await reg.closeMatching({ idleMs: 60_000 })).toEqual([]);
        expect(reg.has("busy")).toBe(true);

        // Once genuinely idle past idleMs after completion, it is reaped.
        vi.setSystemTime(new Date("2026-05-19T10:32:00Z"));
        expect(await reg.closeMatching({ idleMs: 60_000 })).toEqual(["busy"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("tears down matching sessions in parallel so a wedged session does not block others", async () => {
      let releaseWedged!: () => void;
      const wedged = new Promise<void>((r) => (releaseWedged = r));
      const started: string[] = [];
      const reg = new SessionRegistry(
        async (id) => fakeEntry(id),
        async (e) => {
          started.push(e.id);
          if (e.id === "wedged") await wedged;
          if (e.id === "failing") throw new Error("boom");
        },
      );
      for (const id of ["wedged", "failing", "fast"]) await reg.get(id);
      const closing = reg.closeMatching({ all: true });
      await new Promise((r) => setImmediate(r));
      expect(started).toEqual(["wedged", "failing", "fast"]);
      releaseWedged();
      expect(await closing).toEqual(["wedged", "failing", "fast"]);
      expect(reg.list()).toEqual([]);
    });
  });
});
