import { describe, it, expect } from "vitest";
import type { SessionEntry } from "../session/registry.js";
import type { ToolResponse } from "./host.js";
import {
  HUMAN_PROMPT_PENDING,
  beginHumanPrompt,
  holdForHuman,
  humanHeld,
  pluginHumanHeld,
} from "./human-hold.js";

function entry(): SessionEntry {
  return {} as SessionEntry;
}

function parse(res: ToolResponse | null): Record<string, unknown> {
  const item = res!.content[0] as { text: string };
  return JSON.parse(item.text) as Record<string, unknown>;
}

describe("human hold: classification", () => {
  it("holds input, navigation, script and native capabilities", () => {
    for (const cap of ["action", "navigation", "eval", "file-io", "native-device"] as const)
      expect(humanHeld(cap, {}), cap).toBe(true);
    expect(humanHeld("read", {})).toBe(false);
    expect(humanHeld("human", {})).toBe(false);
    expect(humanHeld(undefined, {})).toBe(false);
  });

  it("an attached-session opt-out is not held; humanHold overrides both", () => {
    expect(humanHeld("action", { byobConfirm: false })).toBe(false);
    expect(humanHeld("read", { byobConfirm: true })).toBe(false);
    expect(humanHeld("action", { byobConfirm: false, humanHold: true })).toBe(true);
    expect(humanHeld("navigation", { humanHold: false })).toBe(false);
  });

  it("holds a plugin tool when any declared capability is held", () => {
    expect(pluginHumanHeld(["read", "canvas"])).toBe(true);
    expect(pluginHumanHeld(["read"])).toBe(false);
    expect(pluginHumanHeld([])).toBe(false);
  });
});

describe("human hold: pending prompts", () => {
  it("refuses on the session with a pending prompt, and only that one", () => {
    const busy = entry();
    const idle = entry();
    const sessions = new Map([
      ["busy", busy],
      ["idle", idle],
    ]);
    const peek = (id: string) => sessions.get(id);
    const release = beginHumanPrompt(busy, { kind: "acknowledge", ticket: "a1b2c3" });
    const refused = parse(holdForHuman("click", { session: "busy" }, peek));
    expect(refused).toMatchObject({ ok: false, tool: "click", humanKind: "acknowledge" });
    expect(String(refused.error)).toMatch(new RegExp(`^${HUMAN_PROMPT_PENDING}:`));
    expect(holdForHuman("click", { session: "idle" }, peek)).toBeNull();
    expect(holdForHuman("click", { session: "closed" }, peek)).toBeNull();
    release();
    expect(holdForHuman("click", { session: "busy" }, peek)).toBeNull();
  });

  it("keys a call with no session on the default session", () => {
    const def = entry();
    const peek = (id: string) => (id === "default" ? def : undefined);
    const release = beginHumanPrompt(def, { kind: "confirm", ticket: "t" });
    expect(parse(holdForHuman("navigate", {}, peek))).toMatchObject({ session: "default" });
    release();
  });

  it("stays held until every overlapping prompt ends; a second release is a no-op", () => {
    const e = entry();
    const peek = () => e;
    const first = beginHumanPrompt(e, { kind: "acknowledge", ticket: "one" });
    const second = beginHumanPrompt(e, { kind: "input", ticket: "two" });
    first();
    first();
    expect(parse(holdForHuman("press", {}, peek))).toMatchObject({ humanKind: "input" });
    second();
    expect(holdForHuman("press", {}, peek)).toBeNull();
  });

  it("double-releasing the same prompt object does not clear a second registration", () => {
    const e = entry();
    const peek = () => e;
    const shared = { kind: "acknowledge" as const, ticket: "same" };
    const first = beginHumanPrompt(e, shared);
    const second = beginHumanPrompt(e, shared);
    first();
    first();
    expect(parse(holdForHuman("press", {}, peek))).toMatchObject({ humanKind: "acknowledge" });
    second();
    expect(holdForHuman("press", {}, peek)).toBeNull();
  });
});
