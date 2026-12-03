// Unit tests for the native blind-secret policy (RFC 0019): the env-only name
// list, every refusal in D8 order, the person-only hold's prompt, the in-flight
// mark that keeps video from starting, the transport step that still refuses
// for an engine without one, and the hand-off to an engine with one (length
// cap, per-session budget, masking). The one secret value here is built at
// runtime from pieces.

import { describe, expect, it, vi } from "vitest";
import type { NativeLifecycle, NativeSessionHandle } from "../engine/native-types.js";
import { SecretRegistry } from "../util/secrets.js";
import type { ActionTarget } from "./actions-types.js";
import {
  NATIVE_SECRET_FILL_LIMIT,
  NATIVE_SECRET_WINDOW_MS,
  blindFillOutcome,
  blindSecretFill,
  blindSecretPress,
  looksLikeSecretAlias,
  nativeSecretAccess,
  nativeSecretGate,
  parseNativeSecretNames,
  takeNativeSecretFill,
  type BlindFillRequest,
  type BlindTransport,
  type NativeSecretAccess,
  type NativeSecretGate,
  type SecretField,
} from "./native-secret-policy.js";
import { nativeVideoActive, startNativeVideo } from "./native-video.js";
import { newVideoRecorderState } from "./video.js";

const WHY = "the value would reach the device as `adb` arguments";
const ALIAS = "<APP_PASSWORD>";
const APP_SCOPE = "app://com.acme.app";
const VALUE = ["tq", "7", "Lm", "-", "x2"].join("");

type Scopes = Record<string, string[] | null>;

/** A real registry holding each name in `table`, scoped as listed. */
function registryOf(table: Scopes, value = VALUE): SecretRegistry {
  const registry = new SecretRegistry();
  for (const [name, scope] of Object.entries(table)) {
    registry.register({
      name,
      value: name === "APP_PASSWORD" ? value : `${value}-${name.toLowerCase()}`,
      ...(scope ? { scope } : {}),
    });
  }
  return registry;
}

/** A gate whose every member is a spy, with a working hold/release pair. */
function fakeGate(over: Partial<NativeSecretGate> = {}, scopes: Scopes = {}, value = VALUE) {
  const table: Scopes = { APP_PASSWORD: [APP_SCOPE], ...scopes };
  const release = vi.fn();
  const gate: NativeSecretGate = {
    allowedNames: new Set(["APP_PASSWORD"]),
    registry: registryOf(table, value),
    confirm: vi.fn(async () => ({ ok: true, reason: "emulator; no hook" })),
    physical: false,
    videoActive: vi.fn(() => false),
    hold: vi.fn(() => release),
    foregroundApp: vi.fn(async () => "com.acme.app"),
    takeFill: vi.fn(() => true),
    ...over,
  };
  const access: NativeSecretAccess = { names: () => gate.registry.names(), gate };
  return { gate, access, release };
}

function request(
  raw: string,
  field: SecretField = { kind: "secure" },
  target: ActionTarget = { ref: "e7" },
) {
  const classify = vi.fn(async () => field);
  const req: BlindFillRequest = { raw, engine: "android-app", why: WHY, target, classify };
  return { req, classify };
}

describe("parseNativeSecretNames (env-only BROWX_NATIVE_SECRET_NAMES)", () => {
  it("is empty when unset or blank, so no name is eligible", () => {
    expect(parseNativeSecretNames(undefined).size).toBe(0);
    expect(parseNativeSecretNames("").size).toBe(0);
    expect(parseNativeSecretNames(" , ,").size).toBe(0);
  });

  it("trims entries and drops empty ones", () => {
    expect([...parseNativeSecretNames(" APP_PASSWORD , PIN_CODE ,,")]).toEqual([
      "APP_PASSWORD",
      "PIN_CODE",
    ]);
  });

  it("throws on a malformed name, naming it", () => {
    expect(() => parseNativeSecretNames("app_password")).toThrow(
      /^BROWX_NATIVE_SECRET_NAMES: "app_password" is not a secret name\./,
    );
    expect(() => parseNativeSecretNames("OK,<PIN>,1X")).toThrow(
      /"<PIN>", "1X" are not secret names/,
    );
  });
});

