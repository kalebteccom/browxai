// Scoped network route mocking — capability `action`.
//
// Race-condition QA needs to make backend responses arrive in a controlled
// (often out-of-request) order, or substitute a canned response. Rather than
// app-specific `eval_js` monkey-patching, this drives Playwright's own
// `page.route` interception, per-session and torn down with the session.
//
// `route` fulfils every match with one canned response (optional delay).
// `route_queue` fulfils successive matches from a list — each entry with its
// own delay, so e.g. response #2 (delay 0) can land before response #1
// (delay 400) — the exact "responses out of request order" failure class.
//
// Both answer data and static requests only (`fulfil-policy.ts`). A matching
// document, script or worker request goes to the real network and is counted
// per route, unless the spec carries `allowExecutable`.

import type { Page, Route } from "playwright-core";
import { log } from "../util/logging.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";
import { isDataResourceType } from "./fulfil-policy.js";
import type {
  RouteInstalled,
  RouteQueueSpec,
  RouteResponse,
  RouteSelector,
  RouteSpec,
  UnrouteResult,
} from "./route-types.js";

// The spec/result vocabulary is plain data and lives above this module, in
// `route-types.ts`, so `NetworkSubstrate.route` can name it without reaching
// playwright-core. Re-exported here because this is where every existing importer
// looks for it. (RFC 0009 P3.)
export type {
  RouteResponse,
  RouteSpec,
  RouteQueueSpec,
  RouteSelector,
  RouteInstalled,
  RouteRemoved,
  RouteRefusal,
  RouteResult,
  UnrouteResult,
} from "./route-types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MAX_DELAY_MS = 60_000;

function keyOf(urlPattern: string, method?: string): string {
  return `${(method ?? "*").toUpperCase()} ${urlPattern}`;
}

async function fulfil(route: Route, r: RouteResponse): Promise<void> {
  if (r.delayMs && r.delayMs > 0) await sleep(Math.min(r.delayMs, MAX_DELAY_MS));
  await route.fulfill({
    status: r.status ?? 200,
    contentType: r.contentType ?? "application/json",
    body: r.body ?? "",
  });
}

/** Run a route handler so that it never rejects. Playwright awaits it from an event
 *  with no catch, so a rejection would be an unhandled one and end the server: a
 *  browser that refuses the canned response (a status it does not accept), or a page
 *  that closed under a delayed one. The request then fails in the page. */
export async function answerRoute(route: Route, answer: () => Promise<void>): Promise<void> {
  try {
    await answer();
  } catch (err) {
    log.warn("route: could not answer a request, so it was aborted", {
      error: sanitizeUrlsInText(err instanceof Error ? err.message : String(err)),
    });
    await route.abort().catch(() => undefined);
  }
}

interface ActiveRoute {
  url: string;
  handler: (route: Route) => Promise<void>;
  /** Matches this route left to the real network because their resource type
   *  is one the page runs and the spec did not carry `allowExecutable`. */
  skippedExecutable: number;
}

/** What `add` / `addQueue` report. `replacedSkipped` is the skip count of a
 *  route this install replaced on the same key, when it had any. */
interface AddResult {
  key: string;
  replacedSkipped: number;
}

/** Per-session registry of active route interceptions. Routes are also
 *  discarded when the session's browser context closes; this exists for
 *  `unroute` (mid-session clearing) and audit. */
export class RouteRegistry {
  private routes = new Map<string, ActiveRoute>();
  /** The last install or removal queued on each key still in flight. */
  private pending = new Map<string, Promise<unknown>>();

  /** Run `op` after everything already queued on `key`, so two installs on one
   *  key cannot both register a handler with only one of them tracked. A failed
   *  `op` rejects its own caller and the queue moves on. */
  private serialized<T>(key: string, op: () => Promise<T>): Promise<T> {
    const run = (this.pending.get(key) ?? Promise.resolve()).then(op);
    const settled: Promise<unknown> = run
      .catch(() => undefined)
      .then(() => {
        if (this.pending.get(key) === settled) this.pending.delete(key);
      });
    this.pending.set(key, settled);
    return run;
  }

  /** Install `respond` behind the two checks every route shares: the optional
   *  method filter, then the resource-type rule. `respond` runs only for a
   *  request the route may answer, so a queue consumes no entry on a skip. */
  private async install(
    page: Page,
    spec: RouteSpec | RouteQueueSpec,
    respond: (route: Route) => Promise<void>,
  ): Promise<AddResult> {
    const key = keyOf(spec.urlPattern, spec.method);
    return this.serialized(key, () => this.replace(page, key, spec, respond));
  }

