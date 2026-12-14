// Cancel paths of `awaitSignal`: a person's `__browx.abort(reason, ticket)`
// from the isolated world, and the caller's own AbortSignal (the MCP request
// was cancelled). Real Chromium coverage of the same paths is in
// test/keystone/await-human-cancel.keystone.test.ts.

import { describe, it, expect, vi } from "vitest";
import { BrowxBridge, HUMAN_ABORTED, HUMAN_CANCELLED, type BrowxSignal } from "./bridge.js";
import type { OperatorChannel } from "./operator-channel.js";

/** A bridge that believes one page carries the channel, so DevTools waits are
 *  allowed without a browser. */
function devtoolsBridge(): BrowxBridge {
  const b = new BrowxBridge();
  (b as unknown as { channels: Map<unknown, unknown> }).channels.set({}, {});
  return b;
}

/** Deliver a signal as if it came over the isolated-world binding. */
function deliver(b: BrowxBridge, sig: Omit<BrowxSignal, "ts">): void {
  (b as unknown as { onSignal(s: BrowxSignal): void }).onSignal({ ...sig, ts: Date.now() });
}

describe("BrowxBridge: abort from the isolated world", () => {
  it("ends an abortable wait with human-aborted and the cleaned reason", async () => {
    const b = devtoolsBridge();
    const waiting = b.awaitSignal("proceed", 5_000, "a1b2c3", undefined, { abortable: true });
    deliver(b, { name: "abort", data: "wrong\naccount\u0007", ticket: "a1b2c3" });
    await expect(waiting).rejects.toThrow(`${HUMAN_ABORTED}: wrong account`);
    expect(b.pendingWaiters()).toBe(0);
  });

  it("uses a fixed reason when none is given, and cuts a long one", async () => {
    const b = devtoolsBridge();
    const first = b.awaitSignal("respond", 5_000, "t1", undefined, { abortable: true });
    deliver(b, { name: "abort", data: null, ticket: "t1" });
    await expect(first).rejects.toThrow(/human-aborted: the person cancelled the prompt$/);
    const second = b.awaitSignal("respond", 5_000, "t2", undefined, { abortable: true });
    deliver(b, { name: "abort", data: "x".repeat(500), ticket: "t2" });
    const err = (await second.catch((e: Error) => e)) as Error;
    expect(err.message).toBe(`${HUMAN_ABORTED}: ${"x".repeat(200)}`);
  });

  it("strips C1, line separators and bidi controls, and reads at most 800 characters", async () => {
    const b = devtoolsBridge();
    const hidden = "a\u0085b\u009fc d e‮f⁦g⁩h\u007fi";
    const first = b.awaitSignal("proceed", 5_000, "s1", undefined, { abortable: true });
    deliver(b, { name: "abort", data: hidden, ticket: "s1" });
    await expect(first).rejects.toThrow(`${HUMAN_ABORTED}: a b c d e f g h i`);
    // Past the 800-character read limit nothing counts, even text that would
    // fit the 200-character cap after cleaning.
    const second = b.awaitSignal("proceed", 5_000, "s2", undefined, { abortable: true });
    deliver(b, { name: "abort", data: "\u0001".repeat(800) + "tail", ticket: "s2" });
    await expect(second).rejects.toThrow(/human-aborted: the person cancelled the prompt$/);
  });

  it("drops an abort with no ticket or the wrong ticket", async () => {
    const b = devtoolsBridge();
    const waiting = b.awaitSignal("proceed", 5_000, "right", undefined, { abortable: true });
    deliver(b, { name: "abort", data: "no ticket", ticket: null });
    deliver(b, { name: "abort", data: "stale", ticket: "wrong" });
    expect(b.pendingWaiters()).toBe(1);
    deliver(b, { name: "proceed", data: null, ticket: "right", via: "devtools" });
    await expect(waiting).resolves.toMatchObject({ name: "proceed", via: "devtools" });
  });

  it("leaves a wait that did not opt in alone, so a confirm hook ignores abort", async () => {
    const b = devtoolsBridge();
    const hook = b.awaitSignal("respond", 5_000, "hook01");
    deliver(b, { name: "abort", data: "nope", ticket: "hook01" });
    expect(b.pendingWaiters()).toBe(1);
    deliver(b, { name: "respond", data: { kind: "confirm", value: false }, ticket: "hook01" });
    await expect(hook).resolves.toMatchObject({ data: { value: false } });
  });
});

describe("BrowxBridge: the caller's cancel signal", () => {
  it("ends a DevTools wait and removes its waiter", async () => {
    const b = devtoolsBridge();
    const ac = new AbortController();
    const waiting = b.awaitSignal("proceed", 60_000, "c0ffee", undefined, { signal: ac.signal });
    expect(b.pendingWaiters()).toBe(1);
    ac.abort();
    await expect(waiting).rejects.toThrow(HUMAN_CANCELLED);
    expect(b.pendingWaiters()).toBe(0);
    // A late answer with the same ticket answers nothing.
    deliver(b, { name: "proceed", data: null, ticket: "c0ffee" });
    expect(b.pendingWaiters()).toBe(0);
  });

  it("refuses at once when the signal is already aborted", async () => {
    const b = devtoolsBridge();
    const ac = new AbortController();
    ac.abort();
    await expect(
      b.awaitSignal("proceed", 1_000, "t", undefined, { signal: ac.signal }),
    ).rejects.toThrow(HUMAN_CANCELLED);
    expect(b.pendingWaiters()).toBe(0);
  });

  it("withdraws an operator request and reports the cancel, not a detach", async () => {
    let seen: AbortSignal | undefined;
    const ask = vi.fn<OperatorChannel["ask"]>(
      (_req, s) =>
        new Promise((_resolve, reject) => {
          seen = s;
          s?.addEventListener("abort", () => reject(new Error("bridge detached")));
        }),
    );
    const b = new BrowxBridge({ operator: { ask, close: () => undefined } });
    const ac = new AbortController();
    const waiting = b.awaitSignal(
      "proceed",
      60_000,
      "t",
      { kind: "human", humanKind: "acknowledge", prompt: "sign in" },
      { signal: ac.signal, abortable: true },
    );
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    ac.abort();
    await expect(waiting).rejects.toThrow(HUMAN_CANCELLED);
    expect(seen?.aborted).toBe(true);
    expect(b.isDetached()).toBe(false);
  });

  it("marks an operator answer with via operator", async () => {
    const b = new BrowxBridge({
      operator: { ask: async () => ({ decision: "done" }), close: () => undefined },
    });
    await expect(
      b.awaitSignal("proceed", 1_000, "t", {
        kind: "human",
        humanKind: "acknowledge",
        prompt: "p",
      }),
    ).resolves.toMatchObject({ name: "proceed", via: "operator" });
  });
});
