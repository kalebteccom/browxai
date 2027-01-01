// `route` / `route_queue` / `sw_intercept_fetch` and the `eval` capability.
// Browser-free: the gate is a stub over a capability set, and the substrate and
// worker registry record the spec they were handed. The real-Chromium proof
// lives in test/keystone/route-fulfil.keystone.test.ts.

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { registerGestureRouteTools } from "./gesture-route-tools.js";
import { registerGestureWorkerTools } from "./gesture-worker-tools.js";
import type { Capability } from "../util/capabilities.js";
import type { SessionEntry } from "../session/registry.js";
import type { ToolResponse } from "./host.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

type Precheck = (args: Record<string, unknown>, e: SessionEntry) => ToolResponse | null;

function setup(opts: { evalOn: boolean }) {
  const handlers: Record<string, Handler> = {};
  const prechecks: Record<string, Precheck | undefined> = {};
  const schemas: Record<string, z.ZodRawShape | undefined> = {};
  const routed: Array<Record<string, unknown>> = [];
  const intercepted: Array<Record<string, unknown>> = [];
  const entry = {
    id: "default",
    session: { engine: "chromium", cdp: () => ({}) },
    networkSubstrate: {
      route: async (spec: Record<string, unknown>) => {
        routed.push(spec);
        return {
          kind: "installed",
          key: `* ${String(spec.urlPattern)}`,
          ...(Array.isArray(spec.responses) ? { queued: spec.responses.length } : {}),
          fulfils: spec.allowExecutable ? "all" : "data",
          active: [`* ${String(spec.urlPattern)}`],
        };
      },
      unroute: async () => ({
        kind: "removed",
        removed: ["* **/a"],
        skippedExecutable: 3,
        active: [],
      }),
    },
    workers: {
      addFetchIntercept: async (_cdp: unknown, spec: Record<string, unknown>) => {
        intercepted.push(spec);
        return {
          key: spec.pattern,
          fulfils: spec.allowExecutable ? "all" : "data",
          active: [spec.pattern],
        };
      },
    },
  } as unknown as SessionEntry;
  const active = new Set<Capability>(["read", "navigation", "action", "human"]);
  if (opts.evalOn) active.add("eval");
  const host = {
    z,
    register: (
      name: string,
      def: { byobPrecheck?: Precheck; inputSchema?: z.ZodRawShape },
      handler: Handler,
    ) => {
      handlers[name] = handler;
      prechecks[name] = def.byobPrecheck;
      schemas[name] = def.inputSchema;
    },
    gateCheck: (tool: string, extra?: readonly Capability[], reason?: string) => {
      for (const cap of extra ?? []) {
        if (active.has(cap)) continue;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                tool,
                requiredCapability: cap,
                ...(reason ? { reason } : {}),
              }),
            },
          ],
        };
      }
      return null;
    },
    engineGate: () => null,
    subInterfaceGate: () => null,
    entryFor: async () => entry,
  } as unknown as Parameters<typeof registerGestureRouteTools>[0] &
    Parameters<typeof registerGestureWorkerTools>[0];
  registerGestureRouteTools(host);
  registerGestureWorkerTools(host);
  return { handlers, prechecks, schemas, routed, intercepted, entry };
}

const body = (r: ToolResponse) =>
  JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

const RUN_CONTENT_TYPES = [
  "text/html",
  "text/html; charset=utf-8",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/javascript",
  "application/javascript",
];

