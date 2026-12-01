// Unit tests for physical Android device per-session rate limits (RFC 0017 G10).

import { describe, expect, it } from "vitest";
import { NativeDeviceError } from "./device.js";
import {
  ANDROID_LIMIT_ENV,
  AndroidDeviceRateLimiter,
  DEFAULT_ANDROID_DEVICE_LIMITS,
  androidDeviceLimitsFrom,
} from "./device-limits.js";

function expectLimitCode(fn: () => unknown, code: string): NativeDeviceError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(NativeDeviceError);
    expect((err as NativeDeviceError).code).toBe(code);
    return err as NativeDeviceError;
  }
  throw new Error(`expected NativeDeviceError(${code})`);
}

describe("androidDeviceLimitsFrom", () => {
  it("uses the RFC 0017 defaults when no env variables are set", () => {
    expect(androidDeviceLimitsFrom({})).toEqual({
      install: 5,
      launch: 30,
      deepLink: 20,
      input: 3_000,
      inputsPerSecond: 5,
    });
  });

  it("parses valid whole-number overrides including zero", () => {
    expect(
      androidDeviceLimitsFrom({
        BROWX_ANDROID_DEVICE_MAX_INSTALLS: "0",
        BROWX_ANDROID_DEVICE_MAX_LAUNCHES: "12",
        BROWX_ANDROID_DEVICE_MAX_DEEP_LINKS: "4",
        BROWX_ANDROID_DEVICE_MAX_INPUTS: "500",
        BROWX_ANDROID_DEVICE_MAX_INPUTS_PER_SECOND: "2",
      }),
    ).toEqual({
      install: 0,
      launch: 12,
      deepLink: 4,
      input: 500,
      inputsPerSecond: 2,
    });
  });

  it.each(["-1", "1.5", "abc", "10ms"])(
    "refuses mistyped override %j with android-device-rate-limit-invalid",
    (raw) => {
      const err = expectLimitCode(
        () => androidDeviceLimitsFrom({ [ANDROID_LIMIT_ENV.install]: raw }),
        "android-device-rate-limit-invalid",
      );
      expect(err.message).toContain(ANDROID_LIMIT_ENV.install);
    },
  );
});

describe("AndroidDeviceRateLimiter", () => {
  it("enforces per-session caps and does not count refused calls", () => {
    const limiter = new AndroidDeviceRateLimiter({
      ...DEFAULT_ANDROID_DEVICE_LIMITS,
      install: 1,
      launch: 2,
      deepLink: 0,
    });
    limiter.take("install");
    const err = expectLimitCode(() => limiter.take("install"), "android-device-rate-limit");
    expect(err.message).toContain("BROWX_ANDROID_DEVICE_MAX_INSTALLS");

    limiter.take("launch");
    limiter.take("launch");
    expectLimitCode(() => limiter.take("launch"), "android-device-rate-limit");

    expectLimitCode(() => limiter.take("deepLink"), "android-device-rate-limit");
  });

  it("enforces inputsPerSecond over a rolling 1-second window without counting refusals", () => {
    let now = 10_000;
    const limiter = new AndroidDeviceRateLimiter(
      { ...DEFAULT_ANDROID_DEVICE_LIMITS, input: 10, inputsPerSecond: 2 },
      () => now,
    );
    limiter.take("input");
    now += 200;
    limiter.take("input");
    now += 200;
    const err = expectLimitCode(() => limiter.take("input"), "android-device-rate-limit");
    expect(err.message).toContain("BROWX_ANDROID_DEVICE_MAX_INPUTS_PER_SECOND");

    // Advance past 1s from the first timestamp; the refused attempt was not counted.
    now = 11_001;
    limiter.take("input");
    now += 200;
    limiter.take("input");
    expectLimitCode(() => limiter.take("input"), "android-device-rate-limit");
  });
});
