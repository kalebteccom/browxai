// CDP network tap for an "action window" — open before dispatch, close after
// network-idle-ish quiet. Filters out the high-noise/low-signal resource types by
// default (images, fonts, stylesheets, media, beacons); they're still counted in
// the summary's `byType.other` bucket if you want the totals back.
//
// The CDP-bound adapter half of the network slice: these classes/functions read
// Chromium's `Network.*` domain directly. The engine-blind domain shapes + folds
// they emit (NetworkEntry/NetworkSummary/MutationEntry, `foldInteresting`, the
// url-pattern / response-shape helpers) live in the `network-types.ts` leaf, so
// the off-Chromium Playwright twin produces byte-identical egress without a cycle.

import type { CDPSession } from "playwright-core";
import { capMasked, textCutFor } from "../util/frame-cap.js";
import { invariant } from "../util/invariant.js";
import type { SecretRegistry } from "../util/secrets.js";
import {
  type MutationDetail,
  type MutationEntry,
  type NetworkEntry,
  type NetworkSummary,
  extractTopLevelKeys,
  foldInteresting,
  mutationWithoutShape,
  mutationWithShape,
  MAX_BODY_BYTES_TO_PARSE,
  ringMethod,
  ringUrl,
} from "./network-types.js";
import { type OffAllowlistTest, WindowLog, type WindowNetwork } from "./network-window.js";

/** A write-shaped request whose response arrived and whose body has not. */
interface AwaitedBody {
  /** Decoded bytes received so far. */
  bytes: number;
  /** Body complete and small enough: probe it. */
  probe: () => void;
  /** Report the mutation without a response shape. */
  skip: () => void;
}

export class NetworkTap {
  private log: WindowLog<string>;
  /** Mutations waiting for their body to finish, by request id. */
  private bodies = new Map<string, AwaitedBody>();
  private listeners: Array<() => void> = [];
  private enabled = false;
  /** Set by `close()`. An `open()` still waiting on the browser then adds no
   *  listeners, which nothing would remove. */
  private closed = false;

  /** Optional per-session secrets registry. When non-null, every URL +
   *  response-shape key that leaves through `close()` is run through the
   *  egress masking layer in addition to the URL sanitiser. */
  constructor(
    private cdp: CDPSession,
    private secrets: SecretRegistry | null = null,
    private isOffAllowlist?: OffAllowlistTest,
  ) {
    this.log = new WindowLog(secrets, isOffAllowlist);
  }

  async open(): Promise<void> {
    if (!this.enabled) {
      await this.cdp.send("Network.enable");
      this.enabled = true;
    }
    if (this.closed) return;
    this.log = new WindowLog(this.secrets, this.isOffAllowlist);
    this.bodies.clear();

    const onRequest = (e: {
      requestId: string;
      request: { method: string; url: string };
      type?: string;
      redirectResponse?: { status: number };
    }) => {
      // A redirect reuses the id, and its answer arrives only here.
      if (e.redirectResponse) this.log.responded(e.requestId, e.redirectResponse.status);
      this.log.request(e.requestId, {
        method: e.request.method,
        url: e.request.url,
        type: e.type ?? "Other",
      });
    };
    const onResponse = (e: { requestId: string; response: { status: number } }) => {
      const detail = this.log.responded(e.requestId, e.response.status);
      if (detail) this.awaitBody(e.requestId, detail);
    };
    // The body is fetched only once it is complete and known to be small:
    // `getResponseBody` has no size limit, so checking afterwards is too late.
    const onData = (e: { requestId: string; dataLength: number }) => {
      const body = this.bodies.get(e.requestId);
      if (!body) return;
      body.bytes += e.dataLength;
      if (body.bytes > MAX_BODY_BYTES_TO_PARSE) body.skip();
    };
    const onFinished = (e: { requestId: string }) => this.bodies.get(e.requestId)?.probe();
    const onFailed = (e: { requestId: string }) => {
      this.bodies.get(e.requestId)?.skip();
      this.log.failed(e.requestId);
    };

    this.cdp.on("Network.requestWillBeSent", onRequest);
    this.cdp.on("Network.responseReceived", onResponse);
    this.cdp.on("Network.dataReceived", onData);
    this.cdp.on("Network.loadingFinished", onFinished);
    this.cdp.on("Network.loadingFailed", onFailed);
    this.listeners = [
      () => this.cdp.off("Network.requestWillBeSent", onRequest),
      () => this.cdp.off("Network.responseReceived", onResponse),
      () => this.cdp.off("Network.dataReceived", onData),
      () => this.cdp.off("Network.loadingFinished", onFinished),
      () => this.cdp.off("Network.loadingFailed", onFailed),
    ];
  }

