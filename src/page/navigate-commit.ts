// `page.goto` with one resend when the document response arrived but the page
// never loaded it.
//
// Seen on Playwright's Firefox: the main-frame document GET is answered (200 in
// tens of milliseconds) and the frame never commits, so `goto` waits out its
// whole timeout and the page stays on the URL it started from. A healthy
// navigation commits within milliseconds of its response on every engine, so a
// response followed by no commit for `COMMIT_STALL_MS` is treated as stalled:
// the navigation is sent again once, inside the same deadline. A slow server
// is never resent, because the stall clock starts only once its response is in.
// The first navigation can still commit after the resend left. The resend is
// then live in the browser and may replace the document, so the call also waits
// for it to settle, for at most another `stallMs`.
//
// Seen on Firefox and Chromium too: the page commits the requested URL and
// parses it, yet `goto` never resolves and the action deadline expires. So
// shortly before the deadline the page is checked once: when it is on the
// requested URL and `document.readyState` is past `loading`, the navigation is
// reported as done with a warning. Anything else waits out `goto` as before.

/// <reference lib="dom" />

import type { Frame, Page, Request, Response } from "playwright-core";
import { log } from "../util/logging.js";

/** How long a navigation may sit between its document response and the commit
 *  before it is sent again. Passing Firefox navigations commit well under this
 *  even on a loaded CI box. */
export const COMMIT_STALL_MS = 1_500;

/** How far ahead of the deadline the loaded check starts. Clamped to 15% of
 *  short deadlines so the check never eats most of a small budget. */
export const LOADED_CHECK_LEAD_MS = 750;

/** Upper bound on the loaded check itself. It reads `page.url()` and one
 *  `document.readyState`; a page that cannot answer within this is not loaded. */
export const LOADED_CHECK_MS = 500;

/** The slice of `Page` the resend logic touches, so a unit test can fake it. */
export type ResendablePage = Pick<Page, "goto" | "mainFrame" | "on" | "off">;

/** The resend slice plus what the loaded check reads. */
export type NavigablePage = ResendablePage & Pick<Page, "url" | "evaluate">;

export interface GotoOutcome {
  /** True when the first navigation stalled after its response and was sent again. */
  resent: boolean;
  /** True when `goto` had not resolved near the deadline but the page was
   *  already on the requested URL with its document parsed. */
  loadedBeforeGoto: boolean;
}

/** Responses that never commit a document on any engine: redirects hand off to
 *  the next request, and 204/205 leave the current document in place. */
function commitsDocument(res: Response): boolean {
  const status = res.status();
  return !(status >= 300 && status < 400) && status !== 204 && status !== 205;
}

type FirstAttempt = { kind: "done" } | { kind: "stalled"; pending: Promise<unknown> };

const INTERRUPTED_BY_RE = /is interrupted by another navigation to "([^"]+)"/;

/** True when Playwright rejected `goto` because another navigation to the same
 *  requested document took over the frame (for example, the original navigation
 *  committing while the commit-stall resend is already in flight). */
export function isSameUrlInterruption(err: unknown, requestedUrl: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const match = INTERRUPTED_BY_RE.exec(msg);
  if (!match?.[1]) return false;
  return isRequestedDocument(match[1], requestedUrl);
}

function isNavigablePage(page: ResendablePage): page is NavigablePage {
  return (
    typeof (page as Partial<NavigablePage>).url === "function" &&
    typeof (page as Partial<NavigablePage>).evaluate === "function"
  );
}

