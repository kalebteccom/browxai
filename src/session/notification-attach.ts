// Per-session notification policy — server-side attach/binding adapter. Realm
// (3) of the notification policy: the Playwright wiring that exposes the
// page-side check binding, injects the browser-realm init script, and seeds /
// propagates the synchronous decision hint the constructor wrapper reads.
//
// Imports the policy state + types from `./notification-policy.js` and the
// browser-realm constant from `./notification-page-script.js` — both leaf
// files — so the barrel (`./notification.js`) can re-export this without an
// import cycle.

import { randomBytes } from "node:crypto";
import type { BrowserContext } from "playwright-core";
import { boundPageCall } from "../util/deadline.js";
import { capRecordText, textCutFor } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import type { SecretRegistry } from "../util/secrets.js";
import { bindingGuard } from "./binding-guard.js";
import { contextBindingBudget } from "./context-binding-budget.js";
import {
  type NotificationAskHandler,
  type NotificationPolicyMode,
  type NotificationRecord,
  NotificationPolicyState,
  syncDecisionFor,
} from "./notification-policy.js";
import { NOTIFICATION_PAGE_SCRIPT } from "./notification-page-script.js";

const syncTokensByState = new WeakMap<NotificationPolicyState, string>();

function getSyncToken(state: NotificationPolicyState): string {
  let tok = syncTokensByState.get(state);
  if (!tok) {
    tok = randomBytes(16).toString("hex");
    syncTokensByState.set(state, tok);
  }
  return tok;
}

/** Server-side wire-up. Installs:
 *   - `__browx_notification_check` exposeBinding: page-side records +
 *     ask-human resolves to allow/deny via the bridge.
 *   - The page-side init script (above), re-injected by Playwright on every
 *     new document via `addInitScript`.
 *   - Seeds the SYNCHRONOUS decision hint
 *     (`window.__browx_notification_sync_decision`) on every wired page so
 *     the constructor wrapper can throw without awaiting a binding round-
 *     trip; refreshed on `set_notification_policy` via
 *     `propagateSyncDecision`.
 *
 * Idempotent on the same context (the state's `WeakSet<BrowserContext>` guard).
 * Errors during install are logged and swallowed — when bindings fail the
 * wrapper falls back to call-through (browser default).
 *
 * Every field comes from the page, so each is type-checked and cut to
 * `RECORD_TEXT_MAX_CHARS`, masked with `secrets` before the cut.
 */
