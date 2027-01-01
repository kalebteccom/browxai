import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildHost, type HostDeps } from "./host-build.js";
import { jsonResult, jsonResultWithEstimate } from "./json-result.js";
import { attachToolWarning, implicitSessionWarningMessage } from "./implicit-session-warning.js";
import { SessionDeadError, SessionRegistry, type SessionEntry } from "../session/registry.js";
import { WedgeTracker } from "../session/wedge.js";
import { SessionMetrics } from "../session/metrics.js";
import { PermissionPolicyState } from "../session/permission.js";
import { NotificationPolicyState } from "../session/notification.js";
import { FsPickerPolicyState } from "../session/fs-picker.js";
import { newVideoRecorderState } from "../page/video.js";
import { log } from "../util/logging.js";
import type { ToolResponse } from "./host.js";

function fakeEntry(id: string): SessionEntry {
  return {
    id,
    mode: "incognito",
    session: { close: vi.fn(async () => undefined) } as never,
    wedge: new WedgeTracker(),
    metrics: new SessionMetrics(),
    permission: new PermissionPolicyState(),
    notification: new NotificationPolicyState(),
    fsPicker: new FsPickerPolicyState(),
    video: newVideoRecorderState(),
    openedAt: Date.now(),
    lastActivityAt: Date.now(),
  } as unknown as SessionEntry;
}

function makeHost(registry: SessionRegistry) {
  const toolHandlers: Record<string, (args: unknown) => Promise<ToolResponse>> = {};
  const host = buildHost({
    server: { registerTool: () => undefined },
    toolHandlers,
    registry,
    config: { testAttributes: [] },
    caps: { enabled: new Set(["read", "action"]) },
    confirmHooks: new Set(),
    diagnostics: { enabled: false },
    pluginRecords: () => [],
  } as unknown as HostDeps);
  return { host, toolHandlers };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("attachToolWarning", () => {
  it("appends to warnings while keeping tokensEstimate last", () => {
    const res = jsonResultWithEstimate({ ok: true, value: 1 });
    const out = attachToolWarning(res, 'session "checkout" did not exist and was created fresh');
    const parsed = JSON.parse((out.content[0] as { text: string }).text) as Record<string, unknown>;
    expect(parsed.warnings).toEqual(['session "checkout" did not exist and was created fresh']);
    expect(Object.keys(parsed).at(-1)).toBe("tokensEstimate");
  });

  it("leaves non-JSON text responses unchanged", () => {
    const res: ToolResponse = { content: [{ type: "text", text: "url: about:blank\n" }] };
    expect(attachToolWarning(res, "warn")).toBe(res);
  });

  it("ignores inherited tokensEstimate when deciding trailing placement", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.tokensEstimate = 999;
    try {
      const res: ToolResponse = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      const out = attachToolWarning(res, "warn");
      const parsed = JSON.parse((out.content[0] as { text: string }).text) as Record<
        string,
        unknown
      >;
      expect(parsed).toEqual({ ok: true, warnings: ["warn"] });
      expect(Object.hasOwn(parsed, "tokensEstimate")).toBe(false);
    } finally {
      delete proto.tokensEstimate;
    }
  });
});

describe("buildHost implicit non-default session warning and structured failure wrappers", () => {
  it("logs and attaches a warning when entryFor lazily creates a non-default session id", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const registry = new SessionRegistry(
      async (id) => fakeEntry(id),
      async () => undefined,
    );
    const { host, toolHandlers } = makeHost(registry);
    host.register(
      "probe_action",
      {
        description: "probe",
        capability: "read",
        inputSchema: { session: z.string().optional() },
      },
      async ({ session }) => {
        const e = await host.entryFor(session);
        return jsonResult({ ok: true, session: e.id });
      },
    );

    // First call with non-default id creates it lazily -> warning + log.
    const first = await toolHandlers.probe_action!({ session: "checkout" });
    const firstBody = JSON.parse((first.content[0] as { text: string }).text) as {
      ok: boolean;
      session: string;
      warnings?: string[];
    };
    expect(firstBody.warnings).toEqual([implicitSessionWarningMessage("checkout")]);
    expect(warnSpy).toHaveBeenCalledWith(implicitSessionWarningMessage("checkout"), {
      session: "checkout",
    });

    // Second call on the now-existing session emits no warning.
    warnSpy.mockClear();
    const second = await toolHandlers.probe_action!({ session: "checkout" });
    const secondBody = JSON.parse((second.content[0] as { text: string }).text) as {
      warnings?: string[];
    };
    expect(secondBody.warnings).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();

    // Default session creation does not warn.
    const def = await toolHandlers.probe_action!({});
    const defBody = JSON.parse((def.content[0] as { text: string }).text) as {
      warnings?: string[];
    };
    expect(defBody.warnings).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("attaches structured failure with hint on errText and SessionDeadError", async () => {
    const registry = new SessionRegistry(
      async (id) => fakeEntry(id),
      async () => undefined,
    );
    const { host, toolHandlers } = makeHost(registry);

    const errRes = host.errText(
      "cookies_get",
      new Error("Target page, context or browser has been closed"),
    );
    const errBody = JSON.parse((errRes.content[0] as { text: string }).text) as {
      ok: boolean;
      tool: string;
      error: string;
      failure: { source: string; hint: string };
    };
    expect(errBody.ok).toBe(false);
    expect(errBody.tool).toBe("cookies_get");
    expect(errBody.failure.source).toBe("browxai");
    expect(errBody.failure.hint).toMatch(/close_session.*open_session/i);

    host.register("probe_dead", { description: "dead", capability: "read" }, async () => {
      throw new SessionDeadError("s1", "browser disconnected");
    });
    const deadRes = await toolHandlers.probe_dead!({});
    const deadBody = JSON.parse((deadRes.content[0] as { text: string }).text) as {
      ok: boolean;
      code: string;
      failure: { source: string; hint: string };
    };
    expect(deadBody.ok).toBe(false);
    expect(deadBody.code).toBe("session-dead");
    expect(deadBody.failure.source).toBe("browxai");
    expect(deadBody.failure.hint.length).toBeGreaterThan(0);
  });
});
