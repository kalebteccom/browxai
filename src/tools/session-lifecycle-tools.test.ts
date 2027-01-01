// open_session per-session `engine` — schema surface + handler-level validation.
//
// Both are browser-free: the schema is read off the `register` def, and the
// unknown-engine refusal short-circuits in the handler BEFORE `registry.get`
// (so the mock registry's `get` is never reached). This is the regression gate
// for the "validate in the handler, not only via Zod" rule — direct / in-process
// (SDK) callers bypass the MCP schema parse, so the boundary check must live in
// the handler.

import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import { registerSessionLifecycleTools } from "./session-lifecycle-tools.js";
import { ENGINE_KINDS, IMPLEMENTED_ENGINES, requirePlaywrightPage } from "../engine/index.js";
import type { PlaywrightCapable } from "../engine/index.js";
import { PlaywrightTargetSubstrate } from "../page/target-substrate.js";
import type { ToolResponse } from "./host.js";
import { chromeNotInstalled } from "../session/chromium-launch-posture.js";
import { SessionDeadError, SessionRegistry, type SessionEntry } from "../session/registry.js";
import { finalizeManagedSession } from "../session/launch-options.js";
import { PermissionPolicyState } from "../session/permission.js";
import { NotificationPolicyState } from "../session/notification.js";
import { FsPickerPolicyState } from "../session/fs-picker.js";

interface CapturedDef {
  description: string;
  inputSchema?: z.ZodRawShape;
}
type CapturedHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

/** Register the lifecycle tools against a minimal mock host and return the
 *  `open_session` def + handler. The registry's `get` throws a sentinel so a
 *  test can prove a code path did (or did NOT) reach it. */
function captureOpenSession(
  get: () => never = () => {
    throw new Error("registry.get must not be reached");
  },
): { def: CapturedDef; handler: CapturedHandler } {
  const defs: Record<string, CapturedDef> = {};
  const handlers: Record<string, CapturedHandler> = {};
  const host = {
    z,
    register: (name: string, def: CapturedDef, handler: CapturedHandler) => {
      defs[name] = def;
      handlers[name] = handler;
    },
    gateCheck: () => null,
    registry: {
      has: () => false,
      heldAskHuman: () => undefined,
      get,
    },
  } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
  registerSessionLifecycleTools(host);
  const def = defs.open_session;
  const handler = handlers.open_session;
  if (!def || !handler) throw new Error("open_session was not registered");
  return { def, handler };
}

function bodyOf(res: ToolResponse): Record<string, unknown> {
  const item = res.content[0] as { text: string };
  return JSON.parse(item.text) as Record<string, unknown>;
}

describe("open_session — per-session engine surface + validation", () => {
  it("exposes an `engine` enum matching the implemented engines (drift guard)", () => {
    const { def } = captureOpenSession();
    const engineSchema = def.inputSchema?.engine as z.ZodOptional<z.ZodEnum>;
    expect(engineSchema).toBeDefined();
    expect(engineSchema.unwrap().options).toEqual([...ENGINE_KINDS]);
  });

  it("rejects an unknown engine with a structured unknown-engine error (no browser)", async () => {
    const { handler } = captureOpenSession();
    const body = bodyOf(await handler({ session: "x", engine: "opera" }));
    expect(body.ok).toBe(false);
    expect(body.code).toBe("unknown-engine");
    expect(body.engine).toBe("opera");
    expect(body.implementedEngines).toEqual([...IMPLEMENTED_ENGINES]);
    // The message names the valid engines so the fix is in the error.
    expect(String(body.error)).toContain("opera");
  });

  it("accepts a valid engine and proceeds past validation to the registry", async () => {
    // engine:"firefox" is valid, so validation passes and the handler reaches
    // `registry.get` — our mock throws the sentinel, proving we got there (a real
    // launch is the keystone's job, not this browser-free unit).
    const { handler } = captureOpenSession();
    const body = bodyOf(await handler({ session: "x", engine: "firefox" }));
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("registry.get must not be reached");
  });
});

