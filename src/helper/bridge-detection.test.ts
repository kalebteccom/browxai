// Ending a wait as detected (RFC 0029): `completeDetected` ends an acknowledge
// wait and nothing else, the countdown hook holds it for the in-page control,
// and the operator channel withdraws the request with outcome `detected`. Real
// Chromium coverage is in test/keystone/await-human-until.keystone.test.ts.

import { afterEach, describe, it, expect, vi } from "vitest";
import { BrowxBridge, type BrowxSignal, type PendingDetection } from "./bridge.js";
import { DETECTION_COUNTDOWN_MS } from "./human-detection.js";
import type { OperatorChannel, OperatorPrompt } from "./operator-channel.js";

const DETECTED = { rule: "auto", url: "https://app.example/home" } as const;
const ack = (prompt = "sign in"): OperatorPrompt => ({
  kind: "human",
  humanKind: "acknowledge",
  prompt,
});

function devtoolsBridge(): BrowxBridge {
  const b = new BrowxBridge();
  (b as unknown as { channels: Map<unknown, unknown> }).channels.set({}, {});
  return b;
}

function deliver(b: BrowxBridge, sig: Omit<BrowxSignal, "ts">): void {
  (b as unknown as { onSignal(s: BrowxSignal): void }).onSignal({ ...sig, ts: Date.now() });
}

afterEach(() => vi.useRealTimers());

describe("BrowxBridge.completeDetected on the DevTools path", () => {
  it("ends an acknowledge wait as detected, with no via", async () => {
    const b = devtoolsBridge();
    const waiting = b.awaitSignal("proceed", 5_000, "t1", ack(), { abortable: true });
    await expect(b.completeDetected("t1", DETECTED)).resolves.toBe("completed");
    const sig = await waiting;
    expect(sig).toMatchObject({ name: "proceed", data: null, detected: DETECTED });
    expect(sig.via).toBeUndefined();
    expect(b.pendingWaiters()).toBe(0);
  });

  it.each(["confirm", "choose", "input"] as const)(
    "refuses a %s wait, which stays pending for the person",
    async (humanKind) => {
      const b = devtoolsBridge();
      const waiting = b.awaitSignal("respond", 5_000, "t2", {
        kind: "human",
        humanKind,
        prompt: "decide",
      });
      await expect(b.completeDetected("t2", DETECTED)).resolves.toBe("refused");
      expect(b.pendingWaiters()).toBe(1);
      deliver(b, { name: "respond", data: { kind: humanKind, value: 1 }, ticket: "t2" });
      await expect(waiting).resolves.toMatchObject({ name: "respond" });
    },
  );

  it("refuses a confirm hook, a policy prompt and a wait with no prompt form", async () => {
    const b = devtoolsBridge();
    const hook = b.awaitSignal("respond", 5_000, "h1", {
      kind: "approval",
      scope: "navigate_off_allowlist",
      tool: "navigate",
      summary: "leave",
    });
    const bare = b.awaitSignal("proceed", 5_000, "h2");
    await expect(b.completeDetected("h1", DETECTED)).resolves.toBe("refused");
    await expect(b.completeDetected("h2", DETECTED)).resolves.toBe("refused");
    expect(b.pendingWaiters()).toBe(2);
    deliver(b, { name: "respond", data: { kind: "confirm", value: false }, ticket: "h1" });
    deliver(b, { name: "proceed", data: null, ticket: "h2" });
    await expect(hook).resolves.toMatchObject({ data: { value: false } });
    await expect(bare).resolves.not.toHaveProperty("detected");
  });

  it("answers no-wait for an unknown ticket or a wait that already ended", async () => {
    const b = devtoolsBridge();
    await expect(b.completeDetected("nope", DETECTED)).resolves.toBe("no-wait");
    const waiting = b.awaitSignal("proceed", 5_000, "t3", ack());
    deliver(b, { name: "proceed", data: null, ticket: "t3", via: "devtools" });
    await waiting;
    await expect(b.completeDetected("t3", DETECTED)).resolves.toBe("no-wait");
  });
});

