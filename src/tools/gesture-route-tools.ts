import { SESSION_ARG } from "./schemas.js";
import type {
  RegisterHost,
  GateHost,
  SessionHost,
  ServerServicesHost,
  ToolResponse,
} from "./host.js";
import type { RouteResult, UnrouteResult } from "../page/network-substrate.js";
import { executableContentTypeReason, isExecutableContentType } from "../page/fulfil-policy.js";
import { errorResult, jsonResult } from "./json-result.js";

/**
 * Request route-mocking tools: route / route_queue / unroute. Per-session canned
 * responses for backend substitution + out-of-order arrival QA. Split out of
 * `gesture-network-tools` by cohesive family (RFC 0004 P3 / D3 SRP); registered
 * through the shared `ToolHost` seam in the same source order.
 *
 * All three go through `NetworkSubstrate` (RFC 0009 P3). They held a
 * `requirePage(e.session)` each, passed to a `RouteRegistry` on the session
 * entry; the registry moved INTO the substrate, because a route is a handler
 * installed on an engine handle and only the substrate holds one. They are also
 * gated on the `network` sub-interface now: interception is protocol-level
 * network work, and on an engine that declares none the old path surfaced
 * `requirePage`'s raw throw as `{ok:false, error}` — a shape indistinguishable
 * from "the route failed".
 */
