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
//
// Seen on Firefox and Chromium too: the page commits the requested URL and
// parses it, yet `goto` never resolves and the action deadline expires. So
// shortly before the deadline the page is checked once: when it is on the
// requested URL and `document.readyState` is past `loading`, the navigation is
// reported as done with a warning. Anything else waits out `goto` as before.

/// <reference lib="dom" />

import type { Frame, Page, Response } from "playwright-core";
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

interface ResentGotoContext {
  page: ResendablePage;
  url: string;
  first: Promise<unknown>;
  second: Promise<unknown>;
  deadlineAt: number;
  newDocument: () => boolean;
}

/** Race the still-live first `goto` and the resend `goto`: either resolving
 *  succeeds; a same-URL interruption on the resend waits for the first `goto`
 *  and, if both rejected mutually, confirms the page actually loaded `url`. */
async function awaitResentGoto(ctx: ResentGotoContext): Promise<void> {
  const { url, first, second, deadlineAt, newDocument } = ctx;
  const outcome = await new Promise<{ ok: true } | { ok: false; err: unknown; sameUrl: boolean }>(
    (resolve) => {
      let done = false;
      let firstFailed = false;
      let secondSameUrlErr: unknown = undefined;
      let hasSecondSameUrlErr = false;

      const finish = (
        result: { ok: true } | { ok: false; err: unknown; sameUrl: boolean },
      ): void => {
        if (done) return;
        done = true;
        resolve(result);
      };

      first.then(
        () => finish({ ok: true }),
        () => {
          firstFailed = true;
          if (hasSecondSameUrlErr) {
            finish({ ok: false, err: secondSameUrlErr, sameUrl: true });
          }
        },
      );

      second.then(
        () => finish({ ok: true }),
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
    },
  );

  if (outcome.ok) return;
  if (outcome.sameUrl && isNavigablePage(ctx.page)) {
    const remaining = Math.max(0, deadlineAt - Date.now());
    if (remaining > 0 && (await waitUntilLoaded(ctx.page, url, remaining, newDocument))) {
      log.info("navigate: resend interrupted by same-URL navigation that loaded the document", {
        remainingMs: remaining,
      });
      return;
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
    const second = page.goto(url, { waitUntil: "domcontentloaded", timeout: remaining });
    // Keep a late rejection on the resend handled when the first attempt
    // resolves first.
    second.catch(() => undefined);
    await awaitResentGoto({
      page,
      url,
      first: first.pending,
      second,
      deadlineAt: started + budgetMs,
      newDocument: () => !alreadyThere || committed,
    });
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
