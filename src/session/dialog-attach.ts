// Per-session dialog policy — the Playwright attach/binding adapter.
//
// `alert` / `confirm` / `prompt` block every subsequent browser event until
// handled — without a server-side listener, the session deadlocks. This module
// installs `page.on('dialog')` per page on every navigation/new-target and
// routes each fired dialog through the per-session `DialogPolicyState` that
// lives in `dialog-policy.ts`. Re-exported through the `dialog.ts` barrel.
// (RFC 0009 P1 — the realm split that keeps the decision state vendor-free.)

import type { BrowserContext, Dialog, Page } from "playwright-core";
import { capRecordText, PLAIN_CUT, textCutFor, type TextCut } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { DialogRecord, DialogPolicyState } from "./dialog-policy.js";

/** Install the `page.on('dialog')` handler on a single page if not already
 *  wired. Safe to call repeatedly; no-op when the page is already known. Returns the
 *  call that takes the handler off again. */
export function installDialogHandler(
  page: Page,
  state: DialogPolicyState,
  secrets?: SecretRegistry | null,
): () => void {
  if (state.hasPage(page)) return () => undefined;
  state.markPage(page);
  const onDialog = (d: Dialog): void => {
    handleDialog(d, state, textCutFor(secrets)).catch((err) => {
      // never throw out of an event handler — a dispatch error must not crash
      // the page or the server. Log and move on; the next dialog reuses the
      // same handler.
      log.warn("session.dialog: handler error", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };
  page.on("dialog", onDialog);
  return () => void page.off("dialog", onDialog);
}

export interface AttachDialogOptions {
  /** When set (an attached session sharing a browser context), wire dialog
   *  handlers only on `root` and popups opened from a page this session owns,
   *  leaving unrelated user tabs and other sessions' tabs untouched. */
  root?: Page;
}

/** True when `page` was opened, directly or through other popups, by a page in `owned`. */
export async function isOwnedPopup(page: Page, owned: Pick<Set<Page>, "has">): Promise<boolean> {
  if (typeof page.opener !== "function") return false;
  let cur: Page | null = await page.opener().catch(() => null);
  for (let depth = 0; cur && depth < 16; depth++) {
    if (owned.has(cur)) return true;
    cur = typeof cur.opener === "function" ? await cur.opener().catch(() => null) : null;
  }
  return false;
}

/** Wire the dialog handler into every page in a context (or, when `opts.root`
 *  is given for an attached session, only `root` and popups opened from it),
 *  plus a `context.on('page')` listener that wires future owned pages. Call
 *  once per session creation; `installDialogHandler` short-circuits already-
 *  wired pages. The page picks the dialog's message and default value, so the
 *  record keeps each cut to `RECORD_TEXT_MAX_CHARS`, masked with `secrets`
 *  before the cut. Returns the call that takes every installed handler off the
 *  context and its open pages. */
export function attachDialogPolicy(
  context: BrowserContext,
  state: DialogPolicyState,
  secrets?: SecretRegistry | null,
  opts: AttachDialogOptions = {},
): () => void {
  const { root } = opts;
  const wired = new Map<Page, () => void>();
  const owned = new WeakSet<Page>();
  let disposed = false;

  const wire = (page: Page): void => {
    if (disposed || wired.has(page)) return;
    if (typeof page.isClosed === "function" && page.isClosed()) return;
    owned.add(page);
    const offDialog = installDialogHandler(page, state, secrets);
    let offClose: (() => void) | undefined;
    if (typeof page.once === "function") {
      const onClose = (): void => {
        wired.delete(page);
      };
      page.once("close", onClose);
      offClose = () => {
        if (typeof page.off === "function") page.off("close", onClose);
      };
    }
    wired.set(page, () => {
      offDialog();
      offClose?.();
    });
  };

  const onPage = (page: Page): void => {
    if (!root) {
      wire(page);
      return;
    }
    void isOwnedPopup(page, owned).then((yes) => {
      if (!disposed && yes) wire(page);
    });
  };

  for (const page of root ? [root] : context.pages()) wire(page);
  context.on("page", onPage);
  return () => {
    disposed = true;
    context.off("page", onPage);
    for (const off of wired.values()) off();
    wired.clear();
  };
}

async function handleDialog(
  d: Dialog,
  state: DialogPolicyState,
  cut: TextCut = PLAIN_CUT,
): Promise<void> {
  const policy = state.current();
  const kind = d.type() as DialogRecord["kind"];
  const message = capRecordText(d.message(), cut) ?? "";
  const defaultValue = capRecordText(d.defaultValue(), cut) || undefined;
  const ts = Date.now();

  switch (policy.mode) {
    case "accept": {
      // For alert: accept (no-op). For confirm: OK. For prompt: empty answer.
      // Callers who want a specific prompt answer set "accept-prompt-with".
      await d.accept().catch(() => undefined);
      state.record({ kind, message, defaultValue, handledAs: "accepted", ts });
      return;
    }
    case "dismiss": {
      await d.dismiss().catch(() => undefined);
      state.record({ kind, message, defaultValue, handledAs: "dismissed", ts });
      return;
    }
    case "accept-prompt-with": {
      // Only prompts read the text answer; alert/confirm ignore the second arg
      // — Playwright accepts either with or without the prompt text.
      const text = policy.text ?? "";
      if (kind === "prompt") {
        await d.accept(text).catch(() => undefined);
      } else {
        await d.accept().catch(() => undefined);
      }
      state.record({ kind, message, defaultValue, handledAs: "accepted", ts });
      return;
    }
    case "raise":
    default: {
      // Dismiss server-side so the page unblocks (the spec's anti-deadlock
      // guarantee) AND mark the action as failed via the buffer flag.
      await d.dismiss().catch(() => undefined);
      state.record({ kind, message, defaultValue, handledAs: "raised", ts });
      return;
    }
  }
}
