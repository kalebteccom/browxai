// The `native_desktop_app` prompt at session open, over a fake operator channel:
// the prompt it sends, the 90 second wait, the reason for each way it can end,
// and the refusal with no channel, which must stay word for word what it was.

import { describe, expect, it, vi } from "vitest";
import type { OperatorAsk, OperatorChannel } from "../helper/operator-channel.js";
import { operatorTimedOut } from "../helper/operator-channel.js";
import { requestFrame } from "../helper/operator-frames.js";
import type { ConfirmHook } from "../util/capabilities.js";
import { confirmNativeDesktopApp, isConfirmDenial } from "./confirm.js";
import {
  AX_ENHANCED_OPEN_WHY,
  AX_TREE_OPEN_WHY,
  BACKGROUND_AX_OPEN_WHY,
  DESKTOP_OPEN_WAIT_MS,
  confirmDesktopOpen,
  desktopOpenPrompt,
  desktopOpenWhy,
  type DesktopOpenAsk,
} from "./desktop-open-confirm.js";

const HOOKS: ReadonlySet<ConfirmHook> = new Set(["native_desktop_app"]);
const ASK: DesktopOpenAsk = {
  identity: "company.thebrowser.Browser",
  why: "on the built-in high-reach list (browser), so every session open asks a person",
  sessionId: "arc",
  category: "browser",
};

function channel(
  answer: (req: OperatorAsk) => Promise<{ decision: "approve" | "deny"; grant?: unknown }>,
  connected?: () => boolean,
): OperatorChannel & { asks: OperatorAsk[] } {
  const asks: OperatorAsk[] = [];
  return {
    asks,
    ask: vi.fn(async (req: OperatorAsk) => {
      asks.push(req);
      return (await answer(req)) as Awaited<ReturnType<OperatorChannel["ask"]>>;
    }),
    ...(connected ? { connected } : {}),
    close: () => undefined,
  };
}

const rejectWith = (message: string) => () => Promise.reject(new Error(message));

describe("the prompt", () => {
  it("is an approval on native_desktop_app for open_session, with the app and category as facts", () => {
    expect(desktopOpenPrompt(ASK)).toEqual({
      kind: "approval",
      scope: "native_desktop_app",
      tool: "open_session",
      summary:
        'open_session "company.thebrowser.Browser" on this desktop (on the built-in high-reach ' +
        "list (browser), so every session open asks a person)",
      app: "company.thebrowser.Browser",
      category: "browser",
    });
  });

  it("goes on the wire with no grant scopes, the facts as their own fields, and the session untrusted", () => {
    const { frame, rules } = requestFrame(
      "req_1",
      {
        session: "arc",
        timeoutMs: DESKTOP_OPEN_WAIT_MS,
        mask: (v) => v,
        prompt: desktopOpenPrompt(ASK),
      },
      0,
    );
    expect(frame).toMatchObject({
      kind: "approval",
      scope: "native_desktop_app",
      tool: "open_session",
      session: "arc",
      app: "company.thebrowser.Browser",
      category: "browser",
      untrusted: ["summary", "session"],
      answers: ["approve", "deny"],
      expiresAt: 90_000,
    });
    expect(frame.grantScopes).toBeUndefined();
    expect(rules.grantable).toBeUndefined();
  });

  it("waits at most 90 seconds", async () => {
    const op = channel(async () => ({ decision: "approve" }));
    await confirmDesktopOpen(ASK, { hooks: HOOKS, operator: op });
    expect(DESKTOP_OPEN_WAIT_MS).toBe(90_000);
    expect(op.asks[0]?.timeoutMs).toBe(90_000);
    expect(op.asks[0]?.session).toBe("arc");
  });
});

