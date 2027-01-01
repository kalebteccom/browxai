// Text caps that run before the registered-secret mask: frame payloads, response
// bodies, console messages, worker messages and page-text evidence fields.
//
// Text over a cap is masked before it is cut. Cutting first splits a registered
// value that crosses the cut, and the kept head of that value no longer matches
// the mask applied later.
//
// Two shapes of input:
//   - The whole text is on the server (`capMasked`). Only a window of it is
//     masked, so a multi-megabyte body is not scanned whole.
//   - The text was read with a cap somewhere else, usually by a page function
//     that read `cap + slack + 1` characters (`clipMasked`, `clipPageText`).
// Either way the head of the input is all that was masked, so a value that
// crosses the end of that head is not masked, and it sits wholly inside the
// last `slack` characters of the masked head. Those characters are never kept.

/** A secrets mask over one string. */
export type Mask = (s: string) => string;

/** How a sink masks text before it cuts it: the session mask and the longest
 *  registered form less one (`SecretRegistry.maskSlack`). `{ mask: null,
 *  slack: 0 }` when nothing is registered, which leaves every cut as it was. */
export interface TextCut {
  mask: Mask | null;
  slack: number;
}

/** No mask, no slack: the cut a sink made before any secret existed. */
export const PLAIN_CUT: TextCut = { mask: null, slack: 0 };

/** The `TextCut` for a session registry, `PLAIN_CUT` when it is absent or
 *  empty. */
export function textCutFor(
  secrets:
    { size(): number; maskSlack(): number; applyMaskInText(s: string): string } | null | undefined,
): TextCut {
  if (!secrets || secrets.size() === 0) return PLAIN_CUT;
  return { mask: (s) => secrets.applyMaskInText(s), slack: secrets.maskSlack() };
}

/** A payload after the cap, with `truncated` set when it was cut. */
export interface CappedPayload {
  payload: string;
  truncated?: boolean;
}

/** `text` with storage of its own. V8 implements a cut as a view into the string
 *  it was cut from, so a kept 8 KiB head keeps a 2 MB URL alive with it. */
export function copyText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

/**
 * Cap `raw` at `max` characters. A cut payload has its own storage, so a ring
 * that keeps it does not keep `raw`. Text within the cap comes back as given,
 * since every reader masks it whole later. Longer text is masked, then cut.
 *
 * `slack` bounds the masked window to `max + slack` characters. When masking
 * shortens the window so that its last `slack` characters would land inside
 * the kept `max`, the window grows and is masked again, so a value that
 * crosses the window's end never reaches the output. `Infinity` masks the
 * whole text.
 */
const MAX_MASK_PASSES = 16;

export function capMasked(
  raw: string,
  max: number,
  mask: Mask | null,
  slack = Infinity,
): CappedPayload {
  const safeMax = Number.isNaN(max) ? 0 : Math.max(0, max);
  const safeSlack = Number.isNaN(slack) ? 0 : Math.max(0, slack);
  if (raw.length <= safeMax) return { payload: raw };
  if (!mask) return { payload: copyText(raw.slice(0, safeMax)), truncated: true };
  if (safeSlack === Infinity) {
    const masked = mask(raw);
    if (masked.length <= safeMax) return { payload: masked };
    return { payload: copyText(masked.slice(0, safeMax)), truncated: true };
  }
  const maxScanChars = Math.max(safeMax + safeSlack, 1) * 64;
  let end = Math.min(raw.length, safeMax + safeSlack);
  let masked = mask(raw.slice(0, end));
  let step = Math.max(safeSlack, safeMax, 64);
  // bound: exponential growth capped by MAX_MASK_PASSES and maxScanChars.
  for (
    let pass = 0;
    pass < MAX_MASK_PASSES &&
    end < raw.length &&
    end < maxScanChars &&
    masked.length - safeSlack < safeMax;
    pass++
  ) {
    const deficit = safeMax - (masked.length - safeSlack);
    step = Math.max(step * 2, deficit + safeSlack);
    end = Math.min(raw.length, maxScanChars, end + step);
    masked = mask(raw.slice(0, end));
  }
  if (end >= raw.length && masked.length <= safeMax) return { payload: masked };
  const safeLen = end < raw.length ? Math.max(0, masked.length - safeSlack) : masked.length;
  return { payload: copyText(masked.slice(0, Math.min(safeMax, safeLen))), truncated: true };
}

