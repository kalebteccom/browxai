// Page bindings on a browser context that several attached sessions share.
//
// `exposeBinding` takes a name once per context, and the binding outlives the
// session that put it there. So one dispatcher holds the name, and each call goes
// to the live session that owns the calling page.

import type { BrowserContext, Page } from "playwright-core";
import type { BindingSource } from "./binding-guard.js";
import { contextBindingBudget } from "./context-binding-budget.js";
import { isOwnedPopup } from "./dialog-attach.js";

/** One attached session's hold on the shared context, from open to close. */
export interface BindingOwner {
  readonly tab: Page;
  live(): boolean;
  /** Whether `page` is the session's tab or a popup opened from it. */
  owns(page: Page): Promise<boolean>;
  /** Stop answering for this session. */
  release(): void;
}

export function bindingOwner(context: BrowserContext, tab: Page): BindingOwner {
  const owned = new WeakSet<Page>([tab]);
  let live = true;
  const owns = async (page: Page): Promise<boolean> => {
    if (owned.has(page)) return true;
    if (!(await isOwnedPopup(page, owned))) return false;
    owned.add(page);
    return true;
  };
  // A popup outlives its opener, so it is noted while the opener is still there.
  const onPage = (page: Page): void => void owns(page).catch(() => false);
  context.on("page", onPage);
  return {
    tab,
    live: () => live,
    owns,
    release: () => {
      live = false;
      context.off("page", onPage);
    },
  };
}

type Handler = (source: BindingSource, payload: string) => unknown;
interface Claim {
  owner: BindingOwner;
  fn: Handler;
}

const claimsOf = new WeakMap<BrowserContext, Map<string, Claim[]>>();

async function claimFor(claims: Claim[], page: Page | undefined): Promise<Claim | undefined> {
  if (page) {
    // Newest first: a session that took over another's tab is its owner now. A
    // session's own tab comes before a popup of someone else's.
    const newest = claims.filter((c) => c.owner.live()).reverse();
    const own = newest.find((c) => c.owner.tab === page);
    if (own) return own;
    for (const c of newest) if (await c.owner.owns(page)) return c;
  }
  // A tab no session owns is answered by the oldest live one.
  return claims.find((c) => c.owner.live());
}

/** Install `name` on `context`. Without `owner` (a context the session owns) it
 *  is a plain binding. With one, calls are routed, and `unclaimed` is the answer
 *  once every session on the context has closed. */
export async function installSharedBinding(
  owner: BindingOwner | undefined,
  context: BrowserContext,
  name: string,
  fn: Handler,
  unclaimed: () => unknown = () => undefined,
): Promise<void> {
  if (!owner) {
    await contextBindingBudget.installBinding(context, name, fn);
    return;
  }
  const byName = claimsOf.get(context) ?? new Map<string, Claim[]>();
  claimsOf.set(context, byName);
  // Closed sessions leave the list here, so it holds the open ones and at most
  // the few that closed since the last open.
  byName.set(name, [...(byName.get(name) ?? []).filter((c) => c.owner.live()), { owner, fn }]);
  await contextBindingBudget.installBinding(context, name, async (source, payload) => {
    const claim = await claimFor(byName.get(name) ?? [], (source as { page?: Page } | null)?.page);
    return claim ? claim.fn(source, payload) : unclaimed();
  });
}