  private awaitBody(requestId: string, detail: MutationDetail): void {
    this.log.probe(
      detail,
      new Promise((resolve) => {
        const settle = (entry: MutationEntry | Promise<MutationEntry | null>): void => {
          this.bodies.delete(requestId);
          resolve(entry);
        };
        this.bodies.set(requestId, {
          bytes: 0,
          probe: () => settle(probeMutation(this.cdp, requestId, detail)),
          skip: () => settle(mutationWithoutShape(detail)),
        });
      }),
    );
  }

  /**
   * Stop listening and produce a `{ summary, requests, mutations }` snapshot of
   * the window. `requests` only includes the "interesting" entries (non-noise,
   * non-beacon). Noise still counts toward `summary.byType.other`. `mutations`
   * waits a bounded time for the response-body probes started in the window; a
   * response whose body is still arriving is reported without its shape.
   */
  async close(): Promise<WindowNetwork> {
    this.closed = true;
    for (const off of this.listeners) off();
    this.listeners = [];
    for (const body of [...this.bodies.values()]) body.skip();
    return this.log.close();
  }
}

/**
 * fetch a response body by CDP request id. Gated behind the off-by-
 * default `network-body` capability — full bodies can carry PII / tokens.
 * Bounded (`maxBytes`, default 256 KB). Best-effort: the renderer discards
 * bodies fairly quickly, so this can legitimately fail with "not available".
 */
export async function fetchResponseBody(
  cdp: CDPSession,
  requestId: string,
  maxBytes = 256_000,
  secrets: SecretRegistry | null = null,
): Promise<{
  ok: boolean;
  body?: string;
  base64Encoded?: boolean;
  truncated?: boolean;
  error?: string;
}> {
  try {
    const { body, base64Encoded } = await cdp.send("Network.getResponseBody", { requestId });
    // egress masking. Base64 bodies are not masked here: masking the encoded
    // text would corrupt the body. The tool result pass still replaces a
    // value's own base64 where it appears; anything else is "decode then
    // re-mask on your side", as docs/tool-reference.md states. A text body
    // over the cap is masked before it is cut, so a value that crosses the
    // cut leaves no head.
    // A body within the cap is masked whole (the mask is idempotent).
    const mask = base64Encoded ? null : textCutFor(secrets).mask;
    const capped = capMasked(body, maxBytes, mask, secrets?.maskSlack() ?? 0);
    const truncated = capped.truncated === true;
    const out = mask && !truncated ? mask(capped.payload) : capped.payload;
    return { ok: true, body: out, base64Encoded, ...(truncated ? { truncated: true } : {}) };
  } catch (e) {
    return {
      ok: false,
      error:
        (e instanceof Error ? e.message : String(e)) +
        " — response bodies are short-lived; fetch right after the request, and note bodies aren't retained across navigations.",
    };
  }
}

/**
 * Best-effort mutation-detail probe. Fetches the response body via
 * `Network.getResponseBody`, extracts only the *top-level keys* of the parsed
 * JSON. Returns null on any failure (body discarded, non-JSON, parse error,
 * over-size body) so the caller can simply filter nulls out.
 *
 * Exported for unit tests of the urlPattern / responseShape helpers via
 * `patterniseUrl` / `extractTopLevelKeys`.
 */
