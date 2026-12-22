// A decision binding call whose payload the guard refuses (not a string, or
// over the class's size cap) is recorded, so the attempt shows in the
// `*_requests` history and a `raise` policy still fails the action. The record
// holds no page text: the API or permission name is kept only when it is one
// the server knows.

import { describe, it, expect } from "vitest";
import type { BrowserContext } from "playwright-core";
import { MAX_PAYLOAD_CHARS, peekPayloadToken } from "./binding-guard.js";
import { NotificationPolicyState, attachNotificationPolicy } from "./notification.js";
import { PermissionPolicyState, attachPermissionPolicy } from "./permission.js";
import { FsPickerPolicyState, attachFsPickerPolicy } from "./fs-picker.js";

type Binding = (source: unknown, payload: unknown) => unknown;

function fakeContext(bindings: Map<string, Binding>): BrowserContext {
  return {
    exposeBinding: async (name: string, fn: Binding) => {
      bindings.set(name, fn);
    },
    addInitScript: async () => undefined,
    pages: () => [],
  } as unknown as BrowserContext;
}

const PAD = "x".repeat(MAX_PAYLOAD_CHARS.decision + 1);

describe("refused decision payloads are recorded", () => {
  it("records a raised notification in raise mode, so the action fails", async () => {
    const state = new NotificationPolicyState({ mode: "raise" });
    const bindings = new Map<string, Binding>();
    await attachNotificationPolicy(fakeContext(bindings), state, async () => "deny");
    const t0 = Date.now() - 1;
    const answer = await bindings.get("__browx_notification_check")!(
      { page: {} },
      JSON.stringify({ title: "t", body: PAD }),
    );
    expect(answer).toBe("deny");
    expect(state.raisedSince(t0)).toBe(true);
    const rec = state.since(0)[0]!;
    expect(rec).toMatchObject({ handledAs: "raised", refusal: "over-size", title: "" });
    expect(JSON.stringify(rec)).not.toContain("xxxx");
  });

  it("records a refused notification in allow mode", async () => {
    const state = new NotificationPolicyState({ mode: "allow" });
    const bindings = new Map<string, Binding>();
    await attachNotificationPolicy(fakeContext(bindings), state, async () => "deny");
    await bindings.get("__browx_notification_check")!({ page: {} }, { title: "t" });
    expect(state.since(0)[0]).toMatchObject({ handledAs: "refused", refusal: "not-a-string" });
    expect(state.raisedSince(0)).toBe(false);
  });

  it("records a raised fs-picker call and keeps a known API name", async () => {
    const state = new FsPickerPolicyState({ mode: "raise" });
    const bindings = new Map<string, Binding>();
    await attachFsPickerPolicy(fakeContext(bindings), state, "/tmp", async () => null);
    const answer = await bindings.get("__browx_fs_picker_check")!(
      { page: {} },
      JSON.stringify({ api: "showSaveFilePicker", suggestedName: PAD }),
    );
    expect(JSON.parse(answer as string)).toEqual({ decision: "deny" });
    expect(state.raisedSince(0)).toBe(true);
    expect(state.since(0)[0]).toMatchObject({
      api: "showSaveFilePicker",
      handledAs: "raised",
      refusal: "over-size",
    });
  });

  it("records a refused permission request under its known name", async () => {
    const state = new PermissionPolicyState({ mode: "allow" });
    const bindings = new Map<string, Binding>();
    await attachPermissionPolicy(fakeContext(bindings), state, async () => "deny");
    const answer = await bindings.get("__browx_permission_check")!(
      { page: {} },
      JSON.stringify({ permission: "geolocation", origin: PAD }),
    );
    expect(answer).toBe("deny");
    expect(state.since(0)[0]).toMatchObject({
      permission: "geolocation",
      handledAs: "refused",
      refusal: "over-size",
    });
  });
});

describe("peekPayloadToken", () => {
  it("keeps only a listed value from the head of the payload", () => {
    expect(peekPayloadToken('{"api":"showOpenFilePicker"', "api", ["showOpenFilePicker"])).toBe(
      "showOpenFilePicker",
    );
    expect(peekPayloadToken('{"api":"evil"}', "api", ["showOpenFilePicker"])).toBeUndefined();
    expect(peekPayloadToken({ api: "x" }, "api", ["x"])).toBeUndefined();
    const late = `{"pad":"${"y".repeat(300)}","api":"showOpenFilePicker"}`;
    expect(peekPayloadToken(late, "api", ["showOpenFilePicker"])).toBeUndefined();
  });
});