describe("the settings an open names (RFC 0021 section 4.1 and Q5)", () => {
  const TREE =
    "the session turns on the app's web accessibility tree until it closes; browser origin " +
    "rules and the byob_action hold do not apply, so the session can act on any site this " +
    "window shows";
  const ENHANCED =
    "the session also turns on the app's screen-reader mode until it closes. Other apps with " +
    "accessibility access can read more of what the app shows, and its windows may animate or " +
    "move differently.";
  const BACKGROUND =
    "background Accessibility input is on, so actions can run without bringing the window " +
    "to the front";

  it.each([
    [false, false, false, ASK.why],
    [true, false, false, `${ASK.why}; ${TREE}`],
    [true, true, false, `${ASK.why}; ${TREE}; ${ENHANCED}`],
    [false, false, true, `${ASK.why}; ${BACKGROUND}`],
    [true, false, true, `${ASK.why}; ${TREE}; ${BACKGROUND}`],
    [true, true, true, `${ASK.why}; ${TREE}; ${ENHANCED}; ${BACKGROUND}`],
  ])("tree %s, enhanced %s, background %s", (axTree, axEnhanced, backgroundAx, expected) => {
    expect(desktopOpenWhy(ASK.why, { axTree, axEnhanced, backgroundAx })).toBe(expected);
    expect(AX_TREE_OPEN_WHY).toBe(TREE);
    expect(AX_ENHANCED_OPEN_WHY).toBe(ENHANCED);
    expect(BACKGROUND_AX_OPEN_WHY).toBe(BACKGROUND);
  });

  it("the prompt summary and a denial both carry the tree and enhanced sentences", async () => {
    const ask = {
      ...ASK,
      why: desktopOpenWhy(ASK.why, { axTree: true, axEnhanced: true, backgroundAx: false }),
    };
    expect(desktopOpenPrompt(ask)).toMatchObject({
      summary: expect.stringContaining(TREE),
    });
    expect(desktopOpenPrompt(ask)).toMatchObject({
      summary: expect.stringContaining(ENHANCED),
    });
    const op = channel(async () => ({ decision: "deny" }));
    const denied = await confirmDesktopOpen(ask, { hooks: HOOKS, operator: op });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toContain(TREE);
    expect(denied.reason).toContain(ENHANCED);
  });

  it("with no channel the tree open still refuses, and names the tree", async () => {
    const ask = { ...ASK, why: desktopOpenWhy(ASK.why, { axTree: true, backgroundAx: false }) };
    const decision = await confirmDesktopOpen(ask, { hooks: HOOKS, operator: null });
    expect(decision.ok).toBe(false);
    expect(decision.reason).toContain("no human channel to ask on");
    expect(decision.reason).toContain(TREE);
  });
});

describe("how it ends", () => {
  it("an approval opens, and a grant on it is ignored", async () => {
    const op = channel(async () => ({
      decision: "approve",
      grant: { scope: "workspace", ttlSeconds: 3600 },
    }));
    const first = await confirmDesktopOpen(ASK, { hooks: HOOKS, operator: op });
    expect(first).toEqual({ ok: true, reason: "human-approved", asked: true });
    // A second open asks again: nothing was remembered.
    await confirmDesktopOpen(ASK, { hooks: HOOKS, operator: op });
    expect(op.asks).toHaveLength(2);
  });

  it.each<[string, () => Promise<{ decision: "deny" }>, (() => boolean) | undefined, string]>([
    [
      "a deny",
      () => Promise.resolve({ decision: "deny" as const }),
      undefined,
      'native_desktop_app: the operator denied open_session on "company.thebrowser.Browser" ' +
        "(on the built-in high-reach list (browser), so every session open asks a person), so " +
        "the session did not open.",
    ],
    [
      "a timeout",
      rejectWith(operatorTimedOut(90_000)),
      () => true,
      'native_desktop_app: nobody answered the prompt for open_session on "company.thebrowser.Browser" ' +
        "within 90 seconds, so the session did not open. Ask the operator to watch for the " +
        "prompt, then call again.",
    ],
    [
      "a dropped connection",
      rejectWith(operatorTimedOut(90_000)),
      () => false,
      "native_desktop_app: the operator channel's connection dropped and was not back when the " +
        '90 second wait ended, so nobody approved open_session on "company.thebrowser.Browser" ' +
        "and the session did not open. Ask the operator to check the daemon on the channel, " +
        "then call again.",
    ],
    [
      "a closed channel",
      rejectWith("operator-channel: the channel is closed"),
      undefined,
      "native_desktop_app: the operator channel is closed, so nobody could approve open_session " +
        'on "company.thebrowser.Browser" and the session did not open.',
    ],
    [
      "a full queue",
      rejectWith("operator-channel: too many requests are waiting"),
      undefined,
      "native_desktop_app: too many requests are waiting on the operator channel, so " +
        'open_session on "company.thebrowser.Browser" was not asked and the session did not ' +
        "open. Call again once the operator has answered the others.",
    ],
  ])("%s refuses and says so", async (_label, answer, connected, reason) => {
    const op = channel(answer, connected);
    const decision = await confirmDesktopOpen(ASK, { hooks: HOOKS, operator: op });
    expect(decision).toEqual({ ok: false, reason, asked: true });
  });
});