async function probeMutation(
  cdp: CDPSession,
  requestId: string,
  detail: MutationDetail,
): Promise<MutationEntry | null> {
  try {
    const { body, base64Encoded } = await cdp.send("Network.getResponseBody", { requestId });
    if (base64Encoded) return mutationWithoutShape(detail);
    if (body.length > MAX_BODY_BYTES_TO_PARSE) return mutationWithoutShape(detail);
    const trimmed = body.trim();
    if (!trimmed) return mutationWithoutShape(detail);
    if (trimmed[0] !== "{" && trimmed[0] !== "[") return mutationWithoutShape(detail);
    const parsed: unknown = JSON.parse(trimmed);
    return mutationWithShape(detail, extractTopLevelKeys(parsed));
  } catch {
    // Body unavailable (already discarded), CDP error, or JSON parse failure.
    // Skip the entry — we'd rather omit than emit something misleading.
    return null;
  }
}

/** The most requests `NetworkBuffer` holds while they wait for a response. A
 *  request leaves that map only on a response or a failure, so a page that
 *  starts requests which never answer (a hung long-poll, a server that holds
 *  the socket) grows it for the life of the session. Past the cap the oldest
 *  pending request is forgotten; if it answers later it is not in the ring. */
export const NETWORK_MAX_PENDING_REQUESTS = 2048;

/**
 * Session-wide ring buffer of network requests. Same shape as NetworkTap but
 * always-on for the lifetime of the session — exposed via the `network_read`
 * MCP tool. Per-action attribution still lives in `ActionResult.network`;
 * this is the "what happened recently across the session" surface.
 */
export class NetworkBuffer {
  private requests = new Map<
    string,
    { method: string; url: string; urlChars?: number; type: string; startedAt: number }
  >();
  private ring: NetworkEntry[] = [];
  /** requestId → entry pointer for the entries currently in `ring`. Lets
   *  `Network.loadingFinished` stamp `bytes` onto the corresponding entry
   *  without a linear scan. Pruned in `push` when an entry is evicted. */
  private byReqId = new Map<string, NetworkEntry>();
  private enabled = false;
  private secrets: SecretRegistry | null = null;

  constructor(
    // CDP is the network-tap substrate today; a later change will port it onto
    // Playwright's request/response events so non-CDP engines are supported.
    // On an engine without CDP (Firefox) the buffer
    // is constructed but never attaches — `recent`/`since` reads return empty
    // until the substrate port lands, rather than throwing at session creation.
    private cdp: CDPSession | undefined,
    private cap = 500,
  ) {
    // L7/L8: the ring cap is the bound that keeps the buffer from growing without
    // limit (the audit's bounded-resource inventory pins it at 500). A
    // non-positive cap would break `push`'s eviction (the ring could never retain
    // an entry, or `shift()` would underflow), so the bound MUST be positive. The
    // default is 500 and the only caller passes nothing, so this holds; the
    // invariant makes the bound's positivity an asserted contract, not an
    // assumption.
    invariant(this.cap > 0, `NetworkBuffer ring cap must be positive, got ${this.cap}`);
  }

  setSecrets(secrets: SecretRegistry): void {
    this.secrets = secrets;
  }

