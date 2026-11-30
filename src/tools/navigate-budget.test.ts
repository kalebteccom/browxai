// Handler-level unit tests for the cold-first-navigate budget floor on `navigate`.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveOriginPolicy } from "../policy/origin.js";
import {
  clampTimeout,
  COLD_FIRST_NAVIGATE_TIMEOUT_MS,
  DEFAULT_ACTION_TIMEOUT_MS,
} from "../util/deadline.js";
import { registerActionCoreTools } from "./action-core-tools.js";
import type { ToolResponse } from "./host.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

interface SessionFixture {
  id: string;
  currentUrl: string;
  refs: Record<string, never>;
  session: { engine: string };
}

interface HarnessOpts {
  configuredTimeoutMs?: number;
  initialUrl?: string;
  navigateOk?: boolean;
}

function makeHarness(opts: HarnessOpts = {}) {
  const handlers: Record<string, Handler> = {};
  const recordedDeadlines: Array<{ session: string; url: string; deadlineMs: number }> = [];
  const sessions = new Map<string, SessionFixture>();
  const cfgMs = opts.configuredTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;

  const entryFor = async (id = "default"): Promise<SessionFixture> => {
    let entry = sessions.get(id);
    if (!entry) {
      entry = {
        id,
        currentUrl: opts.initialUrl ?? "about:blank",
        refs: {},
        session: { engine: "stub" },
      };
      sessions.set(id, entry);
    }
    return entry;
  };

  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => null,
    engineGate: () => null,
    subInterfaceGate: () => null,
    entryFor,
    confirmCtxFor: () => ({
      hooks: new Set<string>(),
      policy: resolveOriginPolicy({}),
      bridge: null,
      isByob: false,
      sessionId: "default",
    }),
    denyContent: (): ToolResponse => ({ content: [{ type: "text", text: '{"ok":false}' }] }),
    cfgActionTimeout: () => cfgMs,
    actionTimeout: (args: { timeoutMs?: number }) => clampTimeout(args.timeoutMs, cfgMs),
    targetFor: (e: SessionFixture) => ({
      url: async () => e.currentUrl,
      title: async () => "",
    }),
    actionsFor: (e: SessionFixture) => ({
      navigate: async ({ url, deadlineMs }: { url: string; deadlineMs: number }) => {
        recordedDeadlines.push({ session: e.id, url, deadlineMs });
        const from = e.currentUrl;
        const ok = opts.navigateOk ?? true;
        if (ok) e.currentUrl = url;
        return {
          ok,
          action: { type: "navigate", url },
          navigation: { changed: ok && from !== url, from, to: e.currentUrl, kind: "full_load" },
        };
      },
    }),
    asActionResultText: async (p: Promise<unknown>): Promise<ToolResponse> => ({
      content: [{ type: "text", text: JSON.stringify(await p) }],
    }),
    workspace: { root: "/tmp" },
    navigateExtraSchemes: new Set<string>(),
    caps: { enabled: new Set(["navigation"]) },
    asTarget: () => ({ ref: "e1" }),
    hintFromTarget: () => undefined,
  };

  registerActionCoreTools(host as never);
  return {
    navigate: handlers.navigate!,
    recordedDeadlines,
    setUrl: (sessionId: string, url: string) => {
      const s = sessions.get(sessionId);
      if (s) s.currentUrl = url;
    },
  };
}