/** The frame-ring name for `capMasked` over the whole payload. */
export function capFramePayload(raw: string, max: number, mask: Mask | null): CappedPayload {
  return capMasked(raw, max, mask);
}

/** Options for `clipMasked`. */
export interface ClipOptions {
  /** `raw` is the head of a longer text. Its last `slack` characters may hold
   *  the head of a value that crosses the end, so they are never kept. */
  cut?: boolean;
  slack?: number;
  /** Appended when the text was cut. Empty by default. */
  marker?: string;
  /** Characters kept before the marker. Default `max - marker.length`. */
  keep?: number;
}

/**
 * Mask `raw`, then cut it. Text that was not cut upstream and fits in `max`
 * after masking comes back masked and whole. Otherwise the first `keep`
 * characters are kept, fewer when `cut` is set and the masked head is shorter
 * than `keep + slack`, and `marker` is appended.
 */
export function clipMasked(
  raw: string,
  max: number,
  mask: Mask | null,
  opts: ClipOptions = {},
): string {
  const { cut = false, slack = 0, marker = "" } = opts;
  const safeMax = Number.isNaN(max) ? 0 : Math.max(0, max);
  const safeSlack = Number.isNaN(slack) ? 0 : Math.max(0, slack);
  const rawKeep = opts.keep ?? safeMax - marker.length;
  const keep = Number.isNaN(rawKeep) ? 0 : Math.max(0, rawKeep);
  const masked = mask ? mask(raw) : raw;
  if (!cut && masked.length <= safeMax) return masked;
  const safe = cut ? Math.max(0, masked.length - safeSlack) : masked.length;
  return masked.slice(0, Math.min(keep, safe)) + marker;
}

/**
 * Finish a page-text field that a page function read as at most
 * `cap + slack + 1` characters (`pageReadLength`): mask it, then cut it to
 * `cap` the way the page used to. A field longer than `cap + slack` was cut by
 * the page.
 */
export function clipPageText(
  raw: string,
  cap: number,
  cut: TextCut,
  opts: Pick<ClipOptions, "marker" | "keep"> = {},
): string {
  return clipMasked(raw, cap, cut.mask, {
    ...opts,
    cut: raw.length > cap + cut.slack,
    slack: cut.slack,
  });
}

/** How many characters a page function reads for a field the server cuts to
 *  `cap`: one past `cap + slack`, so the server can tell a cut field from one
 *  that fits. */
export function pageReadLength(cap: number, slack: number): number {
  return cap + slack + 1;
}

/** The most characters a page-policy record (dialog, notification, permission,
 *  fs-picker) keeps of one page-supplied string. Each ring holds 200 records,
 *  and before this cap every field was kept whole. */
export const RECORD_TEXT_MAX_CHARS = 8 * 1024;

/** A page-supplied record field, masked then cut to `RECORD_TEXT_MAX_CHARS`
 *  with a marker naming how much was dropped. A value that is not a string is
 *  dropped: the page can send any JSON shape through a binding. */
export function capRecordText(raw: unknown, cut: TextCut = PLAIN_CUT): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw.length <= RECORD_TEXT_MAX_CHARS) return raw;
  const capped = capMasked(raw, RECORD_TEXT_MAX_CHARS, cut.mask, cut.slack);
  if (!capped.truncated) return capped.payload;
  return `${capped.payload}… [truncated ${raw.length - RECORD_TEXT_MAX_CHARS} chars]`;
}
