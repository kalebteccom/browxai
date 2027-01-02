import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST_WIRE_PAGE_CALL_MS } from "../util/deadline.js";
import { SessionPopups } from "./session-popups.js";

const cdp = Promise.resolve({} as CDPSession);
const popup = (closed = false): Page & EventEmitter =>
  Object.assign(new EventEmitter(), { isClosed: () => closed }) as unknown as Page & EventEmitter;

describe("SessionPopups", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("skips a popup that closed", async () => {
    const popups = new SessionPopups();
    const [open, gone] = [popup(), popup()];
    for (const p of [open, gone, popup(true)]) popups.track(p, cdp);
    gone.emit("close");
    const seen: Page[] = [];
    await popups.each(async (p) => void seen.push(p));
    expect(seen).toEqual([open]);
  });

  it("goes on past a popup that fails and one that never answers", async () => {
    const popups = new SessionPopups();
    const [failing, stuck, fine] = [popup(), popup(), popup()];
    for (const p of [failing, stuck, fine]) popups.track(p, cdp);
    const done: Page[] = [];
    const all = popups.each(async (p) => {
      if (p === failing) throw new Error("no answer");
      if (p === stuck) await new Promise(() => undefined);
      done.push(p);
    });
    await vi.advanceTimersByTimeAsync(POST_WIRE_PAGE_CALL_MS);
    await all;
    expect(done).toEqual([fine]);
  });
});