describe("open_session — launch channel refusals", () => {
  it("returns chrome-not-installed as a code next to the message", async () => {
    const { handler } = captureOpenSession(() => {
      throw chromeNotInstalled();
    });
    const body = bodyOf(await handler({ session: "x" }));
    expect(body.ok).toBe(false);
    expect(body.code).toBe("chrome-not-installed");
    expect(String(body.error)).toMatch(/^chrome-not-installed: /);
    expect(String(body.error)).toContain("BROWX_CHANNEL=chromium");
  });

  it("carries no code for an ordinary launch error", async () => {
    const body = bodyOf(await captureOpenSession().handler({ session: "x" }));
    expect(body.ok).toBe(false);
    expect(body).not.toHaveProperty("code");
  });
});

describe("open_session — session id and profile names", () => {
  const bad = ["../x", "a/../b", "/tmp/x", "a\\b", "", "a\0b", "..", "x".repeat(129)];

  it("refuses a profile that is not a plain name before reaching the registry", async () => {
    const { handler } = captureOpenSession();
    for (const profile of bad) {
      const body = bodyOf(await handler({ session: "x", profile }));
      expect(body.ok, JSON.stringify(profile)).toBe(false);
      expect(body.code).toBe("invalid-name");
      expect(String(body.error)).toMatch(/^invalid-name: profile /);
    }
  });

  it("refuses a session id that is not a plain name before reaching the registry", async () => {
    const { handler } = captureOpenSession();
    for (const session of bad) {
      const body = bodyOf(await handler({ session }));
      expect(body.code, JSON.stringify(session)).toBe("invalid-name");
      expect(String(body.error)).toMatch(/^invalid-name: session id /);
    }
  });

  it("rejects the same names at the schema, and accepts plain ones", () => {
    const { def } = captureOpenSession();
    const schema = z.object(def.inputSchema ?? {});
    for (const name of bad) {
      expect(schema.safeParse({ session: "x", profile: name }).success).toBe(false);
      expect(schema.safeParse({ session: name }).success).toBe(false);
    }
    expect(schema.safeParse({ session: "agent-a", profile: "work_2.0" }).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// list_sessions — one dead target must not take out the listing.
//
// `list_sessions` reads each session's URL through `targetFor(e).url()` and
// guards it with `.catch(() => null)`. That guard is only reachable if the
// adapter rejects; a non-async adapter method typed `Promise<string>` throws
// SYNCHRONOUSLY out of `requirePage` on an attached (BYOB) session whose tab the
// user closed, the `.catch` never runs, the `Promise.all` rejects, and every
// HEALTHY session in the registry is lost with the dead one. These two tests pin
// the degrade: `url: null` for the dead session, full rows for the rest.

/** A session entry whose Page accessor either works or throws the attach-gone
 *  error, shaped for the two things `list_sessions` reads off it: the target
 *  substrate's URL and the tab count. */
function entryWithPage(id: string, playwright: (() => unknown) | "gone") {
  const gone = () => {
    throw new Error(`attach-target-gone: session "${id}" - the attached tab is closed`);
  };
  return {
    id,
    mode: "attached",
    openedAt: 0,
    session: { engine: "chromium", playwright: playwright === "gone" ? gone : playwright },
  };
}

/** A fake Playwright handle exposing exactly what the handler touches. */
function fakePage(url: string, tabs = 1) {
  const context = { pages: () => new Array(tabs).fill({}) };
  return () => ({ page: { url: () => url, context: () => context }, context });
}

function captureListSessions(entries: unknown[]): CapturedHandler {
  const handlers: Record<string, CapturedHandler> = {};
  const host = {
    z,
    register: (name: string, _def: CapturedDef, handler: CapturedHandler) => {
      handlers[name] = handler;
    },
    registry: { list: () => entries },
    // The real Playwright adapter over the entry's own accessor - the point of
    // the test is the adapter's behaviour, so it is not stubbed.
    targetFor: (e: { session: PlaywrightCapable }) =>
      new PlaywrightTargetSubstrate(() => requirePlaywrightPage(e.session), e.session.engine),
  } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
  registerSessionLifecycleTools(host);
  const handler = handlers.list_sessions;
  if (!handler) throw new Error("list_sessions was not registered");
  return handler;
}

describe("list_sessions — degrades per session, never loses the listing", () => {
  it("reports url:null for a gone target and still lists the healthy sessions", async () => {
    const handler = captureListSessions([
      entryWithPage("alive-1", fakePage("https://a.test/one", 2)),
      entryWithPage("gone-1", "gone"),
      entryWithPage("alive-2", fakePage("https://b.test/two")),
    ]);
    const body = bodyOf(await handler({}));
    const rows = body.sessions as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.id)).toEqual(["alive-1", "gone-1", "alive-2"]);
    expect(rows[0]).toMatchObject({ url: "https://a.test/one", pages: 2 });
    // The dead tab degrades in place: url and pages are null, the row survives.
    expect(rows[1]).toMatchObject({ url: null, pages: null });
    expect(rows[2]).toMatchObject({ url: "https://b.test/two", pages: 1 });
  });
});

describe("list_sessions: reports the Chromium sandbox of each launched browser", () => {
  it("lists chromiumSandbox for a session launched without the sandbox, and omits it elsewhere", async () => {
    const off = {
      on: false,
      mode: "auto",
      reason: "the process runs in a container (/.dockerenv exists)",
    };
    const launched = entryWithPage("launched", fakePage("https://a.test/"));
    const withSandbox = { ...launched, session: { ...launched.session, chromiumSandbox: off } };
    const handler = captureListSessions([
      withSandbox,
      entryWithPage("attached", fakePage("https://b.test/")),
    ]);
    const rows = bodyOf(await handler({})).sessions as Array<Record<string, unknown>>;
    expect(rows[0]?.chromiumSandbox).toEqual(off);
    expect(rows[1]).not.toHaveProperty("chromiumSandbox");
  });
});

describe("open_session: reports the Chromium sandbox the launch got", () => {
  function openWith(session: Record<string, unknown>): Promise<ToolResponse> {
    let handler: CapturedHandler | undefined;
    const entry = { id: "s1", mode: "persistent", openedAt: 0, har: {}, video: {}, session };
    const host = {
      z,
      register: (name: string, _def: CapturedDef, h: CapturedHandler) => {
        if (name === "open_session") handler = h;
      },
      gateCheck: () => null,
      targetFor: () => ({ url: async () => "about:blank" }),
      registry: { has: () => false, heldAskHuman: () => undefined, get: async () => entry },
    } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
    registerSessionLifecycleTools(host);
    if (!handler) throw new Error("open_session was not registered");
    return handler({ session: "s1" });
  }

  it("carries chromiumSandbox with on:false and the reason when the launch went without it", async () => {
    const off = {
      on: false,
      mode: "auto",
      reason: "the process runs as root, and Chromium does not start its sandbox as root",
    };
    const body = bodyOf(await openWith({ engine: "chromium", chromiumSandbox: off }));
    expect(body.ok).toBe(true);
    expect(body.chromiumSandbox).toEqual(off);
  });

  it("leaves the field out for a session with no sandbox outcome (attached, other engines)", async () => {
    const body = bodyOf(await openWith({ engine: "chromium" }));
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("chromiumSandbox");
  });
});

// A replayed HAR answers data and static requests only, as `route` does,
// unless the server has `eval`. The handler decides and hands the scope to the
// registry, which wires the guard route.
describe("open_session — HAR replay scope", () => {
  function captureSpec(enabled: readonly string[]): {
    handler: CapturedHandler;
    specs: Array<Record<string, unknown>>;
  } {
    const specs: Array<Record<string, unknown>> = [];
    let handler: CapturedHandler | undefined;
    const host = {
      z,
      register: (name: string, _def: CapturedDef, h: CapturedHandler) => {
        if (name === "open_session") handler = h;
      },
      gateCheck: (_tool: string, extra?: readonly string[]) => {
        const missing = (extra ?? []).find((c) => !enabled.includes(c));
        if (!missing) return null;
        const text = JSON.stringify({ ok: false, requiredCapability: missing });
        return { content: [{ type: "text", text }] };
      },
      registry: {
        has: () => false,
        heldAskHuman: () => undefined,
        get: (_id: string, spec: Record<string, unknown>) => {
          specs.push(spec);
          throw new Error("stop after the spec");
        },
      },
    } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
    registerSessionLifecycleTools(host);
    if (!handler) throw new Error("open_session was not registered");
    return { handler, specs };
  }

  it("passes data without eval", async () => {
    const { handler, specs } = captureSpec(["read", "navigation", "action", "human", "file-io"]);
    await handler({ session: "s", mode: "incognito", hars: ["a.har"] });
    expect(specs[0]?.harsFulfils).toBe("data");
  });

  it("passes all with eval", async () => {
    const { handler, specs } = captureSpec([
      "read",
      "navigation",
      "action",
      "human",
      "eval",
      "file-io",
    ]);
    await handler({ session: "s", mode: "incognito", hars: ["a.har"] });
    expect(specs[0]?.harsFulfils).toBe("all");
  });
});

describe("dead session visibility and replacement", () => {
  it("list_sessions reports alive and deadReason for live vs dead entries", async () => {
    const deadEntry = {
      ...entryWithPage("crashed-1", fakePage("https://dead.test/")),
      dead: { reason: "browser disconnected", at: 123 },
    };
    const handler = captureListSessions([
      entryWithPage("live-1", fakePage("https://live.test/", 1)),
      deadEntry,
    ]);
    const rows = bodyOf(await handler({})).sessions as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ id: "live-1", alive: true, url: "https://live.test/" });
    expect(rows[0]).not.toHaveProperty("deadReason");
    expect(rows[1]).toMatchObject({
      id: "crashed-1",
      alive: false,
      deadReason: "browser disconnected",
      url: null,
      pages: null,
    });
  });

  it("open_session replaces a dead entry instead of refusing it as already open", async () => {
    let handler: CapturedHandler | undefined;
    const closed: string[] = [];
    const freshEntry = {
      id: "s1",
      mode: "persistent",
      openedAt: 0,
      har: {},
      video: {},
      session: { engine: "chromium" },
    };
    const deadEntry = { id: "s1", dead: { reason: "browser disconnected", at: 1 } };
    const host = {
      z,
      register: (name: string, _def: CapturedDef, h: CapturedHandler) => {
        if (name === "open_session") handler = h;
      },
      gateCheck: () => null,
      targetFor: () => ({ url: async () => "about:blank" }),
      registry: {
        has: () => true,
        peek: () => deadEntry,
        close: async (id: string) => {
          closed.push(id);
          return true;
        },
        heldAskHuman: () => undefined,
        get: async () => freshEntry,
      },
    } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
    registerSessionLifecycleTools(host);
    const body = bodyOf(await handler!({ session: "s1" }));
    expect(closed).toEqual(["s1"]);
    expect(body.ok).toBe(true);
    expect(body.session).toBe("s1");
  });

  it("closing the last tab triggers context close -> SessionDeadError -> open_session cleanly replaces it", async () => {
    let closeLastTab!: () => void;
    let launches = 0;
    const tornDown: SessionEntry[] = [];
    const registry = new SessionRegistry(
      async (id) => {
        launches += 1;
        const browser = Object.assign(new EventEmitter(), {
          close: vi.fn(async () => undefined),
        });
        const tabs: EventEmitter[] = [];
        const context = Object.assign(new EventEmitter(), {
          close: vi.fn(async () => undefined),
          browser: () => browser,
          pages: () => [...tabs],
        });
        const page = Object.assign(new EventEmitter(), {
          url: () => `https://tab-${launches}.test/`,
        });
        tabs.push(page);
        closeLastTab = () => {
          tabs.length = 0;
          page.emit("close");
          context.emit("close");
        };
        const session = await finalizeManagedSession("chromium", {}, `/tmp/p-${launches}`, {
          context: context as unknown as BrowserContext,
          page: page as unknown as Page,
        });
        return {
          id,
          mode: "persistent",
          openedAt: Date.now(),
          lastActivityAt: Date.now(),
          inflightCalls: 0,
          har: {},
          video: { active: false },
          permission: new PermissionPolicyState({ mode: "deny" }),
          notification: new NotificationPolicyState({ mode: "deny" }),
          fsPicker: new FsPickerPolicyState({ mode: "deny" }),
          session,
        } as unknown as SessionEntry;
      },
      async (entry) => {
        tornDown.push(entry);
        await entry.session.close();
      },
    );

    let openHandler: CapturedHandler | undefined;
    const host = {
      z,
      register: (name: string, _def: CapturedDef, h: CapturedHandler) => {
        if (name === "open_session") openHandler = h;
      },
      gateCheck: () => null,
      targetFor: (e: { session: PlaywrightCapable }) =>
        new PlaywrightTargetSubstrate(() => requirePlaywrightPage(e.session), e.session.engine),
      registry,
    } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
    registerSessionLifecycleTools(host);

    const firstOpen = bodyOf(await openHandler!({ session: "tab-s" }));
    expect(firstOpen.ok).toBe(true);
    expect(firstOpen.url).toBe("https://tab-1.test/");
    const firstEntry = registry.peek("tab-s");
    expect(firstEntry?.dead).toBeUndefined();

    // Closing the last tab emits context.close -> entry becomes dead and get() throws SessionDeadError.
    closeLastTab();
    expect(firstEntry?.dead?.reason).toBe("browser context closed");
    await expect(registry.get("tab-s")).rejects.toThrow(SessionDeadError);

    // Calling open_session again tears down the dead entry and opens a clean replacement.
    const secondOpen = bodyOf(await openHandler!({ session: "tab-s" }));
    expect(secondOpen.ok).toBe(true);
    expect(secondOpen.url).toBe("https://tab-2.test/");
    expect(tornDown).toEqual([firstEntry]);

    const liveEntry = await registry.get("tab-s");
    expect(liveEntry).not.toBe(firstEntry);
    expect(liveEntry.dead).toBeUndefined();
    expect(launches).toBe(2);
  });
});

describe("close_sessions - empty prefix refusal", () => {
  it("rejects empty prefix in both the Zod schema and direct handler calls", async () => {
    const defs: Record<string, CapturedDef> = {};
    const handlers: Record<string, CapturedHandler> = {};
    const closeMatching = async () => {
      throw new Error("closeMatching must not be called for empty prefix");
    };
    const host = {
      z,
      register: (name: string, def: CapturedDef, handler: CapturedHandler) => {
        defs[name] = def;
        handlers[name] = handler;
      },
      gateCheck: () => null,
      registry: { list: () => [], closeMatching },
    } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
    registerSessionLifecycleTools(host);
    const schema = z.object(defs.close_sessions?.inputSchema ?? {});
    expect(schema.safeParse({ prefix: "" }).success).toBe(false);
    expect(schema.safeParse({ prefix: "agent-" }).success).toBe(true);
    const body = bodyOf(await handlers.close_sessions!({ prefix: "" }));
    expect(body.ok).toBe(false);
    expect(String(body.error)).toMatch(/non-empty/i);
  });

  it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 1.5])(
    "rejects invalid idleMs (%s) on direct handler calls",
    async (idleMs) => {
      const handlers: Record<string, CapturedHandler> = {};
      const closeMatching = async () => {
        throw new Error("closeMatching must not be called for invalid idleMs");
      };
      const host = {
        z,
        register: (name: string, _def: CapturedDef, handler: CapturedHandler) => {
          handlers[name] = handler;
        },
        gateCheck: () => null,
        registry: { list: () => [], closeMatching },
      } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
      registerSessionLifecycleTools(host);
      const body = bodyOf(await handlers.close_sessions!({ idleMs }));
      expect(body.ok).toBe(false);
      expect(String(body.error)).toMatch(/positive integer/i);
    },
  );
});

describe("list_sessions — synchronous targetFor throw degrades per session", () => {
  it("reports url:null for a session whose targetFor throws synchronously", async () => {
    const handlers: Record<string, CapturedHandler> = {};
    const good = entryWithPage("good", fakePage("https://good.test/"));
    const bad = entryWithPage("bad", fakePage("https://bad.test/"));
    const host = {
      z,
      register: (name: string, _def: CapturedDef, handler: CapturedHandler) => {
        handlers[name] = handler;
      },
      registry: { list: () => [bad, good] },
      targetFor: (e: { id: string; session: PlaywrightCapable }) => {
        if (e.id === "bad") throw new Error("target-unavailable");
        return new PlaywrightTargetSubstrate(
          () => requirePlaywrightPage(e.session),
          e.session.engine,
        );
      },
    } as unknown as Parameters<typeof registerSessionLifecycleTools>[0];
    registerSessionLifecycleTools(host);
    const rows = bodyOf(await handlers.list_sessions!({})).sessions as Array<
      Record<string, unknown>
    >;
    expect(rows[0]).toMatchObject({ id: "bad", url: null });
    expect(rows[1]).toMatchObject({ id: "good", url: "https://good.test/" });
  });
});
