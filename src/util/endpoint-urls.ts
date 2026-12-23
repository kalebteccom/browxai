// Caps on the page-picked strings a WebSocket or event-stream capture keeps next
// to its payloads: the endpoint URL and the event name. A payload has a cap of
// its own (`capFramePayload`); these two were kept whole beside it.

import { capFramePayload, type Mask } from "./frame-cap.js";

/** The most open WebSocket / EventSource endpoints a capture remembers, and
 *  the most characters of each endpoint URL it keeps. A page opens and closes
 *  sockets as often as it likes and picks the URLs, up to Chromium's 2 MB. */
export const WS_MAX_TRACKED_URLS = 256;
export const WS_MAX_URL_CHARS = 8 * 1024;
/** The most characters of a server-sent event's name. */
export const WS_MAX_EVENT_NAME_CHARS = 256;

function capMarked(raw: string, max: number, mask: Mask | null): string {
  const { payload, truncated } = capFramePayload(raw, max, mask);
  return truncated ? `${payload}…` : payload;
}

/** An endpoint URL, masked and cut when it is over `WS_MAX_URL_CHARS`. */
export function capEndpointUrl(url: string, mask: Mask | null): string {
  return capMarked(url, WS_MAX_URL_CHARS, mask);
}

/** An event name, masked and cut when it is over `WS_MAX_EVENT_NAME_CHARS`. */
export function capEventName(name: string, mask: Mask | null): string {
  return capMarked(name, WS_MAX_EVENT_NAME_CHARS, mask);
}

/** Request id → endpoint URL, for the connections that are open. A frame event
 *  names only the request. Past the cap the oldest connection is forgotten. */
export class EndpointUrls {
  private readonly urls = new Map<string, string>();

  /** `mask` is asked for on each use: a secret can be registered later. */
  constructor(private readonly mask: () => Mask | null) {}

  track(requestId: string, url: string): void {
    this.urls.delete(requestId);
    this.urls.set(requestId, capEndpointUrl(url, this.mask()));
    if (this.urls.size > WS_MAX_TRACKED_URLS) {
      const oldest = this.urls.keys().next();
      if (!oldest.done) this.urls.delete(oldest.value);
    }
  }

  /** The URL of an open connection, or an empty string. */
  of(requestId: string): string {
    return this.urls.get(requestId) ?? "";
  }

  forget(requestId: string): void {
    this.urls.delete(requestId);
  }
}