export async function attachNotificationPolicy(
  context: BrowserContext,
  state: NotificationPolicyState,
  askHandler: NotificationAskHandler,
  secrets?: SecretRegistry | null,
): Promise<void> {
  if (state.hasContext(context)) return;
  state.markContext(context);

  try {
    // Over budget a call answers "deny", or never settles; it is never an approval.
    await contextBindingBudget.installBinding(
      context,
      "__browx_notification_check",
      bindingGuard.wrap(
        "notification_check",
        "decision",
        async (_source, payload: string) => {
          try {
            const o = JSON.parse(payload) as Record<string, unknown>;
            const cut = textCutFor(secrets);
            const title = capRecordText(scalarText(o.title), cut) ?? "";
            const body = capRecordText(scalarText(o.body), cut);
            const icon = capRecordText(scalarText(o.icon), cut);
            const tag = capRecordText(scalarText(o.tag), cut);
            const origin = capRecordText(o.origin, cut);
            const mode = state.current().mode;
            const ts = Date.now();
            const baseRec: Omit<NotificationRecord, "handledAs"> = {
              title,
              timestamp: ts,
              ...(body !== undefined ? { body } : {}),
              ...(icon !== undefined ? { icon } : {}),
              ...(tag !== undefined ? { tag } : {}),
              ...(origin !== undefined ? { origin } : {}),
            };
            switch (mode) {
              case "allow":
                state.record({ ...baseRec, handledAs: "allowed" });
                return "allow";
              case "deny":
                state.record({ ...baseRec, handledAs: "denied" });
                return "deny";
              case "ask-human": {
                const decision = await askHandler({
                  title,
                  ...(body !== undefined ? { body } : {}),
                  ...(icon !== undefined ? { icon } : {}),
                  ...(tag !== undefined ? { tag } : {}),
                  ...(origin !== undefined ? { origin } : {}),
                }).catch(() => "deny" as const);
                state.record({ ...baseRec, handledAs: "asked-human" });
                return decision;
              }
              case "raise":
              default:
                state.record({ ...baseRec, handledAs: "raised" });
                return "deny";
            }
          } catch (err) {
            log.warn("session.notification: check handler error", {
              error: err instanceof Error ? err.message : String(err),
            });
            return "allow";
          }
        },
        {
          denyResult: () => "deny",
          // A refused call is recorded, so it shows in `notifications` and a
          // `raise` policy still fails the action. It answers deny.
          onRefused: (_payload, refusal) => {
            const raise = state.current().mode === "raise";
            state.record({
              title: "",
              timestamp: Date.now(),
              handledAs: raise ? "raised" : "refused",
              refusal,
            });
            return "deny";
          },
        },
      ),
    );
  } catch (err) {
    log.warn(
      "session.notification: exposeBinding install failed; constructor falls back to call-through",
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }

  // Init-script — Playwright re-runs it on every new document. Idempotent
  // via the `__browx_notification_installed` guard inside the script.
  try {
    await contextBindingBudget.installInitScript(
      context,
      "notification:page-script",
      NOTIFICATION_PAGE_SCRIPT,
    );
    // Seed the sync decision before any page script runs, plus apply to
    // already-attached pages so the wrapper installs on the current document.
    await contextBindingBudget.installInitScript(
      context,
      "notification:sync-decision",
      syncDecisionSeed(state.current().mode, state),
    );
    for (const page of context.pages()) {
      await boundPageCall(
        page.evaluate(
          NOTIFICATION_PAGE_SCRIPT + "\n" + syncDecisionSeed(state.current().mode, state),
        ),
        "notification-page-inject",
        () => {
          log.warn("session.notification: timed out injecting init script into page; skipping");
        },
      );
    }
  } catch (err) {
    log.warn("session.notification: addInitScript failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The constructor's options pass through to the binding unconverted, so a
 *  number or boolean is turned into text as the browser would; any other
 *  non-string is dropped. */
function scalarText(v: unknown): unknown {
  return typeof v === "number" || typeof v === "boolean" ? String(v) : v;
}

function syncDecisionSeed(mode: NotificationPolicyMode, state: NotificationPolicyState): string {
  const dec = syncDecisionFor(mode);
  const tok = getSyncToken(state);
  // Runs after NOTIFICATION_PAGE_SCRIPT on fresh documents to seal the token
  // into closure scope on first call, or updates the already-sealed closure
  // during runtime policy flips via propagateSyncDecision.
  return `(() => { try { var t = ${JSON.stringify(tok)}; var d = ${JSON.stringify(dec)}; if (typeof window.__browx_notif_update === "function") { window.__browx_notif_update(t, d); } } catch (_) {} })();`;
}

/** Push the current policy's sync decision to every live page in the context
 *  AND register an additional init-script so future new documents see the
 *  fresh value. Called from `set_notification_policy` so a runtime mode flip
 *  takes effect on the very next constructor call without page reload.
 *
 *  The constructor wrapper reads the closure-protected decision updated by
 *  `__browx_notif_update` using this state's sealed token. */
export async function propagateSyncDecision(
  context: BrowserContext,
  state: NotificationPolicyState,
): Promise<void> {
  const seed = syncDecisionSeed(state.current().mode, state);
  try {
    await contextBindingBudget.installInitScript(context, "notification:sync-decision", seed);
  } catch {
    /* best-effort */
  }
  for (const page of context.pages()) {
    await boundPageCall(page.evaluate(seed), "notification-sync-propagate", () => {
      log.warn("session.notification: timed out propagating sync decision to page; skipping");
    });
  }
}
