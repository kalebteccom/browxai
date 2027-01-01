// The Chromium frame source for the live view: CDP `Page.startScreencast` on the
// session's own CDP handle. Frames are handed to the hub as they arrive and the
// browser's own ack is left to the hub, which holds it to pace the stream.
//
// Nothing here logs a frame, keeps one, or writes one anywhere. A CDP failure
// is passed up as it is thrown, and the hub reports a code, never the message.

import type { CDPSession } from "playwright-core";
import type { ViewFrame, ViewHandle, ViewSource } from "./operator-view-hub.js";

/** Upper bound on a single CDP start/stop call so a wedged page cannot hang the hub. */
export const CDP_CALL_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  // Swallow late rejections if the timeout wins the race.
  promise.catch(() => undefined);
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

// Built outside the frame listener so the ack closure cannot retain frame data.
function makeFrameAck(cdp: CDPSession, sessionId: number, isStopped: () => boolean): () => void {
  let acked = false;
  return () => {
    if (acked || isStopped()) return;
    acked = true;
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {
      // The page closed between the frame and its ack.
    });
  };
}

/** `getCdp` is read at each start, so a stream restarted after the session's
 *  browser was rebuilt binds to the live handle. */
export function cdpViewSource(getCdp: () => CDPSession | undefined): ViewSource {
  return {
    async start(picture, onFrame, onClosed): Promise<ViewHandle> {
      const cdp = getCdp();
      if (!cdp) throw new Error("no CDP handle");
      let stopped = false;
      const detach = (): void => {
        cdp.off("Page.screencastFrame", listener);
        cdp.off("close", closed);
      };
      const listener = (ev: { data?: unknown; sessionId?: unknown }): void => {
        if (stopped) return;
        if (!ev || typeof ev.data !== "string" || ev.data.length === 0) return;
        if (!Number.isInteger(ev.sessionId)) return;
        const { data, sessionId } = ev as { data: string; sessionId: number };
        const frame: ViewFrame = {
          data,
          ack: makeFrameAck(cdp, sessionId, () => stopped),
        };
        onFrame(frame);
      };
      // The CDP session closes with its page. The stream ends then and does not
      // idle with no frames until the session closes.
      const closed = (): void => {
        if (stopped) return;
        stopped = true;
        detach();
        onClosed();
      };
      cdp.on("Page.screencastFrame", listener);
      cdp.once("close", closed);
      try {
        await withTimeout(
          cdp.send("Page.startScreencast", {
            format: "jpeg",
            quality: picture.quality,
            maxWidth: picture.maxWidth,
            // A tall viewport would otherwise keep its full height at this width.
            maxHeight: picture.maxWidth * 2,
            everyNthFrame: 1,
          }),
          CDP_CALL_TIMEOUT_MS,
          "startScreencast",
        );
      } catch (e) {
        stopped = true;
        detach();
        throw e;
      }
      return {
        async stop(): Promise<void> {
          if (stopped) return;
          stopped = true;
          detach();
          await withTimeout(
            cdp.send("Page.stopScreencast"),
            CDP_CALL_TIMEOUT_MS,
            "stopScreencast",
          ).catch(() => undefined);
        },
      };
    },
  };
}
