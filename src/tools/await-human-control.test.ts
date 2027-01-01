import { afterEach, describe, expect, it } from "vitest";
import { BrowxBridge } from "../helper/bridge.js";
import type { OperatorChannel } from "../helper/operator-channel.js";
import { controlSpec, withHumanControl } from "./await-human-control.js";

const saved = process.env.LC_ALL;
afterEach(() => {
  if (saved === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = saved;
});

describe("controlSpec", () => {
  it("cleans the agent's prompt to one line and sanitises URLs", () => {
    process.env.LC_ALL = "en_US.UTF-8";
    const spec = controlSpec(
      {
        kind: "acknowledge",
        prompt: "Sign in\nat https://idp.example/cb?code=SECRET\tthen\u202e press Done",
        secret: false,
        ticket: "a1b2c3",
      },
      "browxai-abc",
      "maple 🦊 42",
    );
    expect(spec.prompt).toBe("Sign in at https://idp.example/cb?… then press Done");
    expect(spec.strings.title).toBe("An AI is waiting for you");
    expect(spec.armMs).toBe(600);
    expect(spec.strings.cue).toBe("Check phrase: maple 🦊 42");
  });

  it("cuts choices and keeps at most 32", () => {
    const choices = Array.from({ length: 40 }, (_, i) => `${"x".repeat(150)}${i}`);
    const spec = controlSpec(
      { kind: "choose", prompt: "pick", choices, secret: false, ticket: "t" },
      "w",
      "c",
    );
    expect(spec.choices).toHaveLength(32);
    expect(spec.strings.pick).not.toBe("");
    expect(spec.strings.omitted).toContain("8");
    expect(spec.choices[0]!.length).toBe(100);
  });

  it("names the DevTools path for a secret and never asks for it in the page", () => {
    process.env.LC_ALL = "es_ES.UTF-8";
    const spec = controlSpec(
      { kind: "input", prompt: "password", secret: true, ticket: "beef01" },
      "browxai-0123",
      "maple 🦊 42",
    );
    expect(spec.secret).toBe(true);
    expect(spec.strings.notice).toContain('"browxai-0123"');
    expect(spec.strings.notice).toContain(`__browx.input('…', "beef01")`);
    expect(spec.strings.done).toBe("Hecho");
  });

  it("mints a fresh token per prompt and leaves the countdown's seconds to the page", () => {
    process.env.LC_ALL = "es_ES.UTF-8";
    const ask = { kind: "acknowledge", prompt: "sign in", secret: false, ticket: "t" } as const;
    const a = controlSpec(ask, "w", "c");
    const b = controlSpec(ask, "w", "c");
    expect(a.token).toMatch(/^[0-9a-f]{32}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.countdownMs).toBe(3_000);
    expect(a.strings.notYet).toBe("Todavía no");
    expect(a.strings.countdown).toContain("{seconds} s");
  });

  it("a secret flag on another kind draws no secret notice", () => {
    const spec = controlSpec(
      { kind: "confirm", prompt: "ok?", secret: true, ticket: "t" },
      "w",
      "c",
    );
    expect(spec.secret).toBe(false);
  });
});

describe("withHumanControl", () => {
  it("draws nothing and only waits when the operator channel is on", async () => {
    const operator = { ask: () => new Promise(() => undefined), close: () => undefined };
    const bridge = new BrowxBridge({ operator: operator as unknown as OperatorChannel });
    let shown = 0;
    bridge.control.show = () => {
      shown++;
      return { hide: async () => undefined };
    };
    const out = await withHumanControl(
      bridge,
      { kind: "acknowledge", prompt: "p", secret: false, ticket: "t" },
      async () => "waited",
    );
    expect(out).toBe("waited");
    expect(shown).toBe(0);
  });

  it("takes the control down when the wait fails", async () => {
    const bridge = new BrowxBridge();
    const calls: string[] = [];
    bridge.control.show = () => {
      calls.push("show");
      return { hide: async () => void calls.push("hide") };
    };
    await expect(
      withHumanControl(bridge, { kind: "input", prompt: "p", secret: false, ticket: "t" }, () =>
        Promise.reject(new Error("timed out")),
      ),
    ).rejects.toThrow("timed out");
    expect(calls).toEqual(["show", "hide"]);
  });

  it("listens for detection only while the control is shown", async () => {
    const bridge = new BrowxBridge();
    bridge.control.show = () => ({ hide: async () => undefined });
    const seen: string[] = [];
    bridge.control.countdown = (p) => {
      seen.push(p.ticket);
      return true;
    };
    const listeners = (): number =>
      (bridge as unknown as { desk: { listeners: Set<unknown> } }).desk.listeners.size;
    await withHumanControl(
      bridge,
      { kind: "acknowledge", prompt: "p", secret: false, ticket: "t" },
      async () => {
        expect(listeners()).toBe(1);
        return null;
      },
    );
    expect(listeners()).toBe(0);
  });

  it("takes the control down if subscribing to detection pending throws", async () => {
    const bridge = new BrowxBridge();
    const calls: string[] = [];
    bridge.control.show = () => {
      calls.push("show");
      return { hide: async () => void calls.push("hide") };
    };
    bridge.onDetectionPending = () => {
      throw new Error("subscribe failed");
    };
    await expect(
      withHumanControl(
        bridge,
        { kind: "acknowledge", prompt: "p", secret: false, ticket: "t" },
        () => Promise.resolve("never"),
      ),
    ).rejects.toThrow("subscribe failed");
    expect(calls).toEqual(["show", "hide"]);
  });
});
