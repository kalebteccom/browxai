// Document activity on one page, for the `await_human` settle window: main-frame
// navigations (same-document ones included) and document requests starting and
// ending. Both detection watches (`until:"auto"` in auth-surface-watch.ts and the
// structured conditions in until-watch.ts) restart their window on these.

import type { Frame, Page, Request } from "playwright-core";

export interface DocumentActivitySink {
  /** The page's main frame navigated. */
  navigated(): void;
  /** A document request started on the page, in any frame. */
  requestStarted(req: Request): void;
  /** A document request finished or failed. Called for every request, so the
   *  sink decides which ones it counted. */
  requestEnded(req: Request): void;
}

/** Follow `page`'s document activity into `sink`. Returns the unsubscribe. */
export function followDocumentActivity(page: Page, sink: DocumentActivitySink): () => void {
  const onNav = (frame: Frame): void => {
    if (frame === page.mainFrame()) sink.navigated();
  };
  const onRequest = (req: Request): void => {
    if (req.resourceType() === "document") sink.requestStarted(req);
  };
  const onRequestEnd = (req: Request): void => sink.requestEnded(req);
  page.on("framenavigated", onNav);
  page.on("request", onRequest);
  page.on("requestfinished", onRequestEnd);
  page.on("requestfailed", onRequestEnd);
  return () => {
    page.off("framenavigated", onNav);
    page.off("request", onRequest);
    page.off("requestfinished", onRequestEnd);
    page.off("requestfailed", onRequestEnd);
  };
}
