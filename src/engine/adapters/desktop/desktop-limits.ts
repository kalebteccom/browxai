// Per-session rate limits on a desktop session (RFC 0016 G11, D13). In-memory
// counters held by the session, with limits the operator sets in the server's
// environment. They bound a runaway loop. They do not stop one wrong click.
//
// A call over a limit refuses with `desktop-rate-limit` and names the variable
// that sets it. A refused call is not counted.

import type { DesktopLimitKind } from "../../desktop-types.js";
import { wholeNumberFrom } from "./desktop-config.js";
import { DesktopError, DESKTOP_CODES } from "./desktop-errors.js";

export interface DesktopLimits {
  /** Input events in any one second. */
  inputsPerSecond: number;
  /** Input events per session. */
  input: number;
  /** Launch and quit calls per session, together. */
  launch: number;
  /** Window focus calls per session. */
  focus: number;
}

export const DEFAULT_DESKTOP_LIMITS: Readonly<DesktopLimits> = {
  inputsPerSecond: 10,
  input: 5_000,
  launch: 20,
  focus: 60,
};

export const DESKTOP_LIMIT_ENV: Readonly<Record<keyof DesktopLimits, string>> = {
  inputsPerSecond: "BROWX_DESKTOP_MAX_INPUTS_PER_SECOND",
  input: "BROWX_DESKTOP_MAX_INPUTS",
  launch: "BROWX_DESKTOP_MAX_LAUNCHES",
  focus: "BROWX_DESKTOP_MAX_FOCUS",
};

const WHAT: Readonly<Record<keyof DesktopLimits, string>> = {
  inputsPerSecond: "input events per second",
  input: "input events per session",
  launch: "launch and quit calls per session",
  focus: "window focus calls per session",
};

/** Every limit from its variable, else its default. Zero forbids the action. */
export function desktopLimitsFrom(env: NodeJS.ProcessEnv): DesktopLimits {
  const limits = { ...DEFAULT_DESKTOP_LIMITS };
  for (const key of Object.keys(DESKTOP_LIMIT_ENV) as Array<keyof DesktopLimits>) {
    limits[key] = wholeNumberFrom(env, DESKTOP_LIMIT_ENV[key], DEFAULT_DESKTOP_LIMITS[key]);
  }
  return limits;
}

const WINDOW_MS = 1_000;

export class DesktopRateLimiter {
  private readonly counts = new Map<DesktopLimitKind, number>();
  private window: number[] = [];

  constructor(
    private readonly limits: DesktopLimits,
    private readonly now: () => number = Date.now,
  ) {}

  /** Count one call of `kind`, or throw without counting it. */
  take(kind: DesktopLimitKind): void {
    const used = this.counts.get(kind) ?? 0;
    if (used >= this.limits[kind]) throw over(kind, this.limits);
    if (kind === "input") {
      const at = this.now();
      this.window = this.window.filter((t) => at - t < WINDOW_MS);
      if (this.window.length >= this.limits.inputsPerSecond) {
        throw over("inputsPerSecond", this.limits);
      }
      this.window.push(at);
    }
    this.counts.set(kind, used + 1);
  }
}

function over(key: keyof DesktopLimits, limits: DesktopLimits): DesktopError {
  return new DesktopError(
    DESKTOP_CODES.rateLimit,
    `this session reached its limit of ${limits[key]} ${WHAT[key]} (${DESKTOP_LIMIT_ENV[key]}). ` +
      "The operator sets it in the server's environment.",
  );
}
