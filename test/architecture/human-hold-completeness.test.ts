// The pending-prompt hold, checked against every registration.
//
// While `await_human` waits on a session, every tool that can put input into
// that session, navigate it or run script in it refuses with
// `human-prompt-pending`. The `register` wrapper runs the hold from the
// capability each tool declares, so a new tool is classified with no code in its
// handler. This file fails when:
//
//   - a capability is added and nobody decided whether its tools are held;
//   - a tool under a held capability is left out without a pinned reason;
//   - a held tool takes no `session` argument (the hold keys on it);
//   - one of the named input tools stops being held, or a read tool starts.
//
// A new opt-out or opt-in edits this file in the same commit, where a reviewer
// sees it.

import { describe, it, expect } from "vitest";
import "../../src/tools/tool-metadata.js";
import { ALL_CAPABILITIES, type Capability } from "../../src/util/capabilities.js";
import { HUMAN_HOLD_CAPABILITIES, humanHeld } from "../../src/tools/human-hold.js";
import { toolRegistrations } from "./_surface.js";

/** Capabilities whose tools are not held, and why. Every capability is either
 *  here or in `HUMAN_HOLD_CAPABILITIES`. */
const NOT_HELD_CAPABILITIES: Record<string, string> = {
  read: "observes the page; composing read tools dispatch input through held inner tools",
  human: "await_human itself, regions, recording controls; none sends input to the page",
  "byob-attach": "gates attaching at open_session; gates no tool",
  "network-body": "returns response bodies",
  secrets: "registers a secret; typing it goes through fill, which is held",
  stealth: "launch-time posture; gates no tool",
  captcha: "solve_captcha returns a solution and submits nothing",
  credentials: "returns a credential or a code; typing it goes through fill, which is held",
  diagnostics: "writes a diagnostics note",
  replay: "records the session; gates no tool",
  "native-secrets": "gates the secret alias on native fill, which is held under native-device",
  "self-approval": "approve_actions writes a grant and touches no session",
  "human-gate-override": "gates no tool",
  "operator-channel": "gates no tool",
  "live-view": "gates no tool",
};

/** Tools under a held capability that opt out with `humanHold: false`, and why. */
const PINNED_HUMAN_HOLD_FALSE: Record<string, string> = {
  app_list: "lists installed apps and sends no input",
  desktop_app_list: "lists apps and sends no input",
  desktop_window_list: "lists windows and sends no input",
  app_file_pull: "copies a file out of the app and sends no input",
  device_list: "lists devices and takes no session",
  device_boot: "boots a device and takes no session",
  device_shutdown: "shuts a device down and takes no session",
};

/** Tools outside the held capabilities that opt in with `humanHold: true`. */
const PINNED_HUMAN_HOLD_TRUE: Record<string, string> = {};

/** A sample of tools that must refuse while a prompt is pending. */
const MUST_HOLD = [
  "click",
  "double_click",
  "fill",
  "fill_form",
  "press",
  "shortcut",
  "hover",
  "drag",
  "select",
  "choose_option",
  "mouse_down",
  "mouse_move",
  "touch_start",
  "gesture_swipe",
  "gesture_chain",
  "navigate",
  "go_back",
  "go_forward",
  "scroll",
  "eval_js",
  "poll_eval",
  "execute",
  "upload_file",
  "drop_files",
  "ws_send",
  "cookies_set",
  "auth_load",
  "extensions_trigger",
  "app_launch",
  "desktop_window_focus",
];

/** Tools that must run while a prompt is pending: reads, the prompt itself,
 *  the session tools, and composing tools whose inner calls are held. */
const MUST_NOT_HOLD = [
  "await_human",
  "snapshot",
  "screenshot",
  "find",
  "text_search",
  "inspect",
  "console_read",
  "network_read",
  "wait_for",
  "open_session",
  "close_session",
  "list_sessions",
  "batch",
  "act_and_diff",
  "flake_check",
];

describe("pending-prompt hold: every capability and registration is classified", () => {
  it("every capability is held or named as not held", () => {
    const unclassified = ALL_CAPABILITIES.filter(
      (c: Capability) => !HUMAN_HOLD_CAPABILITIES.has(c) && !(c in NOT_HELD_CAPABILITIES),
    );
    expect(
      unclassified,
      "A new capability must be added to HUMAN_HOLD_CAPABILITIES (src/tools/human-hold.ts) " +
        "or to NOT_HELD_CAPABILITIES here with a reason.",
    ).toEqual([]);
    const both = Object.keys(NOT_HELD_CAPABILITIES).filter((c) =>
      HUMAN_HOLD_CAPABILITIES.has(c as Capability),
    );
    expect(both).toEqual([]);
  });

  it("every tool under a held capability is held unless it opts out", async () => {
    const table = await toolRegistrations();
    const unpinned: string[] = [];
    for (const [name, reg] of table) {
      if (reg.capability === undefined || !HUMAN_HOLD_CAPABILITIES.has(reg.capability)) continue;
      if (humanHeld(reg.capability, reg)) continue;
      // An attached-session opt-out (`byobConfirm: false`) is pinned with its
      // reason in byob-hold-completeness.test.ts.
      if (reg.byobConfirm === false) continue;
      if (!(name in PINNED_HUMAN_HOLD_FALSE)) unpinned.push(name);
    }
    expect(unpinned.sort()).toEqual([]);
  });

  it("the humanHold overrides are exactly the pinned ones", async () => {
    const table = await toolRegistrations();
    const off = [...table].filter(([, r]) => r.humanHold === false).map(([n]) => n);
    const on = [...table].filter(([, r]) => r.humanHold === true).map(([n]) => n);
    expect(off.sort()).toEqual(Object.keys(PINNED_HUMAN_HOLD_FALSE).sort());
    expect(on.sort()).toEqual(Object.keys(PINNED_HUMAN_HOLD_TRUE).sort());
  });

  it("every held tool takes a session argument", async () => {
    const table = await toolRegistrations();
    const noSession = [...table]
      .filter(([, r]) => humanHeld(r.capability, r))
      .filter(([, r]) => !r.inputSchema || !("session" in r.inputSchema))
      .map(([n]) => n);
    expect(noSession).toEqual([]);
  });

  it("holds the named input, navigation, script and native tools", async () => {
    const table = await toolRegistrations();
    const notHeld = MUST_HOLD.filter((name) => {
      const reg = table.get(name);
      return !reg || !humanHeld(reg.capability, reg);
    });
    expect(notHeld).toEqual([]);
  });

  it("never holds reads, the prompt, the session tools or the composing tools", async () => {
    const table = await toolRegistrations();
    const held = MUST_NOT_HOLD.filter((name) => {
      const reg = table.get(name);
      return !reg || humanHeld(reg.capability, reg);
    });
    expect(held).toEqual([]);
  });
});
