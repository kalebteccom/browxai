// Attached sessions share one browser context, and it outlives each of them. A session
// that closed must not go on answering dialogs or cancelling downloads there.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import { BrowxBridge } from "../helper/bridge.js";
import { ConsoleBuffer } from "../page/console.js";
import { attachDownloadCapture, DownloadsRegistry } from "../page/downloads.js";
import { attachDialogPolicy, DialogPolicyState } from "./dialog.js";
import { closeGuarded } from "./guarded-close.js";

function sharedContext() {
  const page = Object.assign(new EventEmitter(), { evaluate: async () => undefined });
  const later = Object.assign(new EventEmitter(), { evaluate: async () => undefined });
  const pages = [page];
  const context = Object.assign(new EventEmitter(), {
    pages: () => pages,
    addInitScript: async () => undefined,
    newCDPSession: async () => {
      throw new Error("no CDP");
    },
  });
  for (const p of [page, later]) Object.assign(p, { context: () => context });
  const listeners = () =>
    [context, page, later].flatMap((e) =>
      e.eventNames().map((n) => `${String(n)}:${e.listenerCount(n)}`),
    );
  return {
    context: context as unknown as BrowserContext,
    page: page as unknown as Page,
    openLater: () => {
      pages.push(later);
      context.emit("page", later);
    },
    listeners,
  };
}

describe("detaching a session from a shared context leaves no listener", () => {
  it("dialog policy, on pages opened later too", () => {
    const s = sharedContext();
    const off = attachDialogPolicy(s.context, new DialogPolicyState());
    s.openLater();
    expect(s.listeners()).toEqual(["page:1", "dialog:1", "close:1", "dialog:1", "close:1"]);
    off();
    expect(s.listeners()).toEqual([]);
  });

  it("download capture and console", () => {
    const s = sharedContext();
    const offs = [
      attachDownloadCapture(s.context, new DownloadsRegistry("/tmp/browx-shared")),
      new ConsoleBuffer().attach(s.page),
    ];
    expect(s.listeners()).toHaveLength(4);
    for (const off of offs) off();
    expect(s.listeners()).toEqual([]);
  });

  it("the human channel", async () => {
    const s = sharedContext();
    const bridge = new BrowxBridge();
    await bridge.attach(s.context, { root: s.page });
    expect(s.listeners()).toEqual(["page:1"]);
    await bridge.detach();
    expect(s.listeners()).toEqual([]);
  });
});

describe("closeGuarded and a session's listeners", () => {
  it.each([
    { mode: "attached" as const, steps: ["unwire", "close"] },
    { mode: "persistent" as const, steps: ["close"] },
  ])("$mode: $steps", async ({ mode, steps }) => {
    const seen: string[] = [];
    const close = vi.fn(async () => void seen.push("close"));
    await closeGuarded({
      mode,
      session: { close } as never,
      unwire: () => void seen.push("unwire"),
    });
    expect(seen).toEqual(steps);
  });
});
