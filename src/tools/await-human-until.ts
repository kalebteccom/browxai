// The `until` arm of `await_human` (RFC 0029): end an `acknowledge` wait when
// the page shows it is done, so the person need not press Done.
//
// `until` is `"auto"` (the default for `acknowledge`: arms only when a sign-in
// surface is on the page at ask time), `"none"`, or structured conditions that
// must all hold through a settle window. Any `until` on `confirm`, `choose` or
// `input` is refused before anyone is asked: detection ends a wait that carries
// no decision, never one that does. The bridge enforces the same rule again
// when it ends a wait (`BrowxBridge.completeDetected`).
//
// The watch itself is engine-side (`src/page/until-watch.ts`), reached through
// the session's `humanWatch` factory, so this module holds no Playwright type.

import type { z as Z } from "zod";
import type { DetectionWatch, UntilConditions, UntilSpec } from "../page/until-conditions.js";
import { UntilSpecError, namesACondition } from "../page/until-conditions.js";
import type { SessionEntry } from "../session/session-entry-types.js";
import type { BrowxBridge } from "../helper/bridge.js";
import { log } from "../util/logging.js";

/** The `until` input schema for `await_human`. */
export function untilSchema(z: typeof Z) {
  const conditions = z
    .object({
      urlMatches: z
        .string()
        .min(1)
        .max(2_048)
        .optional()
        .describe(
          "Glob on the page's origin plus path (query and fragment ignored): `**` matches anything, `*` anything but `/`. Example: `https://app.example.com/dashboard**`.",
        ),
      urlLeft: z
        .literal(true)
        .optional()
        .describe("True: the page's origin plus path differs from the one at ask time."),
      cookie: z
        .object({
          name: z.string().min(1).max(256),
          domain: z.string().min(1).max(253).optional(),
        })
        .strict()
        .optional()
        .describe(
          "A cookie with this name is in the session. `domain` narrows it to that domain or a subdomain. Matched by name only; no value is read out.",
        ),
      selectorVisible: z
        .string()
        .min(1)
        .max(1_024)
        .optional()
        .describe("An element matching this selector is visible in the main frame."),
      selectorGone: z
        .string()
        .min(1)
        .max(1_024)
        .optional()
        .describe("No element matching this selector is visible in the main frame."),
      settleMs: z
        .number()
        .int()
        .min(500)
        .max(30_000)
        .optional()
        .describe("How long every condition must hold, in ms (default 2000, 500 to 30000)."),
    })
    .strict();
  return z
    .union([z.enum(["auto", "none"]), conditions])
    .optional()
    .describe(
      'For `kind:"acknowledge"` only: end the wait without a click when the page shows it is done. Default `"auto"`: arms only when the page shows a sign-in surface (a password or one-time-code field, a sign-in form, an anti-bot challenge) at ask time, and completes once no page shows one and 2 s passed with no navigation. `"none"` turns detection off for this call. An object names conditions that must all hold for `settleMs` with no navigation in between: `urlMatches`, `urlLeft`, `cookie`, `selectorVisible`, `selectorGone`. Any `until` on another kind is refused before anyone is asked.',
    );
}

/** The `until` a call resolves to: what to watch for, or nothing. */
export type ResolvedUntil = { spec: UntilSpec | null } | { error: string };

/** Resolve a call's `until` against its kind. Refusals happen here, before
 *  anyone is asked. `acknowledge` without `until` is `"auto"`. */
export function resolveUntil(
  kind: string,
  until: "auto" | "none" | UntilConditions | undefined,
): ResolvedUntil {
  if (kind !== "acknowledge") {
    if (until === undefined) return { spec: null };
    return {
      error: `await_human: \`until\` applies only to \`kind: "acknowledge"\`, not "${kind}". Detection never answers a decision; a person answers it.`,
    };
  }
  if (until === undefined || until === "auto") return { spec: "auto" };
  if (until === "none") return { spec: null };
  if (!namesACondition(until)) {
    return {
      error:
        'await_human: `until` needs at least one condition (`urlMatches`, `urlLeft`, `cookie`, `selectorVisible` or `selectorGone`), or "auto" or "none".',
    };
  }
  return { spec: until };
}

/** Start the watch for a resolved `until`. Null when there is nothing to
 *  watch, the session has no watch factory, or the watch could not start
 *  (detection then stays off and the person ends the wait). A selector that
 *  does not parse comes back as `{ error }`. */
export async function startUntil(
  e: Partial<Pick<SessionEntry, "humanWatch" | "mode">>,
  spec: UntilSpec | null,
): Promise<{ watch: DetectionWatch | null } | { error: string }> {
  if (spec === null || !e.humanWatch) return { watch: null };
  // An attached session runs on the person's own browser profile, where the
  // cookie tools need `byob_action` approval. A cookie condition would test
  // that jar without it, so it is refused there.
  if (e.mode === "attached" && spec !== "auto" && spec.cookie) {
    return {
      error:
        "await_human: `until.cookie` is refused on an attached session: the cookie tools there need a person's approval. Use `urlMatches`, `urlLeft` or a selector condition.",
    };
  }
  try {
    const watch = await e.humanWatch(spec);
    if (!watch.armed) {
      await watch.stop();
      return { watch: null };
    }
    return { watch };
  } catch (err) {
    if (err instanceof UntilSpecError) return { error: err.message };
    return { watch: null };
  }
}

/** Start the watch, run `body` with it, and stop it however `body` ends, a
 *  throw included. A start that refuses returns `refuse(error)` and runs
 *  nothing. */
export async function withUntilWatch<R>(
  e: Partial<Pick<SessionEntry, "humanWatch" | "mode">>,
  spec: UntilSpec | null,
  refuse: (error: string) => R,
  body: (watch: DetectionWatch | null) => Promise<R>,
): Promise<R> {
  let watch: DetectionWatch | null = null;
  try {
    const started = await startUntil(e, spec);
    if ("error" in started) return refuse(started.error);
    watch = started.watch;
    return await body(watch);
  } finally {
    await watch?.stop();
  }
}

/** End the wait with `ticket` as detected once `watch` settles. While the
 *  in-page control holds the detection for its countdown, the page may move on
 *  (an MFA step, a popup): when the countdown ends the bridge asks the watch
 *  whether the detection still holds, and when it does not (`lapsed`) this
 *  waits for the watch's next detection. A person's Not yet vetoes it, and
 *  detection stays off for the rest of the wait. The bridge refuses any wait
 *  that is not an acknowledge. Rule names only reach the log. */
export function endWhenDetected(bridge: BrowxBridge, ticket: string, watch: DetectionWatch): void {
  void (async () => {
    try {
      let detected = await watch.settled;
      for (;;) {
        const outcome = await bridge.completeDetected(ticket, detected, () => watch.holds());
        if (outcome === "completed")
          log.info(`await_human: ended as detected (rule ${detected.rule})`);
        if (outcome === "vetoed") await watch.stop();
        if (outcome !== "lapsed") return;
        log.info("await_human: the page moved on during the countdown, so the wait goes on");
        detected = await watch.next();
      }
    } catch (err) {
      await watch.stop().catch(() => undefined);
      log.warn("await_human: detection watch stopped after error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