describe("the countdown hook", () => {
  it("holds the wait for the countdown, then ends it", async () => {
    vi.useFakeTimers();
    const b = devtoolsBridge();
    const seen: PendingDetection[] = [];
    b.onDetectionPending((p) => {
      seen.push(p);
      return true;
    });
    const waiting = b.awaitSignal("proceed", 60_000, "c1", ack(), { abortable: true });
    let ended = false;
    void waiting.then(() => (ended = true));
    const outcome = b.completeDetected("c1", DETECTED);
    await vi.advanceTimersByTimeAsync(DETECTION_COUNTDOWN_MS - 10);
    expect(ended).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ ticket: "c1", detected: DETECTED, countdownMs: 3_000 });
    await vi.advanceTimersByTimeAsync(20);
    await expect(outcome).resolves.toBe("completed");
    await expect(seen[0]!.outcome).resolves.toBe("completed");
    await expect(waiting).resolves.toMatchObject({ detected: DETECTED });
  });

  it("a countdown that runs out on a page that moved on is lapsed, and the wait stays open", async () => {
    vi.useFakeTimers();
    const b = devtoolsBridge();
    const seen: PendingDetection[] = [];
    b.onDetectionPending((p) => {
      seen.push(p);
      return true;
    });
    const waiting = b.awaitSignal("proceed", 60_000, "c9", ack(), { abortable: true });
    let holds = true;
    const outcome = b.completeDetected("c9", DETECTED, () => holds);
    await vi.advanceTimersByTimeAsync(1_000);
    holds = false;
    await vi.advanceTimersByTimeAsync(DETECTION_COUNTDOWN_MS);
    await expect(outcome).resolves.toBe("lapsed");
    await expect(seen[0]!.outcome).resolves.toBe("lapsed");
    expect(b.pendingWaiters()).toBe(1);
    holds = true;
    const again = b.completeDetected("c9", DETECTED, () => holds);
    await vi.advanceTimersByTimeAsync(DETECTION_COUNTDOWN_MS + 10);
    await expect(again).resolves.toBe("completed");
    await expect(waiting).resolves.toMatchObject({ detected: DETECTED });
  });

  it("Not yet keeps the wait open and turns detection off for the rest of it", async () => {
    vi.useFakeTimers();
    const b = devtoolsBridge();
    b.onDetectionPending((p) => {
      setTimeout(() => p.veto(), 500);
      return true;
    });
    const waiting = b.awaitSignal("proceed", 60_000, "c2", ack(), { abortable: true });
    const outcome = b.completeDetected("c2", DETECTED);
    await vi.advanceTimersByTimeAsync(600);
    await expect(outcome).resolves.toBe("vetoed");
    await vi.advanceTimersByTimeAsync(DETECTION_COUNTDOWN_MS * 2);
    expect(b.pendingWaiters()).toBe(1);
    await expect(b.completeDetected("c2", DETECTED)).resolves.toBe("vetoed");
    deliver(b, { name: "proceed", data: null, ticket: "c2", via: "devtools" });
    await expect(waiting).resolves.toMatchObject({ via: "devtools" });
  });

  it("the person's Done during the countdown wins", async () => {
    vi.useFakeTimers();
    const b = devtoolsBridge();
    let pending: PendingDetection | undefined;
    b.onDetectionPending((p) => {
      pending = p;
      return true;
    });
    const waiting = b.awaitSignal("proceed", 60_000, "c3", ack(), { abortable: true });
    const outcome = b.completeDetected("c3", DETECTED);
    await vi.advanceTimersByTimeAsync(1_000);
    deliver(b, { name: "proceed", data: null, ticket: "c3", via: "devtools" });
    const sig = await waiting;
    expect(sig.via).toBe("devtools");
    expect(sig.detected).toBeUndefined();
    await expect(outcome).resolves.toBe("no-wait");
    await expect(pending!.outcome).resolves.toBe("no-wait");
  });

  it("a listener that shows nothing, or throws, does not hold the wait", async () => {
    const b = devtoolsBridge();
    const off = b.onDetectionPending(() => false);
    b.onDetectionPending(() => {
      throw new Error("control gone");
    });
    const waiting = b.awaitSignal("proceed", 5_000, "c4", ack());
    await expect(b.completeDetected("c4", DETECTED)).resolves.toBe("completed");
    await expect(waiting).resolves.toMatchObject({ detected: DETECTED });
    off();
  });

  it("single-flights overlapping completeDetected calls so veto applies to both", async () => {
    vi.useFakeTimers();
    const b = devtoolsBridge();
    const listener = vi.fn((p: PendingDetection) => {
      setTimeout(() => p.veto(), 500);
      return true;
    });
    b.onDetectionPending(listener);
    const waiting = b.awaitSignal("proceed", 60_000, "ov1", ack(), { abortable: true });
    const first = b.completeDetected("ov1", DETECTED);
    const second = b.completeDetected("ov1", DETECTED);
    await vi.advanceTimersByTimeAsync(600);
    await expect(first).resolves.toBe("vetoed");
    await expect(second).resolves.toBe("vetoed");
    expect(listener).toHaveBeenCalledOnce();
    expect(b.pendingWaiters()).toBe(1);
    deliver(b, { name: "proceed", data: null, ticket: "ov1", via: "devtools" });
    await expect(waiting).resolves.toMatchObject({ via: "devtools" });
  });

  it("honors synchronous veto() even when the listener returns false", async () => {
    const b = devtoolsBridge();
    let seen: PendingDetection | undefined;
    b.onDetectionPending((p) => {
      seen = p;
      p.veto();
      return false;
    });
    const waiting = b.awaitSignal("proceed", 5_000, "sv1", ack());
    await expect(b.completeDetected("sv1", DETECTED)).resolves.toBe("vetoed");
    await expect(seen!.outcome).resolves.toBe("vetoed");
    expect(b.pendingWaiters()).toBe(1);
    deliver(b, { name: "proceed", data: null, ticket: "sv1", via: "devtools" });
    await expect(waiting).resolves.toMatchObject({ via: "devtools" });
  });

  it("treats a throwing stillHolds() as lapsed and settles outcome cleanly", async () => {
    vi.useFakeTimers();
    const b = devtoolsBridge();
    const seen: PendingDetection[] = [];
    b.onDetectionPending((p) => {
      seen.push(p);
      return true;
    });
    const waiting = b.awaitSignal("proceed", 60_000, "th1", ack());
    const outcome = b.completeDetected("th1", DETECTED, () => {
      throw new Error("probe failed");
    });
    await vi.advanceTimersByTimeAsync(DETECTION_COUNTDOWN_MS + 10);
    await expect(outcome).resolves.toBe("lapsed");
    await expect(seen[0]!.outcome).resolves.toBe("lapsed");
    expect(b.pendingWaiters()).toBe(1);
    deliver(b, { name: "proceed", data: null, ticket: "th1", via: "devtools" });
    await expect(waiting).resolves.toMatchObject({ via: "devtools" });
  });
});

