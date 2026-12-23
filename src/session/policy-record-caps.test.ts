// The page picks every string a policy record keeps: a notification's title and
// body, a dialog's message, a permission request's origin, a save picker's
// suggested name. Each ring holds 200 records, so each field is cut to
// RECORD_TEXT_MAX_CHARS, masked before the cut, and dropped when it is not a
// string.

import { describe, it, expect, vi } from "vitest";
import type { BrowserContext, Dialog, Page } from "playwright-core";
import { RECORD_TEXT_MAX_CHARS, capRecordText } from "../util/frame-cap.js";
import { SecretRegistry } from "../util/secrets.js";
import { NotificationPolicyState, attachNotificationPolicy } from "./notification.js";
import { PermissionPolicyState, attachPermissionPolicy } from "./permission.js";
import { FsPickerPolicyState, attachFsPickerPolicy } from "./fs-picker.js";
import { DialogPolicyState, installDialogHandler } from "./dialog.js";

type Binding = (source: unknown, payload: string) => unknown;

function fakeContext(bindings: Map<string, Binding>): BrowserContext {
  return {
    exposeBinding: async (name: string, fn: Binding) => {
      bindings.set(name, fn);
    },
    addInitScript: async () => undefined,
    pages: () => [],
  } as unknown as BrowserContext;
}

const LONG = "a".repeat(RECORD_TEXT_MAX_CHARS * 2);
const source = { page: {} };

function expectCut(v: string | undefined): void {
  expect(v).toBeDefined();
  expect(v!.length).toBeLessThan(RECORD_TEXT_MAX_CHARS + 64);
  expect(v).toMatch(/… \[truncated \d+ chars\]$/);
}

describe("capRecordText", () => {
  it("keeps a string within the cap as given", () => {
    const s = "b".repeat(RECORD_TEXT_MAX_CHARS);
    expect(capRecordText(s)).toBe(s);
  });

  it("cuts a longer string and names the dropped length", () => {
    expect(capRecordText(LONG)).toBe(
      `${"a".repeat(RECORD_TEXT_MAX_CHARS)}… [truncated ${LONG.length - RECORD_TEXT_MAX_CHARS} chars]`,
    );
  });

  it("drops a value that is not a string", () => {
    for (const v of [{ x: 1 }, ["y"], 7, null, undefined]) expect(capRecordText(v)).toBeUndefined();
  });

  it("masks a registered value that crosses the cut, keeping none of its head", () => {
    const secrets = new SecretRegistry();
    const value = "tok_0123456789abcdef";
    secrets.register({ name: "TOKEN", value });
    const raw = "x".repeat(RECORD_TEXT_MAX_CHARS - 5) + value + "y".repeat(100);
    const out = capRecordText(raw, {
      mask: (s) => secrets.applyMaskInText(s),
      slack: secrets.maskSlack(),
    });
    expect(out).not.toContain("tok_0");
  });
});

describe("notification record", () => {
  it("cuts long text fields and drops object-valued ones", async () => {
    const state = new NotificationPolicyState({ mode: "allow" });
    const bindings = new Map<string, Binding>();
    await attachNotificationPolicy(fakeContext(bindings), state, async () => "deny");
    const check = bindings.get("__browx_notification_check")!;
    const payload = JSON.stringify({ title: LONG, body: { nested: LONG }, tag: LONG, icon: 5 });
    // The payload is under the decision class's binding cap, so it reaches the handler.
    expect(await check(source, payload)).toBe("allow");
    const rec = state.since(0)[0]!;
    expectCut(rec.title);
    expectCut(rec.tag);
    expect(rec.body).toBeUndefined();
    expect(rec.icon).toBe("5"); // a scalar is turned into text, as the browser would
  });

  it("hands the cut fields to the ask-human prompt", async () => {
    const state = new NotificationPolicyState({ mode: "ask-human" });
    const bindings = new Map<string, Binding>();
    const ask = vi.fn(async () => "allow" as const);
    await attachNotificationPolicy(fakeContext(bindings), state, ask);
    await bindings.get("__browx_notification_check")!(
      source,
      JSON.stringify({ title: "t", body: LONG }),
    );
    expectCut((ask.mock.calls[0] as unknown as [{ body?: string }])[0].body);
  });
});

describe("permission record", () => {
  it("cuts a long origin and ignores a non-string permission name", async () => {
    const state = new PermissionPolicyState({ mode: "deny" });
    const bindings = new Map<string, Binding>();
    await attachPermissionPolicy(fakeContext(bindings), state, async () => "deny");
    const check = bindings.get("__browx_permission_check")!;
    expect(await check(source, JSON.stringify({ permission: "geolocation", origin: LONG }))).toBe(
      "deny",
    );
    expectCut(state.since(0)[0]!.origin);
    expect(await check(source, JSON.stringify({ permission: ["geolocation"] }))).toBe("allow");
    expect(state.since(0)).toHaveLength(1);
  });
});

describe("fs-picker record", () => {
  it("cuts a long suggestedName in the record and the ask-human call", async () => {
    const state = new FsPickerPolicyState({ mode: "ask-human" });
    const bindings = new Map<string, Binding>();
    const ask = vi.fn(async () => null);
    await attachFsPickerPolicy(fakeContext(bindings), state, "/tmp/browx-record-cap", ask);
    await bindings.get("__browx_fs_picker_check")!(
      source,
      JSON.stringify({ api: "showSaveFilePicker", suggestedName: LONG }),
    );
    expectCut(state.since(0)[0]!.suggestedName);
    expectCut((ask.mock.calls[0] as unknown as [string, string])[1]);
  });
});

describe("dialog record", () => {
  it("cuts a long message and default value", async () => {
    let handler: ((d: Dialog) => void) | null = null;
    const page = {
      on: (event: string, fn: (d: Dialog) => void) => {
        if (event === "dialog") handler = fn;
      },
    } as unknown as Page;
    const state = new DialogPolicyState({ mode: "dismiss" });
    installDialogHandler(page, state);
    handler!({
      type: () => "prompt",
      message: () => LONG,
      defaultValue: () => LONG,
      accept: async () => undefined,
      dismiss: async () => undefined,
    } as unknown as Dialog);
    await Promise.resolve();
    await Promise.resolve();
    const rec = state.since(0)[0]!;
    expectCut(rec.message);
    expectCut(rec.defaultValue);
  });
});