describe("blindSecretFill without the gate (`native-secrets` off)", () => {
  it("types the alias literally when `secrets` is off too", async () => {
    const { req, classify } = request(ALIAS);
    await expect(blindSecretFill(undefined, req)).resolves.toBeUndefined();
    expect(classify).not.toHaveBeenCalled();
  });

  it("keeps the pre-existing native-secret-unsupported refusal", async () => {
    const { req, classify } = request(ALIAS);
    const err = await blindSecretFill({ names: () => ["APP_PASSWORD"] }, req);
    expect(err).toMatch(/^native-secret-unsupported: "<APP_PASSWORD>" is a registered secret/);
    expect(err).toContain("does not substitute secrets");
    expect(err).not.toContain("every gate passed");
    expect(classify).not.toHaveBeenCalled();
  });
});

describe("blindSecretFill with the gate (`native-secrets` on)", () => {
  it("passes a literal value through untouched", async () => {
    const { gate, access } = fakeGate();
    const { req, classify } = request("hunter2");
    await expect(blindSecretFill(access, req)).resolves.toBeUndefined();
    expect(classify).not.toHaveBeenCalled();
    expect(gate.hold).not.toHaveBeenCalled();
  });

  it("refuses an unregistered alias with the standard message", async () => {
    const { access } = fakeGate();
    const err = await blindSecretFill(access, request("<OTHER>").req);
    expect(err).toContain('no secret named "OTHER" is registered');
  });

  it("refuses a name off BROWX_NATIVE_SECRET_NAMES", async () => {
    const { gate, access } = fakeGate({ allowedNames: new Set() });
    const err = await blindSecretFill(access, request(ALIAS).req);
    expect(err).toMatch(/^native-secret-name-not-allowed: /);
    expect(err).toContain("BROWX_NATIVE_SECRET_NAMES");
    expect(gate.hold).not.toHaveBeenCalled();
  });

  it("refuses an unscoped secret and one scoped only to web origins", async () => {
    for (const scope of [null, ["https://app.example.com"]]) {
      const { access } = fakeGate({}, { APP_PASSWORD: scope });
      const err = await blindSecretFill(access, request(ALIAS).req);
      expect(err).toMatch(/^native-secret-scope-required: /);
    }
  });

  it("refuses while native video records, before any device read", async () => {
    const { gate, access } = fakeGate({ videoActive: vi.fn(() => true) });
    const { req, classify } = request(ALIAS);
    const err = await blindSecretFill(access, req);
    expect(err).toMatch(/^native-secret-video-active: /);
    expect(classify).not.toHaveBeenCalled();
    expect(gate.foregroundApp).not.toHaveBeenCalled();
  });

  it("refuses a bare coords target without classifying it", async () => {
    const { access } = fakeGate();
    const { req, classify } = request(ALIAS, { kind: "secure" }, { coords: { x: 10, y: 20 } });
    const err = await blindSecretFill(access, req);
    expect(err).toMatch(/^native-secret-field-unverified: /);
    expect(classify).not.toHaveBeenCalled();
  });

  it("refuses an ordinary text field before reading the foreground app", async () => {
    const { gate, access, release } = fakeGate();
    const err = await blindSecretFill(access, request(ALIAS, { kind: "plain" }).req);
    expect(err).toMatch(/^native-secret-non-secure-field: /);
    expect(gate.foregroundApp).not.toHaveBeenCalled();
    expect(gate.confirm).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("refuses a target that did not resolve to one password field", async () => {
    const { access } = fakeGate();
    const err = await blindSecretFill(access, request(ALIAS, { kind: "unverified" }).req);
    expect(err).toMatch(/^native-secret-field-unverified: /);
  });

  it("refuses when the foreground app is off the secret's scope, or unknown", async () => {
    const other = fakeGate({ foregroundApp: vi.fn(async () => "com.other.app") });
    const err = await blindSecretFill(other.access, request(ALIAS).req);
    expect(err).toMatch(/^native-secret-scope-mismatch: /);
    expect(err).toContain("app://com.acme.app");
    expect(err).toContain('"com.other.app"');
    expect(other.gate.confirm).not.toHaveBeenCalled();

    const none = fakeGate({ foregroundApp: vi.fn(async () => undefined) });
    const err2 = await blindSecretFill(none.access, request(ALIAS).req);
    expect(err2).toMatch(/^native-secret-scope-mismatch: /);
    expect(err2).toContain("foreground app is unknown");
  });

  it("refuses when video starts while the call runs", async () => {
    const videoActive = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const { gate, access } = fakeGate({ videoActive });
    const err = await blindSecretFill(access, request(ALIAS).req);
    expect(err).toBe("native-secret-video-active: native video recording started during the call.");
    expect(gate.confirm).not.toHaveBeenCalled();
  });

  it("asks with the alias, the app and the field only, and refuses on a no", async () => {
    const confirm = vi.fn(async () => ({ ok: false, reason: "human-declined" }));
    const { access } = fakeGate({ confirm, physical: true });
    const err = await blindSecretFill(
      access,
      request(ALIAS, { kind: "secure" }, { selector: "#pw" }).req,
    );
    expect(err).toBe("native-secret-confirm-denied: human-declined");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]).toEqual([
      { alias: ALIAS, appId: "com.acme.app", field: "#pw", physical: true },
    ]);
  });

  it("stops at the transport with native-secret-unsupported once every gate passes", async () => {
    const { gate, access, release } = fakeGate();
    let releasedDuringConfirm: boolean | undefined;
    gate.confirm = vi.fn(async () => {
      releasedDuringConfirm = release.mock.calls.length > 0;
      return { ok: true, reason: "human-approved" };
    });
    const err = await blindSecretFill(access, request(ALIAS).req);
    expect(err).toMatch(/^native-secret-unsupported: every gate passed for "<APP_PASSWORD>"/);
    expect(err).toContain("android-app has no input transport");
    expect(gate.takeFill).not.toHaveBeenCalled();
    expect(gate.hold).toHaveBeenCalledTimes(1);
    expect(releasedDuringConfirm).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("releases the in-flight mark when the field check throws", async () => {
    const { access, release } = fakeGate();
    const { req } = request(ALIAS);
    req.classify = async () => {
      throw new Error("dump failed");
    };
    await expect(blindSecretFill(access, req)).rejects.toThrow("dump failed");
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("blindFillOutcome with an engine transport", () => {
  function typed(transport: BlindTransport) {
    return { ...request(ALIAS).req, type: vi.fn(transport) };
  }

  it("leaves a literal value to the engine and never calls the transport", async () => {
    const { access } = fakeGate();
    const req = { ...request("hunter2").req, type: vi.fn(async () => undefined) };
    await expect(blindFillOutcome(access, req)).resolves.toEqual({ kind: "literal" });
    expect(req.type).not.toHaveBeenCalled();
  });

  it("types after the person says yes, handing over the value and the verified app", async () => {
    const { gate, access, release } = fakeGate();
    const order: string[] = [];
    gate.confirm = vi.fn(async () => {
      order.push("confirm");
      return { ok: true, reason: "human-approved" };
    });
    const seen: Array<{ value: string; appId: string; front: string | undefined }> = [];
    const req = typed(async (value, ctx) => {
      order.push("type");
      seen.push({ value, appId: ctx.appId, front: await ctx.foregroundApp() });
      return undefined;
    });
    await expect(blindFillOutcome(access, req)).resolves.toEqual({ kind: "typed" });
    expect(order).toEqual(["confirm", "type"]);
    expect(seen).toEqual([{ value: VALUE, appId: "com.acme.app", front: "com.acme.app" }]);
    expect(gate.takeFill).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("never calls the transport when the person says no", async () => {
    const confirm = vi.fn(async () => ({ ok: false, reason: "human-declined" }));
    const { access } = fakeGate({ confirm, physical: true });
    const req = typed(async () => undefined);
    await expect(blindFillOutcome(access, req)).resolves.toEqual({
      kind: "refused",
      error: "native-secret-confirm-denied: human-declined",
    });
    expect(req.type).not.toHaveBeenCalled();
  });

  it("refuses a value over 256 UTF-8 bytes without naming its length or asking anyone", async () => {
    // 129 two-byte characters: under 256 characters, over 256 bytes.
    const long = "é".repeat(129);
    const { gate, access } = fakeGate({}, {}, long);
    const req = typed(async () => undefined);
    const out = await blindFillOutcome(access, req);
    expect(out.kind).toBe("refused");
    const error = (out as { error: string }).error;
    expect(error).toMatch(/^native-secret-too-long: "<APP_PASSWORD>" is longer than the 256 /);
    expect(error).not.toMatch(/129|258/);
    expect(req.type).not.toHaveBeenCalled();
    expect(gate.confirm).not.toHaveBeenCalled();
    expect(gate.takeFill).not.toHaveBeenCalled();
  });

  it("refuses once the session's budget is spent, before asking anyone", async () => {
    const { gate, access } = fakeGate({ takeFill: vi.fn(() => false) });
    const req = typed(async () => undefined);
    const out = await blindFillOutcome(access, req);
    expect(out).toEqual({
      kind: "refused",
      error: expect.stringMatching(/^native-secret-rate-limited: this session started 5 /),
    });
    expect(req.type).not.toHaveBeenCalled();
    expect(gate.confirm).not.toHaveBeenCalled();
  });

  it("masks a refusal the transport returns and an error it throws", async () => {
    const { access, release } = fakeGate();
    const returned = await blindFillOutcome(
      access,
      typed(async () => `native-secret-focus-lost: field held ${VALUE}`),
    );
    expect(returned).toEqual({
      kind: "refused",
      error: "native-secret-focus-lost: field held <APP_PASSWORD>",
    });

    const thrown = await blindFillOutcome(
      access,
      typed(async () => {
        throw new Error(`wda-error [unknown error]: echoed ${VALUE}`);
      }),
    );
    expect(thrown.kind).toBe("refused");
    const error = (thrown as { error: string }).error;
    expect(error).toContain("echoed <APP_PASSWORD>");
    expect(error).toContain("does not retry");
    expect(error).not.toContain(VALUE);
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe("blindFillOutcome with a transport preflight (Android helper)", () => {
  function prepared(prepare: () => Promise<readonly string[]>) {
    return {
      ...request(ALIAS).req,
      type: vi.fn(async () => undefined),
      prepare: vi.fn(prepare),
    };
  }

  it("runs the preflight before the budget and the person, and returns its warnings", async () => {
    const { gate, access } = fakeGate();
    const order: string[] = [];
    gate.takeFill = vi.fn(() => {
      order.push("takeFill");
      return true;
    });
    gate.confirm = vi.fn(async () => {
      order.push("confirm");
      return { ok: true, reason: "approved" };
    });
    const req = prepared(async () => {
      order.push("prepare");
      return ["echo warning"];
    });
    await expect(blindFillOutcome(access, req)).resolves.toEqual({
      kind: "typed",
      warnings: ["echo warning"],
    });
    expect(order).toEqual(["prepare", "takeFill", "confirm"]);
    expect(req.type).toHaveBeenCalledTimes(1);
  });

  it("refuses when the preflight throws, before counting the fill or asking anyone", async () => {
    const { gate, access } = fakeGate();
    const req = prepared(async () => {
      throw new Error(`native-secret-helper-unavailable: no helper near ${VALUE}`);
    });
    await expect(blindFillOutcome(access, req)).resolves.toEqual({
      kind: "refused",
      error: "native-secret-helper-unavailable: no helper near <APP_PASSWORD>",
    });
    expect(gate.takeFill).not.toHaveBeenCalled();
    expect(gate.confirm).not.toHaveBeenCalled();
    expect(req.type).not.toHaveBeenCalled();
  });

  it("counts a fill the person then denies", async () => {
    const confirm = vi.fn(async () => ({ ok: false, reason: "human-declined" }));
    const { gate, access } = fakeGate({ confirm });
    const req = prepared(async () => []);
    await expect(blindFillOutcome(access, req)).resolves.toEqual({
      kind: "refused",
      error: "native-secret-confirm-denied: human-declined",
    });
    expect(gate.takeFill).toHaveBeenCalledTimes(1);
    expect(req.type).not.toHaveBeenCalled();
  });

  it("never runs the preflight through blindSecretFill", async () => {
    const { access } = fakeGate();
    const req = prepared(async () => []);
    const err = await blindSecretFill(access, req);
    expect(err).toMatch(/^native-secret-unsupported: every gate passed/);
    expect(req.prepare).not.toHaveBeenCalled();
    expect(req.type).not.toHaveBeenCalled();
  });
});

describe("blindSecretPress", () => {
  it("keeps native-secret-unsupported without the gate", () => {
    const err = blindSecretPress({ names: () => ["APP_PASSWORD"] }, ALIAS, "ios-app", WHY);
    expect(err).toMatch(/^native-secret-unsupported: /);
  });

  it("refuses a registered alias by its own code with the gate", () => {
    const { access } = fakeGate();
    const err = blindSecretPress(access, ALIAS, "android-app", WHY);
    expect(err).toMatch(/^native-secret-press-unsupported: "<APP_PASSWORD>" is a registered/);
  });

  it("keeps the unregistered message and passes plain keys", () => {
    const { access } = fakeGate();
    expect(blindSecretPress(access, "<OTHER>", "android-app", WHY)).toContain(
      'no secret named "OTHER"',
    );
    expect(blindSecretPress(access, "enter", "android-app", WHY)).toBeUndefined();
    expect(blindSecretPress(undefined, ALIAS, "android-app", WHY)).toBeUndefined();
  });
});

describe("looksLikeSecretAlias", () => {
  it("is true only with secrets on and the exact alias shape", () => {
    const names = { names: () => [] };
    expect(looksLikeSecretAlias(undefined, ALIAS)).toBe(false);
    expect(looksLikeSecretAlias(names, ALIAS)).toBe(true);
    expect(looksLikeSecretAlias(names, `${ALIAS} `)).toBe(false);
    expect(looksLikeSecretAlias(names, "hunter2")).toBe(false);
  });
});

describe("nativeSecretGate and nativeSecretAccess over a session handle", () => {
  function handle(physical: boolean, foreground: string | null): NativeSessionHandle {
    const lifecycle = {
      foreground: async () => (foreground ? { appId: foreground } : null),
    } as unknown as NativeLifecycle;
    return {
      engine: "android-app",
      platform: "android",
      deviceId: "emulator-5554",
      app: { appId: "com.acme.app" },
      lifecycle,
      ...(physical ? { appGuard: {} as NonNullable<NativeSessionHandle["appGuard"]> } : {}),
      close: async () => undefined,
    };
  }
  const server = {
    allowedNames: new Set(["APP_PASSWORD"]),
    registry: registryOf({ APP_PASSWORD: [APP_SCOPE] }),
    confirm: vi.fn(async () => ({ ok: true, reason: "x" })),
  };

  it("reads physical from the app guard and the foreground from the lifecycle", async () => {
    const phone = nativeSecretGate(server, handle(true, "com.acme.app"));
    expect(phone.physical).toBe(true);
    await expect(phone.foregroundApp()).resolves.toBe("com.acme.app");
    const emu = nativeSecretGate(server, handle(false, null));
    expect(emu.physical).toBe(false);
    await expect(emu.foregroundApp()).resolves.toBeUndefined();
    expect(emu.videoActive()).toBe(false);
  });

  it("refuses to start video while a secret fill is in flight, and not after", async () => {
    const h = handle(false, "com.acme.app");
    const gate = nativeSecretGate(server, h);
    const opts = { workspaceRoot: "/nonexistent", sessionId: "s", cfg: {} as never };
    const release = gate.hold();
    await expect(startNativeVideo(h, newVideoRecorderState(), opts)).rejects.toMatchObject({
      code: "native-video-secret-in-flight",
    });
    release();
    release();
    await expect(startNativeVideo(h, newVideoRecorderState(), opts)).rejects.toMatchObject({
      code: "native-video-unsupported",
    });
    expect(nativeVideoActive(h)).toBe(false);
  });

  it("allows 5 blind fills per session in any 60 seconds, counted per handle", () => {
    expect(NATIVE_SECRET_FILL_LIMIT).toBe(5);
    expect(NATIVE_SECRET_WINDOW_MS).toBe(60_000);
    const h = handle(false, "com.acme.app");
    for (let i = 0; i < 5; i++) expect(takeNativeSecretFill(h, 1_000 + i)).toBe(true);
    expect(takeNativeSecretFill(h, 2_000)).toBe(false);
    expect(takeNativeSecretFill(handle(false, "com.acme.app"), 2_000)).toBe(true);
    // The first fill leaves the window at 61,000 ms; the refused one never counted.
    expect(takeNativeSecretFill(h, 61_000)).toBe(true);
    expect(takeNativeSecretFill(h, 61_000)).toBe(false);
  });

  it("the gate's budget is the handle's", () => {
    const h = handle(false, "com.acme.app");
    const gate = nativeSecretGate(server, h);
    for (let i = 0; i < 5; i++) expect(gate.takeFill()).toBe(true);
    expect(gate.takeFill()).toBe(false);
    expect(nativeSecretGate(server, h).takeFill()).toBe(false);
  });

  it("hands back the plain registry without the server half, and nothing without secrets", () => {
    const h = handle(false, "com.acme.app");
    const reg = { names: () => ["APP_PASSWORD"] };
    expect(nativeSecretAccess(undefined, server, h)).toBeUndefined();
    expect(nativeSecretAccess(reg, undefined, h)).toBe(reg);
    const access = nativeSecretAccess(reg, server, h);
    expect(access?.names()).toEqual(["APP_PASSWORD"]);
    expect(access?.gate?.allowedNames.has("APP_PASSWORD")).toBe(true);
  });
});