describe("route — content type and the eval capability", () => {
  it.each(RUN_CONTENT_TYPES)("refuses contentType %s at install without eval", async (ct) => {
    const { handlers, routed } = setup({ evalOn: false });
    const r = body(await handlers.route!({ urlPattern: "**/x", contentType: ct, body: "x" }));
    expect(r.ok).toBe(false);
    expect(r.requiredCapability).toBe("eval");
    expect(r.reason).toContain(ct);
    expect(routed).toEqual([]);
  });

  it("installs a JSON route without eval and reports fulfils: data", async () => {
    const { handlers, routed } = setup({ evalOn: false });
    const r = body(await handlers.route!({ urlPattern: "**/api/*", body: "{}" }));
    expect(r).toEqual({ ok: true, key: "* **/api/*", fulfils: "data", active: ["* **/api/*"] });
    expect(routed[0]!.allowExecutable).toBe(false);
  });

  it("installs an HTML route with eval and reports fulfils: all", async () => {
    const { handlers, routed } = setup({ evalOn: true });
    const r = body(
      await handlers.route!({ urlPattern: "**/page", contentType: "text/html", body: "<p>" }),
    );
    expect(r.ok).toBe(true);
    expect(r.fulfils).toBe("all");
    expect(routed[0]!.allowExecutable).toBe(true);
  });
});

describe("route_queue — content type and the eval capability", () => {
  it("refuses when any queued response has a script content type", async () => {
    const { handlers, routed } = setup({ evalOn: false });
    const r = body(
      await handlers.route_queue!({
        urlPattern: "**/x",
        responses: [{ body: "{}" }, { body: "x", contentType: "text/javascript" }],
      }),
    );
    expect(r.requiredCapability).toBe("eval");
    expect(routed).toEqual([]);
  });

  it("installs a JSON queue without eval and reports fulfils: data", async () => {
    const { handlers, routed } = setup({ evalOn: false });
    const r = body(
      await handlers.route_queue!({ urlPattern: "**/q", responses: [{ body: "1" }, {}] }),
    );
    expect(r).toEqual({ ok: true, key: "* **/q", queued: 2, fulfils: "data", active: ["* **/q"] });
    expect(routed[0]!.allowExecutable).toBe(false);
  });

  it("passes allowExecutable with eval", async () => {
    const { handlers, routed } = setup({ evalOn: true });
    const r = body(await handlers.route_queue!({ urlPattern: "**/q", responses: [{}] }));
    expect(r.fulfils).toBe("all");
    expect(routed[0]!.allowExecutable).toBe(true);
  });
});

describe("unroute", () => {
  it("reports the skipped-request count the substrate returned", async () => {
    const { handlers } = setup({ evalOn: false });
    const r = body(await handlers.unroute!({}));
    expect(r).toEqual({ ok: true, removed: ["* **/a"], skippedExecutable: 3, active: [] });
  });
});

