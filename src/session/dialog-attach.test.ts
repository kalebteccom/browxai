import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Dialog, Page } from "playwright-core";
import { attachDialogPolicy } from "./dialog-attach.js";
import { DialogPolicyState } from "./dialog-policy.js";

interface FakePage {
  readonly page: Page;
  readonly listenerCount: () => number;
  readonly closeListenerCount: () => number;
  fireDialog: (d: Dialog) => Promise<void>;
  close: () => void;
}

function fakePage(openerPage: Page | null = null): FakePage {
  const dialogListeners = new Set<(d: Dialog) => void>();
  const closeListeners = new Set<() => void>();
  let closed = false;
  const page = {
    opener: vi.fn(async () => openerPage),
    isClosed: () => closed,
    on: (event: string, fn: (arg: never) => void) => {
      if (event === "dialog") dialogListeners.add(fn as (d: Dialog) => void);
    },
    off: (event: string, fn: (arg: never) => void) => {
      if (event === "dialog") dialogListeners.delete(fn as (d: Dialog) => void);
      if (event === "close") closeListeners.delete(fn as () => void);
    },
    once: (event: string, fn: () => void) => {
      if (event === "close") closeListeners.add(fn);
    },
  } as unknown as Page;
  return {
    page,
    listenerCount: () => dialogListeners.size,
    closeListenerCount: () => closeListeners.size,
    fireDialog: async (d) => {
      for (const fn of [...dialogListeners]) fn(d);
      await Promise.resolve();
      await Promise.resolve();
    },
    close: () => {
      closed = true;
      for (const fn of [...closeListeners]) fn();
      closeListeners.clear();
    },
  };
}

function fakeContext(initialPages: Page[]): {
  ctx: BrowserContext;
  firePage: (p: Page) => void;
} {
  const pageListeners = new Set<(p: Page) => void>();
  const pages = [...initialPages];
  const ctx = {
    pages: () => pages,
    on: (event: string, fn: (p: Page) => void) => {
      if (event === "page") pageListeners.add(fn);
    },
    off: (event: string, fn: (p: Page) => void) => {
      if (event === "page") pageListeners.delete(fn);
    },
  } as unknown as BrowserContext;
  return {
    ctx,
    firePage: (p) => {
      pages.push(p);
      for (const fn of [...pageListeners]) fn(p);
    },
  };
}