function firstAttempt(
  page: ResendablePage,
  url: string,
  timeoutMs: number,
  stallMs: number,
): Promise<FirstAttempt> {
  let committed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStall: (() => void) | undefined;
  const onFrameNavigated = (frame: Frame): void => {
    if (frame !== page.mainFrame()) return;
    committed = true;
    if (timer) clearTimeout(timer);
  };
  const onResponse = (res: Response): void => {
    if (committed || timer) return;
    if (res.frame() !== page.mainFrame()) return;
    if (!res.request().isNavigationRequest() || !commitsDocument(res)) return;
    timer = setTimeout(() => {
      if (!committed) onStall?.();
    }, stallMs);
  };
  page.on("framenavigated", onFrameNavigated);
  page.on("response", onResponse);
  const goto = page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  // Keep a late rejection handled when the resend settles the call instead.
  goto.catch(() => undefined);
  const stalled = new Promise<FirstAttempt>((resolve) => {
    onStall = () => resolve({ kind: "stalled", pending: goto });
  });
  const done = goto.then((): FirstAttempt => ({ kind: "done" }));
  return Promise.race([done, stalled]).finally(() => {
    if (timer) clearTimeout(timer);
    page.off("framenavigated", onFrameNavigated);
    page.off("response", onResponse);
  });
}

/** Wait until `page` is on `url` with `document.readyState` past `loading`,
 *  bounded by `boundMs`. Used only when both overlapping navigations to `url`
 *  rejected with a same-URL interruption while the frame committed. */
async function waitUntilLoaded(
  page: NavigablePage,
  url: string,
  boundMs: number,
  newDocument: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  const maxAttempts = 20; // cap: at most 20 bounded checks within `boundMs`
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    if (newDocument() && (await loadedAt(page, url, Math.min(LOADED_CHECK_MS, left)))) {
      return true;
    }
    const waitMs = Math.min(50, deadline - Date.now());
    if (waitMs <= 0) return false;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        page.off("framenavigated", onNav);
        resolve();
      };
      const onNav = (frame: Frame): void => {
        if (frame === page.mainFrame()) done();
      };
      const timer = setTimeout(done, waitMs);
      page.on("framenavigated", onNav);
    });
  }
  return false;
}

/** Follows the resent navigation in the browser, which can outlive its `goto`:
 *  Playwright rejects that `goto` as interrupted as soon as the first
 *  navigation commits, without cancelling the resent load. Create it just before
 *  the resend, when neither navigation has committed. */
class ResendWatcher {
  private request: Request | undefined;
  private answered = false;
  private commits = 0;
  private committedSinceAnswer = false;
  private committedSinceParse = false;
  private parses = 0;
  private settledParses = 0;
  private failedOrEmpty = false;
  private requiredParses: number | undefined;
  private notify: (() => void) | undefined;

  constructor(private readonly page: ResendablePage) {
    page.on("request", this.onRequest);
    page.on("requestfailed", this.onRequestFailed);
    page.on("response", this.onResponse);
    page.on("framenavigated", this.onFrameNavigated);
    page.on("domcontentloaded", this.onParsed);
  }

  private isSettled(minParses: number): boolean {
    return this.failedOrEmpty || this.settledParses >= minParses;
  }

  private maybeNotify(): void {
    if (this.requiredParses !== undefined && this.isSettled(this.requiredParses)) {
      this.notify?.();
    }
  }

  private readonly onRequest = (req: Request): void => {
    if (!req.isNavigationRequest() || req.frame() !== this.page.mainFrame()) return;
    if (!this.request || req.redirectedFrom() === this.request) this.request = req;
  };

  private readonly onRequestFailed = (req: Request): void => {
    if (req !== this.request) return;
    this.failedOrEmpty = true;
    this.maybeNotify();
  };

  private readonly onResponse = (res: Response): void => {
    if (res.request() !== this.request) return;
    const status = res.status();
    if (status === 204 || status === 205) {
      this.failedOrEmpty = true;
      this.maybeNotify();
    } else if (commitsDocument(res)) {
      this.answered = true;
    }
  };

  private readonly onFrameNavigated = (frame: Frame): void => {
    if (frame !== this.page.mainFrame()) return;
    this.commits += 1;
    if (this.answered) {
      this.committedSinceAnswer = true;
      this.committedSinceParse = true;
    }
  };