describe("sw_intercept_fetch — content type and the eval capability", () => {
  it("refuses a script contentType without eval", async () => {
    const { handlers, intercepted } = setup({ evalOn: false });
    const r = body(
      await handlers.sw_intercept_fetch!({
        pattern: "**/app.js",
        response: { body: "x", contentType: "text/javascript" },
      }),
    );
    expect(r.requiredCapability).toBe("eval");
    expect(intercepted).toEqual([]);
  });

  it("refuses a document content type set through headers, in any case", async () => {
    const { handlers, intercepted } = setup({ evalOn: false });
    const r = body(
      await handlers.sw_intercept_fetch!({
        pattern: "**/page",
        response: { body: "<p>", headers: { "Content-Type": "text/html" } },
      }),
    );
    expect(r.requiredCapability).toBe("eval");
    expect(intercepted).toEqual([]);
  });

  it("installs a JSON interceptor without eval and reports fulfils: data", async () => {
    const { handlers, intercepted } = setup({ evalOn: false });
    const r = body(
      await handlers.sw_intercept_fetch!({ pattern: "**/api/**", response: { body: "{}" } }),
    );
    expect(r.ok).toBe(true);
    expect(r.fulfils).toBe("data");
    expect(intercepted[0]!.allowExecutable).toBe(false);
  });

  it("passes allowExecutable with eval", async () => {
    const { handlers, intercepted } = setup({ evalOn: true });
    const r = body(
      await handlers.sw_intercept_fetch!({
        pattern: "**/page",
        response: { body: "<p>", contentType: "text/html" },
      }),
    );
    expect(r.fulfils).toBe("all");
    expect(intercepted[0]!.allowExecutable).toBe(true);
  });

  it("rejects CR/LF/NUL in contentType and header names/values", async () => {
    const { handlers, intercepted } = setup({ evalOn: true });
    for (const response of [
      { body: "{}", contentType: "application/json\r\nX-Test: 1" },
      { body: "{}", headers: { "X-Foo": "bar\r\nContent-Type: text/html" } },
      { body: "{}", headers: { "X-Foo\nBar": "baz" } },
      { body: "{}", headers: { "X-Foo": "baz\0qux" } },
    ]) {
      const r = body(await handlers.sw_intercept_fetch!({ pattern: "**/api/**", response }));
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/CR, LF, or NUL/);
    }
    expect(intercepted).toEqual([]);
  });

  it("rejects header names that are not valid RFC 9110 tokens", async () => {
    const { handlers, intercepted } = setup({ evalOn: true });
    for (const badName of ["", "X Foo", "X-Foo:", "Content-Type ", "X(Foo)"]) {
      const r = body(
        await handlers.sw_intercept_fetch!({
          pattern: "**/api/**",
          response: { body: "{}", headers: { [badName]: "bar" } },
        }),
      );
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/invalid HTTP header name/);
    }
    expect(intercepted).toEqual([]);
  });

  it("refuses executable content types in byobPrecheck before prompting a human", () => {
    const { prechecks, entry } = setup({ evalOn: false });
    const r = prechecks.sw_intercept_fetch!(
      { response: { body: "<p>", headers: { "Content-Type": "text/html" } } },
      entry,
    );
    expect(r).not.toBeNull();
    expect(body(r!).requiredCapability).toBe("eval");
  });
});

describe("route / route_queue — header safety and byobPrecheck", () => {
  it("rejects CR/LF/NUL in contentType on route and route_queue", async () => {
    const { handlers, routed } = setup({ evalOn: true });
    const r1 = body(
      await handlers.route!({
        urlPattern: "**/api/*",
        contentType: "application/json\r\nX-Evil: 1",
        body: "{}",
      }),
    );
    expect(r1.ok).toBe(false);
    expect(String(r1.error)).toMatch(/CR, LF, or NUL/);
    const r2 = body(
      await handlers.route_queue!({
        urlPattern: "**/api/*",
        responses: [{ contentType: "application/json\0" }],
      }),
    );
    expect(r2.ok).toBe(false);
    expect(String(r2.error)).toMatch(/CR, LF, or NUL/);
    expect(routed).toEqual([]);
  });

  it("refuses executable content types in byobPrecheck before prompting a human", () => {
    const { prechecks, entry } = setup({ evalOn: false });
    const r1 = prechecks.route!({ contentType: "text/html" }, entry);
    expect(r1).not.toBeNull();
    expect(body(r1!).requiredCapability).toBe("eval");
    const r2 = prechecks.route_queue!(
      { responses: [{ contentType: "application/json" }, { contentType: "text/javascript" }] },
      entry,
    );
    expect(r2).not.toBeNull();
    expect(body(r2!).requiredCapability).toBe("eval");
  });

  it("constrains HTTP status to integers in [100, 599] on route and route_queue", () => {
    const { schemas } = setup({ evalOn: true });
    const routeSchema = z.object(schemas.route);
    const queueSchema = z.object(schemas.route_queue);
    for (const status of [undefined, 100, 200, 404, 599]) {
      expect(routeSchema.safeParse({ urlPattern: "**/api/*", status }).success).toBe(true);
      expect(
        queueSchema.safeParse({ urlPattern: "**/api/*", responses: [{ status }] }).success,
      ).toBe(true);
    }
    for (const status of [-1, 0, 99, 600, 999, 200.5]) {
      expect(routeSchema.safeParse({ urlPattern: "**/api/*", status }).success).toBe(false);
      expect(
        queueSchema.safeParse({ urlPattern: "**/api/*", responses: [{ status }] }).success,
      ).toBe(false);
    }
  });
});
