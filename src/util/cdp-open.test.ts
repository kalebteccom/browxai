import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { CDP_OPEN_MS, openCdp, targetInfoOf } from "./cdp-open.js";
import { DeadlineError } from "./deadline.js";

const page = {} as Page;

function session(send: () => Promise<unknown>) {
  const detach = vi.fn(async () => undefined);
  return { detach, cdp: { send, detach } as unknown as CDPSession };
}

describe("opening a CDP session", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("returns the session and leaves it attached", async () => {
    const { cdp, detach } = session(async () => ({}));
    await expect(openCdp(async () => cdp)).resolves.toBe(cdp);
    await vi.advanceTimersByTimeAsync(CDP_OPEN_MS);
    expect(detach).not.toHaveBeenCalled();
  });

  it("gives up at the limit, and detaches a session that arrives later", async () => {
    const { cdp, detach } = session(async () => ({}));
    let arrive: (s: CDPSession) => void = () => undefined;
    const opened = openCdp(() => new Promise((resolve) => (arrive = resolve)));
    const refused = expect(opened).rejects.toBeInstanceOf(DeadlineError);
    await vi.advanceTimersByTimeAsync(CDP_OPEN_MS);
    await refused;
    expect(detach).not.toHaveBeenCalled();
    arrive(cdp);
    await vi.advanceTimersByTimeAsync(0);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("throws the browser's own error", async () => {
    const failed = openCdp(async () => {
      throw new Error("Target closed");
    });
    await expect(failed).rejects.toThrow("Target closed");
  });

  it("detaches after a target lookup, answered or not", async () => {
    const info = { targetId: "T1", type: "page" };
    const answered = session(async () => ({ targetInfo: info }));
    const contextOf = (cdp: CDPSession) =>
      ({ newCDPSession: async () => cdp }) as unknown as BrowserContext;
    await expect(targetInfoOf(contextOf(answered.cdp), page)).resolves.toEqual(info);
    expect(answered.detach).toHaveBeenCalledTimes(1);

    const silent = session(() => new Promise(() => undefined));
    const refused = expect(targetInfoOf(contextOf(silent.cdp), page)).rejects.toBeInstanceOf(
      DeadlineError,
    );
    await vi.advanceTimersByTimeAsync(CDP_OPEN_MS);
    await refused;
    expect(silent.detach).toHaveBeenCalledTimes(1);
  });
});