  // A `history.replaceState` in the first document raises `framenavigated` even
  // between the resent response and the resent commit, but it never raises
  // `domcontentloaded`. Count parses alongside commits and require a fresh
  // commit since the prior parse so the first document's own parse cannot
  // settle the resend when `first` won.
  private readonly onParsed = (): void => {
    this.parses += 1;
    if (this.commits >= 2 && this.committedSinceAnswer && this.committedSinceParse) {
      this.settledParses = this.parses;
    }
    this.committedSinceParse = false;
    this.maybeNotify();
  };

  /** True once the resent navigation has failed or parsed its document,
   *  false when neither happened within `boundMs`. */
  async settledWithin(boundMs: number, winner: "first" | "unknown"): Promise<boolean> {
    const minParses = winner === "first" ? 2 : 1;
    if (this.isSettled(minParses)) return true;
    this.requiredParses = minParses;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.notify = resolve;
      timer = setTimeout(resolve, boundMs);
    });
    clearTimeout(timer);
    return this.isSettled(minParses);
  }

  dispose(): void {
    this.page.off("request", this.onRequest);
    this.page.off("requestfailed", this.onRequestFailed);
    this.page.off("response", this.onResponse);
    this.page.off("framenavigated", this.onFrameNavigated);
    this.page.off("domcontentloaded", this.onParsed);
  }
}

function watchResend(page: ResendablePage): ResendWatcher {
  return new ResendWatcher(page);
}

interface ResentGotoContext {
  page: ResendablePage;
  url: string;
  first: Promise<unknown>;
  second: Promise<unknown>;
  deadlineAt: number;
  newDocument: () => boolean;
}

type ResentOutcome =
  { ok: true; by: "first" | "second" } | { ok: false; err: unknown; sameUrl: boolean };

/** Race the still-live first `goto` and the resend `goto`: either resolving
 *  succeeds, and the result names which one did. A same-URL interruption on the
 *  resend waits for the first `goto` and, if both rejected mutually, confirms the
 *  page actually loaded `url`. The result is then "unknown": either navigation can
 *  have loaded that document. */
async function awaitResentGoto(ctx: ResentGotoContext): Promise<"first" | "second" | "unknown"> {
  const { url, first, second, deadlineAt, newDocument } = ctx;
  const outcome = await new Promise<ResentOutcome>((resolve) => {
    let done = false;
    let firstFailed = false;
    let secondSameUrlErr: unknown = undefined;
    let hasSecondSameUrlErr = false;

    const finish = (result: ResentOutcome): void => {
      if (done) return;
      done = true;
      resolve(result);
    };

    first.then(
      () => finish({ ok: true, by: "first" }),
      () => {
        firstFailed = true;
        if (hasSecondSameUrlErr) {
          finish({ ok: false, err: secondSameUrlErr, sameUrl: true });
        }
      },
    );

    second.then(
      () => finish({ ok: true, by: "second" }),
      (err: unknown) => {
        if (isSameUrlInterruption(err, url)) {
          secondSameUrlErr = err;
          hasSecondSameUrlErr = true;
          if (firstFailed) {
            finish({ ok: false, err, sameUrl: true });
          }
          return;
        }
        finish({ ok: false, err, sameUrl: false });
      },
    );
  });

  if (outcome.ok) return outcome.by;
  if (outcome.sameUrl && isNavigablePage(ctx.page)) {
    const remaining = Math.max(0, deadlineAt - Date.now());
    if (remaining > 0 && (await waitUntilLoaded(ctx.page, url, remaining, newDocument))) {
      log.info("navigate: resend interrupted by same-URL navigation that loaded the document", {
        remainingMs: remaining,
      });
      return "unknown";
    }
  }
  throw outcome.err;
}

