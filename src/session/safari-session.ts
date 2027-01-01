// The Safari BrowserSession — the no-Playwright-Page seam. Safari is the first
// engine with neither a Playwright Page nor CDP, so its session wraps the
// adapter's Safari-native handle (WebDriver Classic + optional BiDi) and OMITS
// the `page` member entirely. Tools that can run on Safari route through
// `safari()` (the snapshot substrate reads via the handle's execute/sync;
// click/fill/navigate/cookies via its WebDriver Classic client); everything else
// is capability-gated up front against the declared `"page"` sub-interface.
//
// The member used to be present and unconditionally THROW
// `safari-no-playwright-page` — the L5 violation RFC 0004 named and RFC 0009
// closes. It went when `page` became optional: a present-but-throwing method
// makes the session a second, disagreeing oracle for page-availability, and it
// made `requirePage`'s engine-naming refusal dead code on the one engine that
// needed it (the `if (!session.page)` guard was false, so the helper delegated
// straight into the throw). Absent means `requirePage` refuses with the message
// that names the engine and points at the substrates, and
// `caps.subInterfaces.has("page")` stays the one oracle. (RFC 0009 P1.)
//
// Factored out of managed.ts so it unit-tests with a mock handle (no safaridriver
// spawn).

import type { SafariSessionHandle } from "../engine/index.js";
import type { BrowserSession } from "./types.js";

type SafariSessionHandleWithDeath = SafariSessionHandle & {
  readonly onDead?: (listener: (reason: string) => void) => () => void;
};

/** Wrap a live Safari adapter handle as a `BrowserSession`. No `page` member —
 *  the engine backs none and declares none; `safari()` exposes the native handle;
 *  `close()` tears the safaridriver session + process down (single-flight).
 *  Managed/isolated only — Safari has no headless and no separate-context
 *  incognito (incognito/byob refuse upstream).
 *
 *  When `handle.onDead` is provided, forwards unexpected disconnects through a
 *  single-fire `onDead` hook that suppresses events during intentional `close()`,
 *  replays the death reason to late subscribers, and unsubscribes cleanly on
 *  death or `close()`. */
export function buildSafariSession(handle: SafariSessionHandleWithDeath): BrowserSession {
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let deadReason: string | undefined;
  const listeners = new Set<(reason: string) => void>();
  let unwatchHandle: (() => void) | undefined;

  let hasHandleDeath = false;
  if (typeof handle.onDead === "function") {
    hasHandleDeath = true;
    unwatchHandle = handle.onDead((reason) => {
      if (closed || deadReason !== undefined) return;
      deadReason = reason;
      unwatchHandle?.();
      unwatchHandle = undefined;
      for (const fn of [...listeners]) {
        try {
          fn(reason);
        } catch {
          /* listener errors must not break event dispatch */
        }
      }
    });
    if (deadReason !== undefined) {
      unwatchHandle?.();
      unwatchHandle = undefined;
    }
  }

  return {
    mode: "managed",
    ownsBrowser: true,
    engine: "safari",
    safari: () => handle,
    ...(hasHandleDeath
      ? {
          onDead: (listener: (reason: string) => void) => {
            if (deadReason !== undefined) {
              listener(deadReason);
              return () => undefined;
            }
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        }
      : {}),
    close: () => {
      if (!closePromise) {
        closed = true;
        unwatchHandle?.();
        unwatchHandle = undefined;
        listeners.clear();
        closePromise = (async () => {
          await handle.close();
        })();
      }
      return closePromise;
    },
  };
}