  private async replace(
    page: Page,
    key: string,
    spec: RouteSpec | RouteQueueSpec,
    respond: (route: Route) => Promise<void>,
  ): Promise<AddResult> {
    // Replace any prior route on the same key.
    const replacedSkipped = await this.removeByKey(page, key);
    const entry: ActiveRoute = {
      url: spec.urlPattern,
      skippedExecutable: 0,
      handler: (route: Route): Promise<void> =>
        answerRoute(route, async () => {
          const request = route.request();
          if (spec.method && request.method().toUpperCase() !== spec.method.toUpperCase()) {
            return route.fallback();
          }
          if (!spec.allowExecutable && !isDataResourceType(request.resourceType())) {
            entry.skippedExecutable++;
            return route.fallback();
          }
          await respond(route);
        }),
    };
    await page.route(spec.urlPattern, entry.handler);
    this.routes.set(key, entry);
    return { key, replacedSkipped: replacedSkipped ?? 0 };
  }

  /** Single canned response for every matching request. */
  async add(page: Page, spec: RouteSpec): Promise<AddResult> {
    return this.install(page, spec, (route) => fulfil(route, spec));
  }

  /** Successive matches consume successive responses; once the list is
   *  exhausted, matches fall through to the real network. */
  async addQueue(page: Page, spec: RouteQueueSpec): Promise<AddResult & { queued: number }> {
    let i = 0;
    const r = await this.install(page, spec, async (route) => {
      const next = spec.responses[i++];
      if (!next) return route.fallback();
      await fulfil(route, next);
    });
    return { ...r, queued: spec.responses.length };
  }

  /** Remove the route on `key`. Returns its skip count, or undefined when no
   *  route was registered there. */
  private async removeByKey(page: Page, key: string): Promise<number | undefined> {
    const e = this.routes.get(key);
    if (!e) return undefined;
    await page.unroute(e.url, e.handler).catch(() => undefined);
    this.routes.delete(key);
    return e.skippedExecutable;
  }

  /** Remove one route (by urlPattern[+method]) or, when no pattern is given,
   *  every route this session registered. Returns the removed keys and the
   *  skip count summed over them. */
  async remove(
    page: Page,
    sel: { urlPattern?: string; method?: string },
  ): Promise<{ removed: string[]; skippedExecutable: number }> {
    // A clear also covers keys whose install is still in flight.
    const keys = sel.urlPattern
      ? [keyOf(sel.urlPattern, sel.method)]
      : [...new Set([...this.routes.keys(), ...this.pending.keys()])];
    const removed: string[] = [];
    let skippedExecutable = 0;
    // Queued on every key before the first await, so a later install runs after.
    const skips = await Promise.all(
      keys.map((k) => this.serialized(k, () => this.removeByKey(page, k))),
    );
    skips.forEach((skipped, i) => {
      if (skipped === undefined) return;
      removed.push(keys[i]!);
      skippedExecutable += skipped;
    });
    return { removed, skippedExecutable };
  }

  list(): string[] {
    return [...this.routes.keys()];
  }
}

/** Install one interception and report the session's route list after it. The
 *  two bodies the `route` / `route_queue` handlers ran inline, lifted here so
 *  BOTH Playwright network substrates delegate to one copy instead of carrying
 *  the same eight lines twice. (RFC 0009 P3.) */
export async function installRoute(
  routes: RouteRegistry,
  page: Page,
  spec: RouteSpec | RouteQueueSpec,
): Promise<RouteInstalled> {
  if ("responses" in spec) {
    return installed(routes, spec, await routes.addQueue(page, spec));
  }
  return installed(routes, spec, await routes.add(page, spec));
}

function installed(
  routes: RouteRegistry,
  spec: RouteSpec | RouteQueueSpec,
  r: AddResult & { queued?: number },
): RouteInstalled {
  return {
    kind: "installed",
    key: r.key,
    ...(r.queued !== undefined ? { queued: r.queued } : {}),
    fulfils: spec.allowExecutable ? "all" : "data",
    ...(r.replacedSkipped > 0 ? { skippedExecutable: r.replacedSkipped } : {}),
    active: routes.list(),
  };
}

/** Remove one interception (or all of this session's) and report what is left. */
export async function removeRoute(
  routes: RouteRegistry,
  page: Page,
  sel: RouteSelector,
): Promise<UnrouteResult> {
  const r = await routes.remove(page, sel);
  return {
    kind: "removed",
    removed: r.removed,
    ...(r.skippedExecutable > 0 ? { skippedExecutable: r.skippedExecutable } : {}),
    active: routes.list(),
  };
}