  async attach(): Promise<void> {
    if (this.enabled || !this.cdp) return;
    await this.cdp.send("Network.enable");
    this.enabled = true;
    this.cdp.on(
      "Network.requestWillBeSent",
      (e: {
        requestId: string;
        request: { method: string; url: string };
        type?: string;
        redirectResponse?: { status: number; mimeType?: string };
      }) => {
        // A redirect reuses the id, and its answer arrives only here.
        if (e.redirectResponse) this.answered(e.requestId, e.redirectResponse);
        this.requests.delete(e.requestId);
        // Cut before it is held: the pending map and the ring keep this string.
        this.requests.set(e.requestId, {
          method: ringMethod(e.request.method, this.secrets),
          ...ringUrl(e.request.url, this.secrets),
          type: e.type ?? "Other",
          startedAt: Date.now(),
        });
        if (this.requests.size > NETWORK_MAX_PENDING_REQUESTS) {
          const oldest = this.requests.keys().next();
          if (!oldest.done) this.requests.delete(oldest.value);
        }
      },
    );
    this.cdp.on(
      "Network.responseReceived",
      (e: { requestId: string; response: { status: number; mimeType?: string } }) => {
        const entry = this.answered(e.requestId, e.response);
        // Index the just-pushed entry by requestId so a subsequent
        // `Network.loadingFinished` can stamp the encoded byte size on it
        // without a linear scan. Cleared on eviction (see `push`).
        if (entry) this.byReqId.set(e.requestId, entry);
      },
    );
    this.cdp.on(
      "Network.loadingFinished",
      (e: { requestId: string; encodedDataLength?: number }) => {
        const entry = this.byReqId.get(e.requestId);
        if (!entry) return;
        if (typeof e.encodedDataLength === "number" && e.encodedDataLength >= 0) {
          entry.bytes = e.encodedDataLength;
        }
      },
    );
    this.cdp.on("Network.loadingFailed", (e: { requestId: string }) => {
      const r = this.requests.get(e.requestId);
      if (!r) return;
      this.push({
        method: r.method,
        url: r.url,
        ...(r.urlChars !== undefined ? { urlChars: r.urlChars } : {}),
        type: r.type,
        failed: true,
        ms: Date.now() - r.startedAt,
        requestId: e.requestId,
      });
      this.requests.delete(e.requestId);
    });
  }

  /** Move a pending request into the ring with the answer it got. */
  private answered(
    requestId: string,
    response: { status: number; mimeType?: string },
  ): NetworkEntry | undefined {
    const r = this.requests.get(requestId);
    if (!r) return undefined;
    const entry: NetworkEntry = {
      method: r.method,
      url: r.url,
      ...(r.urlChars !== undefined ? { urlChars: r.urlChars } : {}),
      status: response.status,
      type: r.type,
      ms: Date.now() - r.startedAt,
      requestId,
    };
    if (response.mimeType) entry.mimeType = response.mimeType;
    this.push(entry);
    this.requests.delete(requestId);
    return entry;
  }

  private push(entry: NetworkEntry): void {
    this.ring.push(entry);
    if (this.ring.length > this.cap) {
      const evicted = this.ring.shift();
      // A redirect hop shares its id with the entry indexed after it.
      if (evicted?.requestId && this.byReqId.get(evicted.requestId) === evicted) {
        this.byReqId.delete(evicted.requestId);
      }
    }
    // L7: the ring is bounded — one push evicts at most one entry, so the length
    // is `<= cap` after every push. This is the bounded-buffer property the
    // network surface depends on; asserting it post-eviction makes "the ring
    // never exceeds its cap" a tested invariant rather than a comment.
    invariant(
      this.ring.length <= this.cap,
      `NetworkBuffer ring exceeded cap (${this.ring.length} > ${this.cap})`,
    );
  }

  /** Raw, read-only snapshot of the ring — every entry, no noise/beacon
   *  folding, no egress masking. The masked / bucketed shape used by the
   *  `network_read` tool stays unchanged (see `recent`). This view is for
   *  consumers that need the full set as captured (e.g. `asset_export`
   *  iterating to pick image/font/media responses out of the ring). */
  iter(): readonly NetworkEntry[] {
    return this.ring;
  }

  /** Most-recent N entries; noise + beacons are folded into the `other` bucket of the summary. */
  recent(limit = 50): { summary: NetworkSummary; requests: NetworkEntry[] } {
    // Routed through the shared `foldInteresting` rule (RFC 0004 P3 / D4) — the
    // CDP `NetworkBuffer.recent()` now produces the byte-identical shape the
    // Playwright buffer already did, instead of a fourth inlined copy of the fold.
    return foldInteresting(this.ring.slice(-limit), this.secrets);
  }
}