/**
 * Navigate to `url` and wait for `domcontentloaded`, all within `budgetMs`. When
 * the main-frame document response arrives and the frame has not committed
 * `stallMs` later, the navigation is sent again once with the rest of the
 * budget. Errors from `goto` (bad URL, network failure, timeout) propagate.
 * `onResend` runs just before the second send, so a caller racing this promise
 * knows about the resend even when the second `goto` never settles.
 */
export async function gotoWithCommitResend(
  page: ResendablePage,
  url: string,
  budgetMs: number,
  stallMs: number = COMMIT_STALL_MS,
  onResend?: () => void,
): Promise<Pick<GotoOutcome, "resent">> {
  const started = Date.now();
  const alreadyThere = isNavigablePage(page) && isRequestedDocument(page.url(), url);
  let committed = false;
  const onFrameNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) committed = true;
  };
  page.on("framenavigated", onFrameNavigated);
  try {
    const first = await firstAttempt(page, url, budgetMs, stallMs);
    if (first.kind === "done") return { resent: false };
    const remaining = Math.max(1, budgetMs - (Date.now() - started));
    // Logged so CI output shows how often the stall happens and whether the
    // resend recovers it.
    log.info("navigate: document response in, no commit; sending the navigation again", {
      stallMs,
      remainingMs: remaining,
    });
    onResend?.();
    const resend = watchResend(page);
    const second = page.goto(url, { waitUntil: "domcontentloaded", timeout: remaining });
    // Keep a late rejection on the resend handled when the first attempt
    // resolves first.
    second.catch(() => undefined);
    try {
      const winner = await awaitResentGoto({
        page,
        url,
        first: first.pending,
        second,
        deadlineAt: started + budgetMs,
        newDocument: () => !alreadyThere || committed,
      });
      if (winner !== "second") {
        const boundMs = Math.max(0, Math.min(stallMs, started + budgetMs - Date.now()));
        const resendSettled = await resend.settledWithin(boundMs, winner);
        log.info("navigate: a document loaded while the resend could still replace it", {
          winner,
          resendSettled,
        });
      }
    } finally {
      resend.dispose();
    }
    return { resent: true };
  } finally {
    page.off("framenavigated", onFrameNavigated);
  }
}

/** `href` without its fragment and without one trailing slash, for comparing a
 *  landed URL with the requested one. Unparseable input is compared as given. */
function comparableUrl(raw: string): string {
  let href: string;
  try {
    const u = new URL(raw);
    u.hash = "";
    href = u.href;
  } catch {
    href = raw.replace(/#.*$/s, "");
  }
  return href.endsWith("/") ? href.slice(0, -1) : href;
}

/** True when `landed` is the document `requested` names: same scheme, origin,
 *  path and query, ignoring the fragment and a trailing slash. `about:blank`
 *  never matches, because it is where a navigation that did not happen sits. */
export function isRequestedDocument(landed: string, requested: string): boolean {
  if (landed === "" || landed.startsWith("about:")) return false;
  return comparableUrl(landed) === comparableUrl(requested);
}

/** Page-side: the main document's parse state. */
function readyState(): DocumentReadyState {
  return document.readyState;
}

/** Whether the page already shows `url` with its document parsed. Bounded by
 *  `boundMs`; a throw, a timeout or any other state answers false. */
async function loadedAt(page: NavigablePage, url: string, boundMs: number): Promise<boolean> {
  try {
    if (!isRequestedDocument(page.url(), url)) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), boundMs);
    });
    const state = page.evaluate(readyState).catch(() => undefined);
    const answer = await Promise.race([state, bound]).finally(() => clearTimeout(timer));
    return (
      (answer === "interactive" || answer === "complete") && isRequestedDocument(page.url(), url)
    );
  } catch {
    return false;
  }
}

export interface DeadlineTiming {
  stallMs?: number;
  /** How far ahead of `deadlineMs` the loaded check starts. */
  leadMs?: number;
  /** Upper bound on the loaded check. */
  checkMs?: number;
}