describe("with no channel, or with the hook off", () => {
  const legacy = (hooks: ReadonlySet<ConfirmHook>) =>
    confirmNativeDesktopApp("open_session", ASK.identity, ASK.why, {
      hooks,
      policy: { allowed: [], blocked: [] },
      bridge: null,
      isByob: false,
    });

  it("refuses exactly as before when there is no operator channel", async () => {
    const decision = await confirmDesktopOpen(ASK, { hooks: HOOKS, operator: null });
    expect(decision).toEqual(await legacy(HOOKS));
    expect(decision.reason).toContain("no human channel to ask on");
  });

  it("refuses with the hook's own words, and asks nobody, when the hook is off", async () => {
    const op = channel(async () => ({ decision: "approve" }));
    const off: ReadonlySet<ConfirmHook> = new Set(["byob_action"]);
    const decision = await confirmDesktopOpen(ASK, { hooks: off, operator: op });
    expect(decision).toEqual(await legacy(off));
    expect(decision.reason).toContain("is not in BROWX_CONFIRM_REQUIRED");
    expect(op.asks).toHaveLength(0);
  });
});

describe("rememberable and remember validation (RFC 0025 section 3.6)", () => {
  const REMEMBERABLE_ASK: DesktopOpenAsk = {
    identity: "com.example.notes",
    why: "not on BROWX_DESKTOP_APPS",
    sessionId: "notes",
    rememberable: true,
  };

  it("emits rememberable on the prompt and returns saved or failed on approve", async () => {
    for (const remember of ["saved", "failed"] as const) {
      const op = channel(async () => ({ decision: "approve", remember }) as never);
      const decision = await confirmDesktopOpen(REMEMBERABLE_ASK, { hooks: HOOKS, operator: op });
      expect(decision).toEqual({ ok: true, reason: "human-approved", asked: true, remember });
      expect(op.asks[0]?.prompt).toMatchObject({ rememberable: true });
    }
  });

  it("rejects remember on a deny, on a non-rememberable request, or with an unknown value as a denial", async () => {
    const cases: Array<[DesktopOpenAsk, Record<string, unknown>]> = [
      [REMEMBERABLE_ASK, { decision: "deny", remember: "saved" }],
      [ASK, { decision: "approve", remember: "saved" }],
      [REMEMBERABLE_ASK, { decision: "approve", remember: "always" }],
      [REMEMBERABLE_ASK, { decision: "approve", remember: true }],
    ];
    for (const [ask, rawAnswer] of cases) {
      const op = channel(async () => rawAnswer as never);
      const decision = await confirmDesktopOpen(ask, { hooks: HOOKS, operator: op });
      expect(decision.ok).toBe(false);
      expect(decision.reason).toContain("invalid-answer");
      expect(isConfirmDenial(decision)).toBe(true);
    }
  });
});
