// Architecture fitness test (RFC 0017 section 4):
//
// `AndroidPhoneDevice extends AndroidDevice` is the single chokepoint for every
// physical Android device guard rail. Every own method on `AndroidDevice.prototype`
// MUST either be overridden directly on `AndroidPhoneDevice.prototype` or listed in
// the explicit allowlist of pure metadata reads (`prop`, `sdkLevel`, `screenSize`).
//
// Adding a new mutating or screen-reading method to `AndroidDevice` without
// guarding it in `AndroidPhoneDevice` fails this test immediately.

import { describe, expect, it } from "vitest";
import { AndroidDevice } from "../../src/engine/adapters/android-app/device.js";
import { AndroidPhoneDevice } from "../../src/engine/adapters/android-app/phone-device.js";

/** Pure metadata reads that need no foreground fence or app-allowlist check.
 *  They still run through `AndroidPhoneDevice`'s sanitized IO wrapper. */
const PURE_METADATA_METHODS = new Set(["prop", "sdkLevel", "screenSize"]);

function ownMethods(proto: object): string[] {
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== "constructor")
    .filter((name) => typeof (proto as Record<string, unknown>)[name] === "function")
    .sort();
}

describe("AndroidPhoneDevice guard coverage on AndroidDevice.prototype", () => {
  const baseMethods = ownMethods(AndroidDevice.prototype);
  const phoneMethods = new Set(ownMethods(AndroidPhoneDevice.prototype));

  it("discovers AndroidDevice methods (guard has not gone stale)", () => {
    expect(baseMethods.length).toBeGreaterThanOrEqual(15);
    expect(baseMethods).toContain("pinch");
    expect(phoneMethods.has("pinch")).toBe(true);
    // RFC 0019: blind secret typing is a guarded input path on a phone.
    expect(baseMethods).toContain("typeSecret");
    expect(phoneMethods.has("typeSecret")).toBe(true);
    expect(phoneMethods.has("prepareSecretTyping")).toBe(true);
  });

  it("every allowlisted pure-metadata method actually exists on AndroidDevice.prototype", () => {
    const missing = [...PURE_METADATA_METHODS].filter((m) => !baseMethods.includes(m));
    expect(missing).toEqual([]);
  });

  it("every non-metadata method on AndroidDevice.prototype is overridden on AndroidPhoneDevice.prototype", () => {
    const unguarded = baseMethods.filter(
      (name) => !PURE_METADATA_METHODS.has(name) && !phoneMethods.has(name),
    );
    expect(
      unguarded,
      "Every non-metadata method on AndroidDevice must be overridden on AndroidPhoneDevice " +
        "so physical-device guard rails (G2-G14, transport masking, retry policy) cannot be bypassed.",
    ).toEqual([]);
  });
});