/**
 * `gotoWithCommitResend` with a loaded check near the deadline. `goto` keeps the
 * whole `deadlineMs`. If it has not settled `leadMs` before then, the page is
 * checked once (bounded by `checkMs`): on the requested URL with
 * `document.readyState` at `interactive` or `complete`, the navigation counts as
 * done and `loadedBeforeGoto` is set. When the page already showed that URL
 * before the call, a main-frame commit during the call is required too, since
 * a reload that never commits leaves the old document's URL and readyState in
 * place. Otherwise this waits for `goto`, so its result, its timeout and the
 * caller's own deadline are exactly what they were.
 */
export async function gotoWithinDeadline(
  page: NavigablePage,
  url: string,
  deadlineMs: number,
  timing: DeadlineTiming = {},
): Promise<GotoOutcome> {
  const leadMs = Math.min(timing.leadMs ?? LOADED_CHECK_LEAD_MS, Math.floor(deadlineMs * 0.15));
  const resolved: Required<DeadlineTiming> = {
    stallMs: timing.stallMs ?? COMMIT_STALL_MS,
    leadMs,
    checkMs: Math.min(timing.checkMs ?? LOADED_CHECK_MS, Math.floor((leadMs * 2) / 3)),
  };
  const alreadyThere = isRequestedDocument(page.url(), url);
  let committed = false;
  const onFrameNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) committed = true;
  };
  page.on("framenavigated", onFrameNavigated);
  try {
    return await raceLoadedCheck(page, url, deadlineMs, resolved, () => !alreadyThere || committed);
  } finally {
    page.off("framenavigated", onFrameNavigated);
  }
}

/** The body of `gotoWithinDeadline`. `newDocument` says whether the page may be
 *  showing the document this call asked for, before its URL is even read. */
async function raceLoadedCheck(
  page: NavigablePage,
  url: string,
  deadlineMs: number,
  { stallMs, leadMs, checkMs }: Required<DeadlineTiming>,
  newDocument: () => boolean,
): Promise<GotoOutcome> {
  let resent = false;
  let settled = false;
  const goto = gotoWithCommitResend(page, url, deadlineMs, stallMs, () => {
    resent = true;
  }).finally(() => {
    settled = true;
  });
  // Nobody awaits `goto` when the loaded check answers first; keep a late
  // rejection handled.
  goto.catch(() => undefined);
  if (checkMs < 1) return { ...(await goto), loadedBeforeGoto: false };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const checkpoint = new Promise<"check">((resolve) => {
    timer = setTimeout(() => resolve("check"), deadlineMs - leadMs);
  });
  const first = await Promise.race([goto, checkpoint]).finally(() => clearTimeout(timer));
  if (first !== "check") return { ...first, loadedBeforeGoto: false };

  const loaded = newDocument() && (await loadedAt(page, url, checkMs));
  // A `goto` that settled while the check ran speaks for itself.
  if (!loaded || settled) return { ...(await goto), loadedBeforeGoto: false };
  log.info("navigate: page is on the requested URL and parsed, goto has not resolved", {
    deadlineMs,
    resent,
  });
  return { resent, loadedBeforeGoto: true };
}

/** The result warning for a navigation that was sent a second time. */
export function resentWarning(stallMs: number = COMMIT_STALL_MS): string {
  return (
    `navigate: the page received the document response but did not load it within ` +
    `${stallMs}ms, so the navigation was sent again once.`
  );
}

/** The result warning for a page that loaded while `goto` never resolved. */
export const LOADED_BEFORE_GOTO_WARNING =
  "navigate: page loaded but the load event did not resolve within the deadline";

/** The warnings a navigate outcome carries, in the order they happened. */
export function navigateWarnings(outcome: GotoOutcome): string[] {
  const warnings: string[] = [];
  if (outcome.resent) warnings.push(resentWarning());
  if (outcome.loadedBeforeGoto) warnings.push(LOADED_BEFORE_GOTO_WARNING);
  return warnings;
}
