// A byte and entry budget for one HAR recording. Playwright's recorder runs in
// the daemon and keeps every entry (and, with `content:"embed"`, every body) in
// memory until the recording stops, and the page decides how much it loads. The
// budget watches the context's requests while a recording runs and calls
// `onExceed` once when a limit is passed, so the recording can be stopped.
//
// The count is an estimate taken from Playwright's request events: the URL and
// request body when a request starts, then header sizes and, when bodies are
// recorded, the response body size when it finishes. A body is counted
// decoded, the size the recorder keeps: a compressed response (a gzip bomb
// sends a few KiB and stores a GiB) is read back to measure it, and an
// embedded body counts four thirds for base64. A body that cannot be read back
// counts at its wire size. One body past
// `maxEntryBytes` stops the recording on its own. Every request of the
// context counts, including ones a `urlFilter` leaves out of the file.
// WebSocket frames are not recorded (`har.ts` turns them off), so they are not
// counted. A single body has already reached the recorder when it is counted,
// so one response can pass the limits once.

import type { BrowserContext, Request } from "playwright-core";

export interface HarBudgetLimits {
  maxEntries: number;
  maxBytes: number;
  maxEntryBytes: number;
}

export interface HarBudgetExceeded {
  reason: "entries" | "bytes" | "entry";
  entries: number;
  bytes: number;
  limits: HarBudgetLimits;
}

/** The running totals for one recording. */
export class HarRecordingBudget {
  entries = 0;
  bytes = 0;
  private exceeded: HarBudgetExceeded | null = null;

  constructor(
    readonly limits: HarBudgetLimits,
    private readonly onExceed: (why: HarBudgetExceeded) => void,
  ) {}

  /** Add one observation. Calls `onExceed` once, the first time a limit is
   *  passed; later observations are ignored. */
  add(entries: number, bytes: number): void {
    if (this.exceeded) return;
    this.entries += entries;
    this.bytes += bytes;
    const reason =
      bytes > this.limits.maxEntryBytes
        ? "entry"
        : this.entries > this.limits.maxEntries
          ? "entries"
          : this.bytes > this.limits.maxBytes
            ? "bytes"
            : null;
    if (!reason) return;
    this.exceeded = { reason, entries: this.entries, bytes: this.bytes, limits: this.limits };
    this.onExceed(this.exceeded);
  }

  /** True once a limit was passed. */
  isExceeded(): boolean {
    return this.exceeded !== null;
  }
}

/** Content encodings whose decoded body can be far larger than the wire. */
function isCompressed(headers: Record<string, string>): boolean {
  const enc = (headers["content-encoding"] ?? "").trim().toLowerCase();
  return enc !== "" && enc !== "identity";
}

/** The decoded size of a finished response's body, as the recorder keeps it.
 *  An uncompressed body is the wire size; a compressed one is read back. */
export async function decodedBodySize(req: Request): Promise<number> {
  const sizes = await req.sizes();
  const res = await req.response();
  if (!res || !isCompressed(res.headers())) return Math.max(0, sizes.responseBodySize);
  return (await res.body()).length;
}

/** Watch `context` for the budget, for a recorder with `content` policy.
 *  Returns the function that stops watching. */
export function watchHarBudget(
  context: BrowserContext,
  budget: HarRecordingBudget,
  content: "embed" | "attach" | "omit",
): () => void {
  const onRequest = (req: Request): void => {
    let post = 0;
    try {
      post = req.postDataBuffer()?.length ?? 0;
    } catch {
      /* no body */
    }
    budget.add(1, req.url().length + post);
  };
  const onFinished = (req: Request): void => {
    if (budget.isExceeded()) return;
    void (async () => {
      const s = await req.sizes();
      let body = 0;
      if (content !== "omit") {
        // The browser may have dropped the body, or the page may be gone. The
        // headers and the bytes on the wire still count.
        body = await decodedBodySize(req).catch(() => Math.max(0, s.responseBodySize));
        if (content === "embed") body = Math.ceil((body * 4) / 3);
      }
      budget.add(0, Math.max(0, s.requestHeadersSize) + Math.max(0, s.responseHeadersSize) + body);
    })().catch(() => undefined);
  };
  context.on("request", onRequest);
  context.on("requestfinished", onFinished);
  return () => {
    context.off("request", onRequest);
    context.off("requestfinished", onFinished);
  };
}
