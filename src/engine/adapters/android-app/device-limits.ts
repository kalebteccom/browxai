// Per-session rate limits on a physical Android device (RFC 0017 G10, D11).
// Limits are read strictly from the server process environment and held in
// memory per session. Refused calls are never counted.

import { NativeDeviceError } from "./device.js";

export type AndroidLimitKind = "install" | "launch" | "deepLink" | "input";

export interface AndroidDeviceLimits {
  /** Installs per session. */
  install: number;
  /** Launch and terminate calls per session, combined. */
  launch: number;
  /** Deep links per session. */
  deepLink: number;
  /** Input actions per session. */
  input: number;
  /** Input actions in any one-second rolling window. */
  inputsPerSecond: number;
}

interface LimitSpec {
  envVar: string;
  defaultValue: number;
  label: string;
}

const LIMIT_SPECS: Readonly<Record<keyof AndroidDeviceLimits, LimitSpec>> = {
  install: {
    envVar: "BROWX_ANDROID_DEVICE_MAX_INSTALLS",
    defaultValue: 5,
    label: "installs per session",
  },
  launch: {
    envVar: "BROWX_ANDROID_DEVICE_MAX_LAUNCHES",
    defaultValue: 30,
    label: "launch or terminate calls per session",
  },
  deepLink: {
    envVar: "BROWX_ANDROID_DEVICE_MAX_DEEP_LINKS",
    defaultValue: 20,
    label: "deep links per session",
  },
  input: {
    envVar: "BROWX_ANDROID_DEVICE_MAX_INPUTS",
    defaultValue: 3_000,
    label: "input actions per session",
  },
  inputsPerSecond: {
    envVar: "BROWX_ANDROID_DEVICE_MAX_INPUTS_PER_SECOND",
    defaultValue: 5,
    label: "input actions per second",
  },
};

export const DEFAULT_ANDROID_DEVICE_LIMITS: Readonly<AndroidDeviceLimits> = {
  install: LIMIT_SPECS.install.defaultValue,
  launch: LIMIT_SPECS.launch.defaultValue,
  deepLink: LIMIT_SPECS.deepLink.defaultValue,
  input: LIMIT_SPECS.input.defaultValue,
  inputsPerSecond: LIMIT_SPECS.inputsPerSecond.defaultValue,
};

export const ANDROID_LIMIT_ENV: Readonly<Record<keyof AndroidDeviceLimits, string>> = {
  install: LIMIT_SPECS.install.envVar,
  launch: LIMIT_SPECS.launch.envVar,
  deepLink: LIMIT_SPECS.deepLink.envVar,
  input: LIMIT_SPECS.input.envVar,
  inputsPerSecond: LIMIT_SPECS.inputsPerSecond.envVar,
};

/** Parse all five physical-device rate limits from `env`, refusing any non-integer
 *  or negative value with `android-device-rate-limit-invalid` so a typo never
 *  silently disables a cap. Zero forbids the corresponding action. */
export function androidDeviceLimitsFrom(env: NodeJS.ProcessEnv): AndroidDeviceLimits {
  const parse = (key: keyof AndroidDeviceLimits): number => {
    const spec = LIMIT_SPECS[key];
    const raw = env[spec.envVar]?.trim();
    if (!raw) return spec.defaultValue;
    if (!/^\d+$/.test(raw)) {
      throw new NativeDeviceError(
        "android-device-rate-limit-invalid",
        `${spec.envVar} is "${raw}". It takes a whole number of zero or more (default ${spec.defaultValue}).`,
      );
    }
    return Number(raw);
  };
  return {
    install: parse("install"),
    launch: parse("launch"),
    deepLink: parse("deepLink"),
    input: parse("input"),
    inputsPerSecond: parse("inputsPerSecond"),
  };
}

const ROLLING_WINDOW_MS = 1_000;

export class AndroidDeviceRateLimiter {
  private readonly totals: Record<AndroidLimitKind, number> = {
    install: 0,
    launch: 0,
    deepLink: 0,
    input: 0,
  };
  private inputTimestamps: number[] = [];

  constructor(
    private readonly caps: AndroidDeviceLimits,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  /** Check whether `count` units of `kind` fit, without mutating any counter.
   *  A count above the per-second limit needs an empty window: its calls have to
   *  spread over more than a second. */
  check(kind: AndroidLimitKind, count = 1): void {
    if (this.totals[kind] + count > this.caps[kind]) {
      throw this.limitExceeded(kind);
    }
    if (kind === "input") {
      const now = this.clock();
      const cutoff = now - ROLLING_WINDOW_MS;
      const active = this.inputTimestamps.filter((ts) => ts > cutoff);
      const burst = Math.max(1, Math.min(count, this.caps.inputsPerSecond));
      if (active.length + burst > this.caps.inputsPerSecond) {
        throw this.limitExceeded("inputsPerSecond");
      }
    }
  }

  /** Consume one unit of `kind`, or throw `android-device-rate-limit` without counting it. */
  take(kind: AndroidLimitKind): void {
    this.check(kind);
    if (kind === "input") {
      const now = this.clock();
      const cutoff = now - ROLLING_WINDOW_MS;
      this.inputTimestamps = this.inputTimestamps.filter((ts) => ts > cutoff);
      this.inputTimestamps.push(now);
    }
    this.totals[kind] += 1;
  }

  private limitExceeded(key: keyof AndroidDeviceLimits): NativeDeviceError {
    const spec = LIMIT_SPECS[key];
    return new NativeDeviceError(
      "android-device-rate-limit",
      `this session reached its limit of ${this.caps[key]} ${spec.label} on the physical ` +
        `Android device (${spec.envVar}). The operator sets the limit in the server environment.`,
    );
  }
}
