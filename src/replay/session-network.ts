// Network + WS/SSE tap for the replay log (RFC 0007). Split out of
// `session.ts` so the orchestrator stays under the file-size budget while the
// tap wiring keeps its own cohesive module — Playwright/CDP boundary casts,
// body-fetch discipline, WS frame cap and SSE URL fallback all in one place.
//
// Parallels `src/page/network-cdp.ts` + `src/page/network-ws.ts` for the same
// reason WsBuffer does: the two rings feed different consumers (the replay
// log here, `ws_read` / `ActionResult` there) and neither is a subscriber on
// the other. Cost is one extra CDP listener per event; benefit is zero
// coupling between hot capture paths.

import type { CDPSession } from "playwright-core";

import { DeadlineError, withDeadline } from "../util/deadline.js";
import { capEventName, EndpointUrls } from "../util/endpoint-urls.js";
import { capFramePayload, type CappedPayload } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import type { AssetStore } from "./artifact.js";
import type { ReplayLog } from "./log.js";
import type { BodyAssetTarget } from "./net-fields.js";
import type { CaptureTier } from "./schema.js";
import {
  netFailedEvent,
  netRequestEvent,
  netResponseEvent,
  wsCloseEvent,
  wsFrameEvent,
  wsOpenEvent,
  type CdpLoadingFailed,
  type CdpRequestWillBeSent,
  type CdpResponseReceived,
  type SourceContext,
} from "./sources.js";

/** Per-frame payload character cap, mirroring `WsBuffer`'s ring in
 *  `src/page/network-ws.ts`. Binary WS streams (video, WebRTC data channels)
 *  can push megabyte frames at rate; without a cap those land raw on the log's
 *  synchronous hot path and either burn the pending-write budget (backpressure
 *  drops) or trip `size-cap` early. Truncation is per frame, not per stream —
 *  the schema's `WsFramePayload.truncated: boolean` records it. A frame over
 *  the cap is masked before it is cut, so a registered value across the cut
 *  leaves no head behind. */
export const WS_MAX_PAYLOAD = 2000;

/** Response bodies read at the same time, and the most responses that wait for a
 *  turn. A response past both is recorded without its body. */
export const REPLAY_MAX_BODY_FETCHES = 6;
export const REPLAY_MAX_WAITING_BODIES = 100;
/** Longest wait for one response body. */
const REPLAY_BODY_FETCH_MS = 5_000;

/** The limit on response bodies in flight. A page can cause any number of
 *  responses at once, and each body is held whole while it is fetched. */
class BodyFetches {
  private active = 0;
  private waiting: Array<(go: boolean) => void> = [];
  private closed = false;
  /** Responses recorded without a body because of the limit or the wait. A body
   *  the browser no longer had is not one of them. */
  omitted = 0;

  constructor(private readonly cdp: CDPSession) {}

  /** The body, or undefined when it is gone, too slow, or past the limit. */
  async fetch(requestId: string): Promise<string | undefined> {
    if (!(await this.turn())) {
      this.omitted++;
      return undefined;
    }
    try {
      return await withDeadline(
        fetchBody(this.cdp, requestId),
        REPLAY_BODY_FETCH_MS,
        "replay-body",
      );
    } catch (err) {
      if (err instanceof DeadlineError) this.omitted++;
      return undefined;
    } finally {
      const next = this.waiting.shift();
      if (next) next(true);
      else this.active--;
    }
  }

  /** Give every waiting response up, so `end()` waits only for reads that have
   *  started. */
  close(): void {
    this.closed = true;
    for (const give of this.waiting.splice(0)) give(false);
  }

