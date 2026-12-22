// Engine-blind network domain — the shapes and pure helpers the network slice
// is built on, with no CDP/Playwright binding. The CDP tap (`network-cdp.ts`)
// and the Playwright-events twin (`network-playwright.ts`) both import this leaf
// so their egress shapes are byte-identical; this file is the one place the
// summary fold, the resourceType reconciliation, the url-pattern, and the
// response-shape extraction rules live.

import { createHash } from "node:crypto";
import type { SecretRegistry } from "../util/secrets.js";
import { capMasked, textCutFor } from "../util/frame-cap.js";
import { patternisePath } from "../util/url-sanitizer.js";
import { maskedText, maskedUrl } from "./network-mask.js";

export interface NetworkEntry {
  method: string;
  url: string;
  status?: number;
  type: string;
  ms?: number;
  failed?: boolean;
  /** CDP request id — the handle `network_body` resolves. Short-lived:
   *  the renderer discards bodies fairly quickly, so fetch soon after. */
  requestId?: string;
  /** Best-effort response `Content-Type` from CDP `Network.responseReceived`
   *  (`response.mimeType`). Absent on failed requests, attached pre-response,
   *  or non-HTTP transports. Captured for downstream filtering / asset export;
   *  NOT emitted on the `network_read` egress (which only surfaces the type
   *  bucket). */
  mimeType?: string;
  /** Best-effort encoded byte size from CDP `Network.loadingFinished`
   *  (`encodedDataLength`). Absent on requests that haven't finished or where
   *  the loadingFinished event hasn't landed yet. Captured for downstream
   *  filtering / asset export. */
  bytes?: number;
  /** Length of the request URL when it was over `NETWORK_MAX_URL_CHARS` and
   *  `url` holds its masked head only. */
  urlChars?: number;
}

/** The most characters of a request URL a network ring entry keeps. A page
 *  picks its URLs, `data:` URLs included, up to Chromium's 2 MB each, and the
 *  ring holds 500 entries. */
export const NETWORK_MAX_URL_CHARS = 8 * 1024;

/** The URL a ring entry keeps. A URL over `max` characters is masked,
 *  cut, and marked with a short hash of the whole URL, so two long URLs that
 *  share a head stay apart; `urlChars` then records the full length. */
export function ringUrl(
  url: string,
  secrets: SecretRegistry | null,
  max = NETWORK_MAX_URL_CHARS,
): { url: string; urlChars?: number } {
  if (url.length <= max) return { url };
  const cut = textCutFor(secrets);
  const { payload } = capMasked(url, max, cut.mask, cut.slack);
  // Hashed masked, so the hash of a URL carrying a registered value matches
  // nothing the agent could not already see.
  const hash = createHash("sha256")
    .update(cut.mask ? cut.mask(url) : url)
    .digest("hex")
    .slice(0, 12);
  return { url: `${payload}…[url cut, sha256:${hash}]`, urlChars: url.length };
}

/** The most characters of a request method a network entry keeps. `fetch` takes
 *  any token as a method, of any length. */
const NETWORK_MAX_METHOD_CHARS = 32;

/** The method a network entry keeps, masked and cut when it is over the cap. */
export function ringMethod(method: string, secrets: SecretRegistry | null): string {
  const cut = textCutFor(secrets);
  const { payload, truncated } = capMasked(method, NETWORK_MAX_METHOD_CHARS, cut.mask, cut.slack);
  return truncated ? `${payload}…` : payload;
}

export interface NetworkSummary {
  total: number;
  byType: Record<string, number>;
  failed: number;
}

/** The session-wide HTTP ring surface the tools above the engine seam consume
 *  (network_read, asset_export, session_metrics). Both the CDP `NetworkBuffer`
 *  and the Playwright `PlaywrightNetworkBuffer` satisfy it, so the NetworkSubstrate
 *  exposes this engine-blind shape rather than a concrete class. */
export interface SessionNetworkRing {
  setSecrets(secrets: SecretRegistry): void;
  iter(): readonly NetworkEntry[];
  recent(limit?: number): { summary: NetworkSummary; requests: NetworkEntry[] };
}