export function registerGestureRouteTools(
  host: RegisterHost & GateHost & SessionHost & ServerServicesHost,
): void {
  const { z, register, gateCheck, subInterfaceGate, entryFor } = host;

  /** The one renderer for both outcomes. Success is `{ok:true, …, active}`, and
   *  a refusal is the shared engine-refusal envelope (`{ok, error, engine, hint}`),
   *  so a caller classifies "this engine cannot" by the same shape it does
   *  everywhere else. */
  const routeText = (r: RouteResult | UnrouteResult): ToolResponse => {
    if (r.kind === "refusal") {
      return jsonResult({ ok: false, error: r.error, engine: r.engine, hint: r.hint });
    }
    const skipped =
      r.skippedExecutable !== undefined ? { skippedExecutable: r.skippedExecutable } : {};
    if (r.kind === "removed") {
      return jsonResult({ ok: true, removed: r.removed, ...skipped, active: r.active });
    }
    return jsonResult({
      ok: true,
      key: r.key,
      ...(r.queued !== undefined ? { queued: r.queued } : {}),
      fulfils: r.fulfils,
      ...skipped,
      active: r.active,
    });
  };

  /** The capability + header-safety arm both install tools share. A canned
   *  response the page would run is `eval`'s to give, so: a document or script
   *  `contentType` is refused here, at install, with the standard capability
   *  envelope; CR/LF/NUL in `contentType` is rejected (RFC 9110); and
   *  `allowExecutable` tells the substrate whether the route may answer a
   *  document, script or worker request at all. Both read `eval` through
   *  `gateCheck`, the one place a tool file asks about a capability. */
  const fulfilGate = (
    tool: string,
    contentTypes: ReadonlyArray<string | undefined>,
  ): { refusal: ToolResponse } | { allowExecutable: boolean } => {
    const injected = contentTypes.find((ct) => ct !== undefined && /[\r\n\0]/.test(ct));
    if (injected !== undefined) {
      return {
        refusal: jsonResult({
          ok: false,
          error: `${tool}: contentType must not contain CR, LF, or NUL characters`,
        }),
      };
    }
    const executable = contentTypes.find(isExecutableContentType);
    if (executable !== undefined) {
      const refusal = gateCheck(tool, ["eval"], executableContentTypeReason(executable));
      if (refusal) return { refusal };
    }
    return { allowExecutable: gateCheck(tool, ["eval"]) === null };
  };

  const ROUTE_RESPONSE = {
    status: z.number().int().min(100).max(599).optional().describe("HTTP status (default 200)."),
    body: z.string().optional().describe("Response body (default empty)."),
    contentType: z
      .string()
      .optional()
      .describe(
        "Content-Type (default application/json). An HTML, XHTML, SVG or JavaScript type needs the `eval` capability.",
      ),
    delayMs: z
      .number()
      .int()
      .nonnegative()
      .max(60_000)
      .optional()
      .describe("Delay before fulfilling (ms). Use to control arrival order."),
  };

  register(
    "route",
    {
      capability: "action",
      byobPrecheck: ({ contentType }, e) => {
        const fg = fulfilGate("route", [contentType]);
        if ("refusal" in fg) return fg.refusal;
        return subInterfaceGate("route", "network", e);
      },
      description:
        "Intercept requests matching `urlPattern` (a Playwright glob) and answer every match with one canned response, to stand in for a backend in QA. It answers data and static requests (xhr, fetch, eventsource, image, media, font, stylesheet, texttrack, manifest); a matching document, script or worker request goes to the real network unless the server has the `eval` capability (the result's `fulfils` says which applies). Use `route_queue` for different responses per request and `unroute` to remove a route. Per session; dropped when the session closes.",
      inputSchema: {
        urlPattern: z.string().describe("Playwright URL glob, e.g. `**/api/records*`."),
        method: z
          .string()
          .optional()
          .describe(
            "Restrict to this HTTP method; other methods fall through to the real network.",
          ),
        ...ROUTE_RESPONSE,
        ...SESSION_ARG,
      },
    },
    async ({ urlPattern, method, status, body, contentType, delayMs, session }) => {
      const g = gateCheck("route");
      if (g) return g;
      const fg = fulfilGate("route", [contentType]);
      if ("refusal" in fg) return fg.refusal;
      const e = await entryFor(session);
      const sg = subInterfaceGate("route", "network", e);
      if (sg) return sg;
      try {
        return routeText(
          await e.networkSubstrate.route({
            urlPattern,
            method,
            status,
            body,
            contentType,
            delayMs,
            allowExecutable: fg.allowExecutable,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  register(
    "route_queue",
    {
      capability: "action",
      byobPrecheck: ({ responses }, e) => {
        const fg = fulfilGate(
          "route_queue",
          responses.map((r) => r.contentType),
        );
        if ("refusal" in fg) return fg.refusal;
        return subInterfaceGate("route_queue", "network", e);
      },
      description:
        "Intercept `urlPattern` and answer successive matches from `responses[]` (one per request, in order); once the list is used up, matches go to the real network. Each response has its own `delayMs`: give the first a long delay and the second a short one to make responses arrive out of request order (the race-condition case). Like `route`, it answers data and static requests only unless the server has `eval`, and a match it leaves to the network consumes no entry. Use `route` for one fixed response. Per session.",
      inputSchema: {
        urlPattern: z.string().describe("Playwright URL glob, such as `**/api/records*`."),
        method: z
          .string()
          .optional()
          .describe("HTTP method to match, such as GET. Other methods go to the real network."),
        responses: z
          .array(z.object(ROUTE_RESPONSE))
          .min(1)
          .describe("Consumed one per matching request, in order."),
        ...SESSION_ARG,
      },
    },
    async ({ urlPattern, method, responses, session }) => {
      const g = gateCheck("route_queue");
      if (g) return g;
      const fg = fulfilGate(
        "route_queue",
        responses.map((r) => r.contentType),
      );
      if ("refusal" in fg) return fg.refusal;
      const e = await entryFor(session);
      const sg = subInterfaceGate("route_queue", "network", e);
      if (sg) return sg;
      try {
        return routeText(
          await e.networkSubstrate.route({
            urlPattern,
            method,
            responses,
            allowExecutable: fg.allowExecutable,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  register(
    "unroute",
    {
      capability: "action",
      // Not held in an attached session: Removes a route this server installed. The page goes back to its real responses.
      byobConfirm: false,
      description:
        "Remove a route added by `route` or `route_queue`, by `urlPattern` (and `method`). With no `urlPattern` it removes every route this session added. `skippedExecutable` in the result counts the document, script and worker requests the removed routes left to the real network.",
      inputSchema: {
        urlPattern: z.string().optional().describe("Omit to clear ALL of this session's routes."),
        method: z
          .string()
          .optional()
          .describe("HTTP method of the route to remove. Omit to match any method."),
        ...SESSION_ARG,
      },
    },
    async ({ urlPattern, method, session }) => {
      const g = gateCheck("unroute");
      if (g) return g;
      const e = await entryFor(session);
      const sg = subInterfaceGate("unroute", "network", e);
      if (sg) return sg;
      try {
        return routeText(await e.networkSubstrate.unroute({ urlPattern, method }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