  private async turn(): Promise<boolean> {
    if (this.closed) return false;
    if (this.active < REPLAY_MAX_BODY_FETCHES) {
      this.active++;
      return true;
    }
    if (this.waiting.length >= REPLAY_MAX_WAITING_BODIES) return false;
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}

/** Result of `attachReplayNetwork`: the caller's detach hook and the set of
 *  in-flight body fetches `end()` awaits before closing the log. */
export interface NetworkTapHandle {
  detach: () => void;
  pendingBodyFetches: Set<Promise<void>>;
  /** Responses recorded without their body because of the limits above. Final
   *  once the tap is detached and `pendingBodyFetches` has settled. */
  omittedBodies: () => number;
}

export async function attachReplayNetwork(
  cdp: CDPSession,
  ctx: SourceContext,
  rlog: ReplayLog,
  tier: CaptureTier,
  assets?: AssetStore,
): Promise<NetworkTapHandle | undefined> {
  try {
    await cdp.send("Network.enable");
  } catch (err) {
    log.warn("replay.session: Network.enable failed; network stream will be empty", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
  const pendingBodyFetches = new Set<Promise<void>>();
  const bodies = new BodyFetches(cdp);
  const detachHttp = attachHttp(
    cdp,
    ctx,
    rlog,
    bodies,
    tier === "reexecutable" ? { pending: pendingBodyFetches, assets } : null,
  );
  const detachWs = attachWs(cdp, ctx, rlog);
  return {
    pendingBodyFetches,
    omittedBodies: () => bodies.omitted,
    detach: () => {
      detachHttp();
      detachWs();
    },
  };
}

function isLogCapTripped(rlog: ReplayLog): boolean {
  const tr = rlog.truncated;
  return tr !== undefined && tr.reason !== "backpressure";
}

function attachHttp(
  cdp: CDPSession,
  ctx: SourceContext,
  rlog: ReplayLog,
  bodies: BodyFetches,
  /** Null when the tier records no bodies. */
  bodyCapture: { pending: Set<Promise<void>>; assets?: AssetStore } | null,
): () => void {
  const onRequest = (payload: unknown): void => {
    rlog.append(netRequestEvent(ctx, payload as CdpRequestWillBeSent));
  };
  const onResponse = (payload: unknown): void => {
    const e = payload as CdpResponseReceived;
    // Stamp `t` when the response arrived, not when the body fetch resolves —
    // otherwise `net/response` is timestamp-skewed from its own `net/request`
    // and the player renders responses out of order relative to requests.
    const wallMs = Date.now();
    if (!bodyCapture || isLogCapTripped(rlog)) {
      rlog.append(netResponseEvent(ctx, e, { wallMs }));
      return;
    }
    // Track the promise: `end()` awaits it so an in-flight fetch that resolved
    // after the log closed cannot land its append on a shut handle.
    const p: Promise<void> = bodies
      .fetch(e.requestId)
      .then((body) => {
        let stagedBytes: Buffer | undefined;
        const opts: { body?: string; wallMs: number; assets?: BodyAssetTarget } = { wallMs };
        if (body !== undefined) opts.body = body;
        if (bodyCapture.assets) {
          opts.assets = (bytes) => {
            stagedBytes = bytes;
          };
        }
        const ev = netResponseEvent(ctx, e, opts);
        if (rlog.append(ev) !== false && stagedBytes && bodyCapture.assets) {
          bodyCapture.assets.add(stagedBytes);
        }
      })
      .finally(() => {
        bodyCapture.pending.delete(p);
      });
    bodyCapture.pending.add(p);
  };
  const onFailed = (payload: unknown): void => {
    rlog.append(netFailedEvent(ctx, payload as CdpLoadingFailed));
  };
  cdp.on("Network.requestWillBeSent", onRequest);
  cdp.on("Network.responseReceived", onResponse);
  cdp.on("Network.loadingFailed", onFailed);
  return (): void => {
    cdp.off("Network.requestWillBeSent", onRequest);
    cdp.off("Network.responseReceived", onResponse);
    cdp.off("Network.loadingFailed", onFailed);
    bodies.close();
  };
}

/** Mirror the network-ws.ts CDP tap onto the replay log. Three
 *  disciplines mirror WsBuffer: the per-frame cap (`WS_MAX_PAYLOAD`) so a
 *  binary stream cannot burn the log's pending-write budget on the sync hot
 *  path; and the SSE URL fallback via `Network.requestWillBeSent` —
 *  `webSocketCreated` never fires for EventSource, so without this every SSE
 *  frame ships with an empty `url` and the panel collapses every endpoint's
 *  stream into one unnamed row; and the shared caps on endpoint URLs, open
 *  connections and event names (`util/endpoint-urls.ts`). */
function attachWs(cdp: CDPSession, ctx: SourceContext, rlog: ReplayLog): () => void {
  const mask = (t: string): string => ctx.redact.mask(t);
  const urls = new EndpointUrls(() => mask);
  const trunc = (s: string): CappedPayload => capFramePayload(s, WS_MAX_PAYLOAD, mask);
  const onCreated = (payload: unknown): void => {
    const e = payload as { requestId: string; url: string };
    urls.track(e.requestId, e.url);
    rlog.append(wsOpenEvent(ctx, { requestId: e.requestId, url: urls.of(e.requestId) }));
  };
  const onRequestForSse = (payload: unknown): void => {
    const e = payload as { requestId: string; request: { url: string }; type?: string };
    if (e.type === "EventSource") urls.track(e.requestId, e.request.url);
  };
  const onFrame =
    (dir: "sent" | "recv") =>
    (payload: unknown): void => {
      const e = payload as {
        requestId: string;
        response: { opcode: number; payloadData: string };
      };
      const capped = trunc(e.response.payloadData ?? "");
      rlog.append(
        wsFrameEvent(ctx, {
          requestId: e.requestId,
          url: urls.of(e.requestId),
          dir,
          kind: "ws",
          opcode: e.response.opcode,
          ...capped,
        }),
      );
    };
  const onSse = (payload: unknown): void => {
    const e = payload as { requestId: string; eventName?: string; data: string };
    const capped = trunc(e.data ?? "");
    rlog.append(
      wsFrameEvent(ctx, {
        requestId: e.requestId,
        url: urls.of(e.requestId),
        dir: "recv",
        kind: "sse",
        ...(e.eventName ? { event: capEventName(e.eventName, mask) } : {}),
        ...capped,
      }),
    );
  };
  const onClosed = (payload: unknown): void => {
    const e = payload as { requestId: string };
    urls.forget(e.requestId);
    rlog.append(wsCloseEvent(ctx, { requestId: e.requestId }));
  };
  // An event stream has no close event of its own: its request ends.
  const onEnded = (payload: unknown): void => {
    urls.forget((payload as { requestId: string }).requestId);
  };
  const sent = onFrame("sent");
  const recv = onFrame("recv");
  cdp.on("Network.requestWillBeSent", onRequestForSse);
  cdp.on("Network.webSocketCreated", onCreated);
  cdp.on("Network.webSocketFrameSent", sent);
  cdp.on("Network.webSocketFrameReceived", recv);
  cdp.on("Network.eventSourceMessageReceived", onSse);
  cdp.on("Network.webSocketClosed", onClosed);
  cdp.on("Network.loadingFinished", onEnded);
  cdp.on("Network.loadingFailed", onEnded);
  return (): void => {
    cdp.off("Network.requestWillBeSent", onRequestForSse);
    cdp.off("Network.webSocketCreated", onCreated);
    cdp.off("Network.webSocketFrameSent", sent);
    cdp.off("Network.webSocketFrameReceived", recv);
    cdp.off("Network.eventSourceMessageReceived", onSse);
    cdp.off("Network.webSocketClosed", onClosed);
    cdp.off("Network.loadingFinished", onEnded);
    cdp.off("Network.loadingFailed", onEnded);
  };
}

async function fetchBody(cdp: CDPSession, requestId: string): Promise<string | undefined> {
  const r = (await cdp.send("Network.getResponseBody", { requestId })) as {
    body: string;
    base64Encoded?: boolean;
  };
  if (!r) return undefined;
  return r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body;
}