function makeDialog(message: string): Dialog & {
  accept: ReturnType<typeof vi.fn>;
  dismiss: ReturnType<typeof vi.fn>;
} {
  const accept = vi.fn(async () => undefined);
  const dismiss = vi.fn(async () => undefined);
  return {
    type: () => "alert",
    message: () => message,
    defaultValue: () => "",
    accept,
    dismiss,
  } as unknown as Dialog & { accept: typeof accept; dismiss: typeof dismiss };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe("attachDialogPolicy with { root } scoping (attached mode)", () => {
  it("handles dialogs only on the leased tab and its popups, never on unrelated user tabs", async () => {
    const userTab = fakePage(null);
    const leasedTab = fakePage(null);
    const { ctx, firePage } = fakeContext([userTab.page, leasedTab.page]);
    const state = new DialogPolicyState({ mode: "accept" });

    const unwire = attachDialogPolicy(ctx, state, null, { root: leasedTab.page });

    // Only the leased tab is wired initially; the user's tab is untouched.
    expect(leasedTab.listenerCount()).toBe(1);
    expect(userTab.listenerCount()).toBe(0);
    expect(state.hasPage(leasedTab.page)).toBe(true);
    expect(state.hasPage(userTab.page)).toBe(false);

    // Dialog on the leased tab is handled.
    const leasedDlg = makeDialog("from leased");
    await leasedTab.fireDialog(leasedDlg);
    expect(leasedDlg.accept).toHaveBeenCalledTimes(1);

    // Dialog on the user's tab is NOT hijacked.
    const userDlg = makeDialog("from user");
    await userTab.fireDialog(userDlg);
    expect(userDlg.accept).not.toHaveBeenCalled();
    expect(userDlg.dismiss).not.toHaveBeenCalled();

    // A popup opened by the leased tab IS handled, as is a nested popup opened by it.
    const leasedPopup = fakePage(leasedTab.page);
    firePage(leasedPopup.page);
    await flush();
    expect(leasedPopup.listenerCount()).toBe(1);
    const popupDlg = makeDialog("from popup");
    await leasedPopup.fireDialog(popupDlg);
    expect(popupDlg.accept).toHaveBeenCalledTimes(1);

    const nestedPopup = fakePage(leasedPopup.page);
    firePage(nestedPopup.page);
    await flush();
    expect(nestedPopup.listenerCount()).toBe(1);
    const nestedDlg = makeDialog("from nested");
    await nestedPopup.fireDialog(nestedDlg);
    expect(nestedDlg.accept).toHaveBeenCalledTimes(1);

    // A popup opened by the user's tab or a brand-new unrelated tab is NOT handled.
    const userPopup = fakePage(userTab.page);
    const otherTab = fakePage(null);
    firePage(userPopup.page);
    firePage(otherTab.page);
    await flush();
    expect(userPopup.listenerCount()).toBe(0);
    expect(otherTab.listenerCount()).toBe(0);

    // Unwiring detaches every owned page listener and ignores later popups.
    unwire();
    expect(leasedTab.listenerCount()).toBe(0);
    expect(leasedPopup.listenerCount()).toBe(0);
    expect(nestedPopup.listenerCount()).toBe(0);
    expect(leasedTab.closeListenerCount()).toBe(0);
    expect(leasedPopup.closeListenerCount()).toBe(0);
    expect(nestedPopup.closeListenerCount()).toBe(0);

    const latePopup = fakePage(leasedTab.page);
    firePage(latePopup.page);
    await flush();
    expect(latePopup.listenerCount()).toBe(0);
  });

  it("lets two attached sessions on the same context hold independent dialog policies", async () => {
    const tabA = fakePage(null);
    const tabB = fakePage(null);
    const { ctx } = fakeContext([tabA.page, tabB.page]);
    const stateA = new DialogPolicyState({ mode: "accept" });
    const stateB = new DialogPolicyState({ mode: "dismiss" });

    const offA = attachDialogPolicy(ctx, stateA, null, { root: tabA.page });
    const offB = attachDialogPolicy(ctx, stateB, null, { root: tabB.page });

    const dlgA = makeDialog("A");
    const dlgB = makeDialog("B");
    await tabA.fireDialog(dlgA);
    await tabB.fireDialog(dlgB);

    expect(dlgA.accept).toHaveBeenCalledTimes(1);
    expect(dlgA.dismiss).not.toHaveBeenCalled();
    expect(dlgB.dismiss).toHaveBeenCalledTimes(1);
    expect(dlgB.accept).not.toHaveBeenCalled();

    offA();
    offB();
  });

  it("does not wire a popup that already closed before opener() resolves", async () => {
    const leasedTab = fakePage(null);
    const { ctx, firePage } = fakeContext([leasedTab.page]);
    const state = new DialogPolicyState({ mode: "accept" });
    const unwire = attachDialogPolicy(ctx, state, null, { root: leasedTab.page });

    let resolveOpener!: (p: Page | null) => void;
    const fastPopup = fakePage(null);
    (fastPopup.page as unknown as { opener: () => Promise<Page | null> }).opener = () =>
      new Promise<Page | null>((resolve) => {
        resolveOpener = resolve;
      });

    firePage(fastPopup.page);
    fastPopup.close();
    resolveOpener(leasedTab.page);
    await flush();

    expect(fastPopup.listenerCount()).toBe(0);
    expect(state.hasPage(fastPopup.page)).toBe(false);
    unwire();
  });
});
