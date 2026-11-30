// Unit tests for `nativeAliasRefusal`.

import { describe, expect, it, vi } from "vitest";
import { nativeAliasRefusal } from "./native-secrets.js";

const ANDROID_WHY = "the value would reach the device as `adb` arguments";
const IOS_WHY = "the engine has no scoped set-value path for secrets yet";

function fakeRegistry(names: string[]) {
  const materialize = vi.fn(() => {
    throw new Error("materialize must never be called by nativeAliasRefusal");
  });
  return { names: () => names, materialize };
}

describe("nativeAliasRefusal", () => {
  it("returns undefined when no registry is supplied (secrets capability off)", () => {
    expect(nativeAliasRefusal(undefined, "<PASSWORD>", "android-app", ANDROID_WHY)).toBeUndefined();
    expect(nativeAliasRefusal(undefined, "<UNKNOWN>", "ios-app", IOS_WHY)).toBeUndefined();
  });

  it("returns undefined for plain strings and non-alias angle-bracket forms", () => {
    const reg = fakeRegistry(["PASSWORD"]);
    for (const raw of [
      "hunter2",
      "<password>",
      "<PASSWORD> ",
      " <PASSWORD>",
      "prefix <PASSWORD>",
      "<PASSWORD> suffix",
      "<1BAD>",
      "<>",
      "",
    ]) {
      expect(
        nativeAliasRefusal(reg, raw, "android-app", ANDROID_WHY),
        `expected ${JSON.stringify(raw)} to pass`,
      ).toBeUndefined();
    }
    expect(reg.materialize).not.toHaveBeenCalled();
  });

  it("refuses a registered alias on android-app naming adb arguments without reading its value", () => {
    const reg = fakeRegistry(["PASSWORD", "OTP"]);
    const err = nativeAliasRefusal(reg, "<PASSWORD>", "android-app", ANDROID_WHY);
    expect(err).toBeDefined();
    expect(err).toMatch(/^native-secret-unsupported:/);
    expect(err).toContain('"<PASSWORD>"');
    expect(err).toContain("android-app");
    expect(err).toContain(ANDROID_WHY);
    expect(reg.materialize).not.toHaveBeenCalled();
  });

  it("refuses a registered alias on ios-app naming the missing scoped set-value path", () => {
    const reg = fakeRegistry(["OTP"]);
    const err = nativeAliasRefusal(reg, "<OTP>", "ios-app", IOS_WHY);
    expect(err).toBeDefined();
    expect(err).toMatch(/^native-secret-unsupported:/);
    expect(err).toContain('"<OTP>"');
    expect(err).toContain("ios-app");
    expect(err).toContain(IOS_WHY);
    expect(reg.materialize).not.toHaveBeenCalled();
  });

  it("refuses an unregistered <NAME> alias with the web parity message", () => {
    const reg = fakeRegistry(["PASSWORD"]);
    const err = nativeAliasRefusal(reg, "<OTP>", "android-app", ANDROID_WHY);
    expect(err).toBe(
      'value "<OTP>" looks like a secret alias but no secret named "OTP" is registered on this session. Call register_secret({name,value}) first.',
    );
    expect(reg.materialize).not.toHaveBeenCalled();
  });
});