describe("BrowxBridge.completeDetected on the operator channel", () => {
  function operatorBridge(): { b: BrowxBridge; detects: AbortSignal[] } {
    const detects: AbortSignal[] = [];
    const ask = vi.fn<OperatorChannel["ask"]>(
      (_req, _signal, detect) =>
        new Promise((_resolve, reject) => {
          if (detect) detects.push(detect);
          detect?.addEventListener("abort", () => reject(new Error("ended as detected")));
        }),
    );
    return { b: new BrowxBridge({ operator: { ask, close: () => undefined } }), detects };
  }

  it("withdraws the request with no countdown, even with a listener", async () => {
    const { b, detects } = operatorBridge();
    const listener = vi.fn(() => true);
    b.onDetectionPending(listener);
    const waiting = b.awaitSignal("proceed", 60_000, "o1", ack(), { abortable: true });
    await vi.waitFor(() => expect(detects).toHaveLength(1));
    await expect(b.completeDetected("o1", DETECTED)).resolves.toBe("completed");
    expect(detects[0]!.aborted).toBe(true);
    await expect(waiting).resolves.toMatchObject({ name: "proceed", detected: DETECTED });
    expect(listener).not.toHaveBeenCalled();
  });

  it("refuses a confirm on the operator channel and leaves the request alone", async () => {
    const { b, detects } = operatorBridge();
    void b
      .awaitSignal("respond", 60_000, "o2", { kind: "human", humanKind: "confirm", prompt: "ok?" })
      .catch(() => undefined);
    await vi.waitFor(() => expect(detects).toHaveLength(1));
    await expect(b.completeDetected("o2", DETECTED)).resolves.toBe("refused");
    expect(detects[0]!.aborted).toBe(false);
    await b.detach();
  });
});