describe("navigate cold-first-navigate budget floor", () => {
  it("gives the first navigate off about:blank a 15s floor and warm navigations 5s", async () => {
    const h = makeHarness();

    await h.navigate({ url: "https://first.example/" });
    await h.navigate({ url: "https://second.example/" });
    // Even if the session later returns to about:blank, the cold floor applies only once.
    h.setUrl("default", "about:blank");
    await h.navigate({ url: "https://third.example/" });

    expect(h.recordedDeadlines.map((r) => r.deadlineMs)).toEqual([
      COLD_FIRST_NAVIGATE_TIMEOUT_MS,
      DEFAULT_ACTION_TIMEOUT_MS,
      DEFAULT_ACTION_TIMEOUT_MS,
    ]);
  });

  it("lets explicit timeoutMs win both below and above the 15s floor", async () => {
    const hLow = makeHarness();
    await hLow.navigate({ url: "https://a.example/", timeoutMs: 3_000 });
    await hLow.navigate({ url: "https://b.example/" });
    expect(hLow.recordedDeadlines.map((r) => r.deadlineMs)).toEqual([
      3_000,
      DEFAULT_ACTION_TIMEOUT_MS,
    ]);

    const hHigh = makeHarness();
    await hHigh.navigate({ url: "https://a.example/", timeoutMs: 20_000 });
    expect(hHigh.recordedDeadlines[0]?.deadlineMs).toBe(20_000);
  });

  it("does not raise a configured budget lowered below the 5s default", async () => {
    const h = makeHarness({ configuredTimeoutMs: 2_000 });
    await h.navigate({ url: "https://first.example/" });
    await h.navigate({ url: "https://second.example/" });
    expect(h.recordedDeadlines.map((r) => r.deadlineMs)).toEqual([2_000, 2_000]);
  });

  it("preserves a configured budget already above the 15s floor", async () => {
    const h = makeHarness({ configuredTimeoutMs: 30_000 });
    await h.navigate({ url: "https://first.example/" });
    expect(h.recordedDeadlines[0]?.deadlineMs).toBe(30_000);
  });

  it("keeps 5s when the session is already on a non-blank page", async () => {
    const h = makeHarness({ initialUrl: "https://existing.example/" });
    await h.navigate({ url: "https://next.example/" });
    expect(h.recordedDeadlines[0]?.deadlineMs).toBe(DEFAULT_ACTION_TIMEOUT_MS);
  });

  it("does not consume the cold floor on a navigate to about:blank or a pre-dispatch refusal", async () => {
    const h = makeHarness();
    await h.navigate({ url: "chrome://version" });
    await h.navigate({ url: "about:blank" });
    await h.navigate({ url: "https://first-real.example/" });
    await h.navigate({ url: "https://second-real.example/" });

    expect(h.recordedDeadlines.map((r) => ({ url: r.url, ms: r.deadlineMs }))).toEqual([
      { url: "about:blank", ms: DEFAULT_ACTION_TIMEOUT_MS },
      { url: "https://first-real.example/", ms: COLD_FIRST_NAVIGATE_TIMEOUT_MS },
      { url: "https://second-real.example/", ms: DEFAULT_ACTION_TIMEOUT_MS },
    ]);
  });

  it("consumes the cold floor on a failed first navigate so retries fail fast at 5s", async () => {
    const h = makeHarness({ navigateOk: false });
    await h.navigate({ url: "https://slow.example/" });
    await h.navigate({ url: "https://slow.example/" });

    expect(h.recordedDeadlines.map((r) => r.deadlineMs)).toEqual([
      COLD_FIRST_NAVIGATE_TIMEOUT_MS,
      DEFAULT_ACTION_TIMEOUT_MS,
    ]);
  });

  it("tracks the cold first navigate independently per session", async () => {
    const h = makeHarness();
    await h.navigate({ session: "s1", url: "https://a.example/" });
    await h.navigate({ session: "s2", url: "https://b.example/" });
    await h.navigate({ session: "s1", url: "https://c.example/" });

    expect(h.recordedDeadlines).toEqual([
      { session: "s1", url: "https://a.example/", deadlineMs: COLD_FIRST_NAVIGATE_TIMEOUT_MS },
      { session: "s2", url: "https://b.example/", deadlineMs: COLD_FIRST_NAVIGATE_TIMEOUT_MS },
      { session: "s1", url: "https://c.example/", deadlineMs: DEFAULT_ACTION_TIMEOUT_MS },
    ]);
  });
});
