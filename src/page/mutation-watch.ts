// The `network-mutation` trigger of `screenshot_on`: fire when a write-shaped
// request (POST, PUT, PATCH, DELETE) is answered with a 2xx.

import type { CDPSession } from "playwright-core";
import { MUTATION_METHODS } from "./network-types.js";

/** Call `onFire` on each mutation until the returned function is called. Only writes
 *  still waiting for an answer are remembered: a page can start any number of reads,
 *  and requests that never get a response, while the watch runs. */
export function watchMutations(cdp: CDPSession, onFire: () => void): () => void {
  const waiting = new Set<string>();
  const onRequest = (e: { requestId: string; request: { method: string } }): void => {
    // A redirect reuses the request id, and can turn a POST into a GET.
    if (MUTATION_METHODS.has(e.request.method)) waiting.add(e.requestId);
    else waiting.delete(e.requestId);
  };
  const onResponse = (e: { requestId: string; response: { status: number } }): void => {
    if (!waiting.delete(e.requestId)) return;
    if (e.response.status >= 200 && e.response.status < 300) onFire();
  };
  const onFailed = (e: { requestId: string }): void => {
    waiting.delete(e.requestId);
  };
  // CDP Network is usually on already; a second enable changes nothing.
  void cdp.send("Network.enable").catch(() => undefined);
  cdp.on("Network.requestWillBeSent", onRequest);
  cdp.on("Network.responseReceived", onResponse);
  cdp.on("Network.loadingFailed", onFailed);
  return () => {
    cdp.off("Network.requestWillBeSent", onRequest);
    cdp.off("Network.responseReceived", onResponse);
    cdp.off("Network.loadingFailed", onFailed);
  };
}