/** The session-wide WS/SSE ring surface the tools above the engine seam consume
 *  (ws_read; the action window's `wsFrames` slice). Both `WsBuffer` and
 *  `PlaywrightWsBuffer` satisfy it. */
export interface SessionWsRing {
  setSecrets(secrets: SecretRegistry): void;
  recent(limit?: number, urlPattern?: string): { total: number; frames: WsFrame[] };
  since(ts: number, cap?: number): WsFrame[];
}

/** bounded summary of a write-shaped request whose response landed in the
 *  action window. `responseShape` is the *top-level keys* of the parsed JSON
 *  response — no values, no nested keys. `urlPattern` strips the query string
 *  and replaces id-shaped path segments (numeric / UUID / hex) with `:id`. */
export interface MutationEntry {
  method: string;
  urlPattern: string;
  status: number;
  ok: boolean;
  /** Top-level object keys of the JSON response (or first-element keys for an
   *  array response). Capped at 20 entries. Absent for non-JSON bodies. */
  responseShape?: string[];
  durationMs?: number;
}

export const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_RESPONSE_SHAPE_KEYS = 20;
export const MAX_BODY_BYTES_TO_PARSE = 256_000; // skip parsing huge bodies; ~256KB JSON ceiling

const NOISE_TYPES = new Set(["Image", "Font", "Stylesheet", "Media", "Manifest"]);
const BEACON_HINTS = ["beacon", "/collect", "analytics", "gtag", "doubleclick", "pixel"];

function isBeacon(url: string): boolean {
  const lower = url.toLowerCase();
  return BEACON_HINTS.some((h) => lower.includes(h));
}

/** Map Playwright's `request.resourceType()` (lowercase, a slightly coarser
 *  taxonomy) onto the CDP-capitalised type names the CDP tap emits, so the
 *  noise-fold (`NOISE_TYPES`) + `byType` summary buckets are identical in shape
 *  across engines. The resourceType nuance to be aware of: a few
 *  CDP types (`Ping`, `CSPViolationReport`, `Preflight`, …) have no Playwright
 *  equivalent and fold into `Other`; `xhr`/`fetch` both map to their CDP forms.
 *  This is the only place engine resourceType skew is reconciled. */
const PW_RESOURCE_TYPE: Readonly<Record<string, string>> = {
  document: "Document",
  stylesheet: "Stylesheet",
  image: "Image",
  media: "Media",
  font: "Font",
  script: "Script",
  texttrack: "TextTrack",
  xhr: "XHR",
  fetch: "Fetch",
  eventsource: "EventSource",
  websocket: "WebSocket",
  manifest: "Manifest",
  other: "Other",
};
/** Exported for unit tests of the cross-engine resourceType reconciliation. */
export function cdpTypeFromPlaywright(resourceType: string): string {
  return PW_RESOURCE_TYPE[resourceType] ?? "Other";
}

/** Whether a request is listed on its own. Noise types and beacons are not. */
export function isListedRequest(e: { type: string; url: string }): boolean {
  return e.type !== "other" && !NOISE_TYPES.has(e.type) && !isBeacon(e.url);
}

/** Count one entry into `summary`. Returns whether it is an "interesting" one:
 *  noise and beacon entries count under `byType.other` and are not listed. */
export function tallyRequest(summary: NetworkSummary, e: NetworkEntry): boolean {
  const listed = isListedRequest(e);
  const bucket = listed ? e.type : "other";
  summary.total += 1;
  summary.byType[bucket] = (summary.byType[bucket] ?? 0) + 1;
  if (e.failed) summary.failed += 1;
  return listed;
}

/** Fold a finished-entry list into the `{summary, requests}` the network_read /
 *  action-tap egress emits: noise/beacon entries collapse into `summary.byType
 *  .other` (and stay out of `requests`), failures count toward `summary.failed`,
 *  and the surviving "interesting" entries have their URL masked at egress. This
 *  is the EXACT logic the CDP `NetworkTap.close()` / `NetworkBuffer.recent()`
 *  loops run inline; extracted so the Playwright-event buffers/tap produce a
 *  byte-identical shape without duplicating the rule. */
