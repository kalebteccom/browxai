// Shared launch diagnostics and abort/cleanup helpers for Playwright-backed
// non-Chromium adapters (Firefox, WebKit). Kept separate from `fresh-page.ts`
// so error-hinting and abort-race logic live in one place with zero clones.

import type { Browser, BrowserContext, BrowserContextOptions } from "playwright-core";
import type { EngineKind, EngineLaunchHandles } from "../types.js";
import { orClose } from "../../util/or-close.js";
import { withNoDisplayHint } from "../../util/missing-browser-hint.js";
import { installedPlaywrightVersion } from "../../util/playwright-version.js";
import {
  boundedBestEffort,
  freshPersistentPage,
  settlePage,
  type BestEffortResult,
} from "./fresh-page.js";

/** Extra display-error patterns not covered by `withNoDisplayHint` (including
 *  Wayland session failures and generic X11/display errors). */
export const EXTRA_NO_DISPLAY =
  /cannot open(?: wayland)? display|failed to (?:open|connect to) wayland display|no display name and no \$DISPLAY|wayland_display/i;

/** Playwright/OS wording for missing Linux shared libraries at launch time. */
export const MISSING_SHARED_LIBS =
  /Host system is missing dependencies|error while loading shared libraries/i;

/** Maximum time to wait for a close triggered by abort or mid-launch failure. */
export const ABORT_CLOSE_TIMEOUT_MS = 1500;

/** Wrap a Playwright launch error with actionable browxai hints for headed
 *  display/Wayland errors (without duplicating `BROWX_HEADLESS=1`) and missing
 *  Linux shared libraries. */
export function withDiagnosticHints(
  err: unknown,
  headless: boolean | undefined,
  browser: "firefox" | "webkit",
): unknown {
  const hinted = withNoDisplayHint(err, headless);
  if (!(hinted instanceof Error)) return hinted;
  let out: Error = hinted;
  if (
    headless === false &&
    EXTRA_NO_DISPLAY.test(out.message) &&
    !out.message.includes("BROWX_HEADLESS=1")
  ) {
    out = new Error(
      `${out.message}\n\nbrowxai: a headed browser needs a display, ` +
        "so set BROWX_HEADLESS=1 to launch headless.",
      { cause: err },
    );
  }
  if (MISSING_SHARED_LIBS.test(out.message)) {
    const version = installedPlaywrightVersion();
    const depsCmd = `npx playwright-core${version ? `@${version}` : ""} install-deps ${browser}`;
    out = new Error(
      `${out.message}\n\nbrowxai: missing Linux shared libraries for ${browser}. ` +
        `Run \`${depsCmd}\`.`,
      { cause: err },
    );
  }
  return out;
}

/** Return the signal's abort reason normalized to an `Error` instance so
 *  `Promise.reject(...)` satisfies `prefer-promise-reject-errors` and preserves
 *  any non-Error reason on `cause`. */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) return new Error(reason, { cause: reason });
  if (typeof reason === "number" || typeof reason === "boolean") {
    return new Error(String(reason), { cause: reason });
  }
  return new Error("Launch aborted", { cause: reason });
}

/** Throw `abortReason(signal)` if `signal` is already aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

/** Race a launch promise against `signal`. If aborted before resolving, reject
 *  immediately with `abortReason(signal)` and close any late-resolving owner
 *  via a bounded thunk so sync throws and rejections never escape. */
export function awaitWithAbortCleanup<T extends { close(): Promise<unknown> }>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.then(
      (owner) => boundedBestEffort(() => owner.close(), ABORT_CLOSE_TIMEOUT_MS),
      () => undefined,
    );
    return Promise.reject(abortReason(signal));
  }
  let aborted = false;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      aborted = true;
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const guardedPromise = promise.then(
    (owner) => {
      if (aborted) {
        void boundedBestEffort(() => owner.close(), ABORT_CLOSE_TIMEOUT_MS);
        return undefined as never;
      }
      return owner;
    },
    (err: unknown) => {
      if (aborted) return undefined as never;
      throw err;
    },
  );
  return Promise.race([guardedPromise, abortPromise]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}

/** Run post-launch setup `step` while owning `owner`. Closes `owner` at most
 *  once (bounded, swallowing sync throws and rejections) if `step` fails or if
 *  `signal` aborts before `step` finishes. On mid-step abort, immediately
 *  triggers the single close and rejects with `abortReason(signal)` even if
 *  `step` never settles. */
export async function withPostLaunchAbort<O extends { close(): Promise<unknown> }, R>(
  owner: O,
  signal: AbortSignal | undefined,
  step: () => Promise<R>,
): Promise<R> {
  let closePromise: Promise<BestEffortResult> | undefined;
  const closeOnce = (): Promise<BestEffortResult> => {
    closePromise ??= boundedBestEffort(() => owner.close(), ABORT_CLOSE_TIMEOUT_MS);
    return closePromise;
  };
  const guardedOwner = { close: closeOnce };

  if (!signal) {
    return orClose(guardedOwner, step);
  }
  if (signal.aborted) {
    await closeOnce();
    throw abortReason(signal);
  }

  let settled = false;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      if (settled) return;
      settled = true;
      void closeOnce();
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  const stepPromise = orClose(guardedOwner, async () => {
    throwIfAborted(signal);
    const result = await step();
    throwIfAborted(signal);
    return result;
  }).then(
    (result) => {
      if (settled) return undefined as never;
      settled = true;
      return result;
    },
    (err: unknown) => {
      if (settled) return undefined as never;
      settled = true;
      throw err;
    },
  );

  try {
    return await Promise.race([stepPromise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Open and settle the fresh persistent page on a newly launched context,
 *  with bounded single-close cleanup on failure or `signal` abort. */
export function openPersistentHandles(
  context: BrowserContext,
  engine: EngineKind,
  signal: AbortSignal | undefined,
): Promise<EngineLaunchHandles> {
  return withPostLaunchAbort(context, signal, async () => {
    const page = await freshPersistentPage(context, engine);
    throwIfAborted(signal);
    await settlePage(page);
    return { context, page };
  });
}

/** Create a context + page and settle it on a newly launched ephemeral browser,
 *  with bounded single-close cleanup on failure or `signal` abort. */
export function openEphemeralHandles(
  browser: Browser,
  contextOptions: BrowserContextOptions,
  signal: AbortSignal | undefined,
): Promise<EngineLaunchHandles> {
  return withPostLaunchAbort(browser, signal, async () => {
    const context = await browser.newContext(contextOptions);
    throwIfAborted(signal);
    const page = await context.newPage();
    throwIfAborted(signal);
    await settlePage(page);
    return { browser, context, page };
  });
}
