// `via: "control"` and Not yet on the bridge (RFC 0029). The in-page control
// sends each answer with the random token minted for its prompt; the bridge
// marks the answer `control` only when the token matches that prompt's, and a
// Not yet counts only from the control. Real Chromium coverage is in
// test/keystone/human-control.keystone.test.ts.

import { describe, it, expect, vi } from "vitest";
import type { Page } from "playwright-core";
import { BrowxBridge } from "./bridge.js";
import type { HumanControlSpec } from "./human-control-types.js";

const TOKEN = "a".repeat(32);

function bridgeWithControl(ticket: string): { b: BrowxBridge; hide: () => Promise<void> } {
  const b = new BrowxBridge();
  (b as unknown as { channels: Map<unknown, unknown> }).channels.set({}, {});
  const spec = { tag: "browx-x", ticket, token: TOKEN } as unknown as HumanControlSpec;
  const shown = b.control.show(spec);
  return { b, hide: () => shown.hide() };
}

function payload(b: BrowxBridge, body: Record<string, unknown>): void {
  const page = { url: () => "https://app.example/login" } as unknown as Page;
  (b as unknown as { onPayload(p: string, page: Page): void }).onPayload(
    JSON.stringify({ kind: "signal", data: null, ...body }),
    page,
  );
}

describe("via on a DevTools-path answer", () => {
  it("is control when the answer carries the prompt's token", async () => {
    const { b, hide } = bridgeWithControl("t1");
    const waiting = b.awaitSignal("proceed", 5_000, "t1");
    payload(b, { name: "proceed", ticket: "t1", control: TOKEN });
    await expect(waiting).resolves.toMatchObject({ name: "proceed", via: "control" });
    await hide();
  });

  it.each([
    ["no token", undefined],
    ["a wrong token", "b".repeat(32)],
    ["a non-string token", 42],
  ])("is devtools with %s", async (_label, control) => {
    const { b, hide } = bridgeWithControl("t2");
    const waiting = b.awaitSignal("proceed", 5_000, "t2");
    payload(b, { name: "proceed", ticket: "t2", control });
    await expect(waiting).resolves.toMatchObject({ via: "devtools" });
    await hide();
  });

  it("is devtools when the token belongs to another prompt", async () => {
    const { b, hide } = bridgeWithControl("t3");
    const other = b.awaitSignal("proceed", 5_000, "t4");
    payload(b, { name: "proceed", ticket: "t4", control: TOKEN });
    await expect(other).resolves.toMatchObject({ via: "devtools" });
    await hide();
  });

  it("is devtools once the control is down", async () => {
    const { b, hide } = bridgeWithControl("t5");
    await hide();
    const waiting = b.awaitSignal("proceed", 5_000, "t5");
    payload(b, { name: "proceed", ticket: "t5", control: TOKEN });
    await expect(waiting).resolves.toMatchObject({ via: "devtools" });
  });
});

describe("Not yet", () => {
  function withVeto(b: BrowxBridge, ticket: string): ReturnType<typeof vi.fn> {
    const veto = vi.fn();
    const countdowns = (
      b.control as unknown as {
        countdowns: Map<string, { veto: () => void; endsAt: number }>;
      }
    ).countdowns;
    countdowns.set(ticket, { veto, endsAt: Date.now() + 3_000 });
    return veto;
  }

  it("vetoes only from the control, and answers nothing", async () => {
    const { b, hide } = bridgeWithControl("t6");
    const veto = withVeto(b, "t6");
    const waiting = b.awaitSignal("proceed", 5_000, "t6");
    payload(b, { name: "veto", ticket: "t6" });
    payload(b, { name: "veto", ticket: "t6", control: "c".repeat(32) });
    expect(veto).not.toHaveBeenCalled();
    payload(b, { name: "veto", ticket: "t6", control: TOKEN });
    expect(veto).toHaveBeenCalledTimes(1);
    expect(b.pendingWaiters()).toBe(1);
    payload(b, { name: "proceed", ticket: "t6", control: TOKEN });
    await expect(waiting).resolves.toMatchObject({ name: "proceed", via: "control" });
    await hide();
  });

  it("does nothing when no countdown is showing", async () => {
    const { b, hide } = bridgeWithControl("t7");
    const waiting = b.awaitSignal(undefined, 5_000, "t7");
    payload(b, { name: "veto", ticket: "t7", control: TOKEN });
    expect(b.pendingWaiters()).toBe(1);
    payload(b, { name: "proceed", ticket: "t7" });
    await expect(waiting).resolves.toMatchObject({ name: "proceed" });
    await hide();
  });
});