export function foldInteresting(
  entries: readonly NetworkEntry[],
  secrets: SecretRegistry | null,
): { summary: NetworkSummary; requests: NetworkEntry[] } {
  const summary: NetworkSummary = { total: 0, byType: {}, failed: 0 };
  const interesting: NetworkEntry[] = [];
  for (const e of entries) {
    if (tallyRequest(summary, e)) interesting.push({ ...e, url: maskedUrl(e.url, secrets) });
  }
  return { summary, requests: interesting };
}

/** The request/response detail describing one mutation, threaded as a single
 *  group so the probe signatures stay within the param budget (the CDP and
 *  Playwright probes both carry the same four fields alongside their transport
 *  handle). */
export interface MutationDetail {
  method: string;
  url: string;
  status: number;
  durationMs: number;
}

export function mutationWithoutShape(detail: MutationDetail): MutationEntry {
  return {
    method: detail.method,
    urlPattern: patterniseUrl(detail.url),
    status: detail.status,
    ok: true,
    durationMs: detail.durationMs,
  };
}

/** Build a mutation entry, attaching the response shape only when non-empty —
 *  the success path shared by the CDP and Playwright probes. */
export function mutationWithShape(
  detail: MutationDetail,
  responseShape: string[] | null,
): MutationEntry {
  const entry = mutationWithoutShape(detail);
  if (responseShape && responseShape.length > 0) entry.responseShape = responseShape;
  return entry;
}

/**
 * Strip the query string and replace id-shaped path segments with `:id`. Keeps
 * the route stable across requests for the same logical endpoint without
 * leaking the specific record id in the result.
 *
 * Exported for unit tests.
 */
export function patterniseUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  return `${u.origin}${patternisePath(u.pathname)}`;
}

/**
 * Extract the top-level keys of a parsed JSON body. For an object, returns
 * `Object.keys()`. For an array of objects, returns the first element's keys
 * (prefixed with `[].` to signal array shape). Returns null otherwise.
 *
 * Capped at MAX_RESPONSE_SHAPE_KEYS entries. Exported for unit tests.
 */
export function extractTopLevelKeys(parsed: unknown): string[] | null {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return Object.keys(parsed).slice(0, MAX_RESPONSE_SHAPE_KEYS);
  }
  if (
    Array.isArray(parsed) &&
    parsed.length > 0 &&
    parsed[0] &&
    typeof parsed[0] === "object" &&
    !Array.isArray(parsed[0])
  ) {
    return Object.keys(parsed[0] as Record<string, unknown>)
      .slice(0, MAX_RESPONSE_SHAPE_KEYS)
      .map((k) => `[].${k}`);
  }
  return null;
}

export interface WsFrame {
  /** WS/SSE endpoint URL (best-effort — empty if the create event was missed). */
  url: string;
  dir: "sent" | "recv";
  kind: "ws" | "sse";
  /** WS opcode (1=text, 2=binary, 8=close, 9=ping, 10=pong). Absent for SSE. */
  opcode?: number;
  /** SSE event name when present (`eventName` from CDP), cut at 256 characters. */
  event?: string;
  /** Payload, truncated to `maxPayload` chars. */
  payload: string;
  truncated?: boolean;
  ts: number;
}

/** Egress sanitizer for a WS/SSE frame: redact the endpoint url, any url
 *  substrings inside the payload (a stream payload can echo a credentialled
 *  URL too), and any registered-secret real-values that landed in the
 *  payload (chat / multiplayer / live-dashboard broadcasts routinely echo
 *  the auth blob the client sent). Returns a copy — the ring keeps raw
 *  frames for url filtering. */
export function sanitizeFrame(f: WsFrame, secrets: SecretRegistry | null): WsFrame {
  return {
    ...f,
    url: maskedUrl(f.url, secrets),
    ...(f.event !== undefined ? { event: maskedText(f.event, secrets) } : {}),
    payload: maskedText(f.payload, secrets),
  };
}
