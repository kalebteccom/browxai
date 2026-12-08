// Policy golden test for RFC 0025 section 1.3 (verdict table v2).
// Every row R1 to R9 across verbs, channel state, P8 flag, expiry boundaries,
// unsigned apps, cooldown and session-approved quit.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DesktopAppVerb, DesktopPlatform } from "../../src/engine/desktop-types.js";
import { desktopAppVerdict } from "../../src/engine/adapters/desktop/desktop-app-policy.js";
import {
  desktopIdentityKey,
  parseIdentity,
} from "../../src/engine/adapters/desktop/desktop-identity.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface VerdictCase {
  name: string;
  verb: DesktopAppVerb;
  platform: DesktopPlatform;
  id: string;
  apps: string[];
  fileAllows?: string[];
  permaban?: string[];
  expires?: Record<string, number>;
  appChannel: boolean;
  highReachAlwaysAllow?: boolean;
  approvedForSession?: string;
  unsigned?: boolean;
  inCooldown?: boolean;
  expect: {
    kind: "allow" | "confirm" | "refuse";
    code?: string;
    list?: string;
    category?: string;
    rememberable?: boolean;
    expiryDays?: number;
    expired?: boolean;
    audit?: boolean;
  };
}

interface InvalidIdentityCase {
  name: string;
  platform: DesktopPlatform;
  raw: string;
}

const GOLDEN = JSON.parse(
  readFileSync(join(ROOT, "test/fixtures/desktop-policy/verdicts.json"), "utf8"),
) as { nowMs: number; cases: VerdictCase[]; invalidIdentities: InvalidIdentityCase[] };

describe("RFC 0025 section 1.3: verdict table v2 goldens", () => {
  it.each(GOLDEN.cases)("$name", (c) => {
    const parse = (raw: string) => parseIdentity(c.platform, raw);
    const expires = new Map<string, number>();
    for (const [rawId, ms] of Object.entries(c.expires ?? {})) {
      expires.set(desktopIdentityKey(parse(rawId)), ms);
    }
    const got = desktopAppVerdict(c.verb, parse(c.id), c.apps.map(parse), c.platform, {
      permaban: (c.permaban ?? []).map(parse),
      fileAllows: (c.fileAllows ?? []).map(parse),
      expires,
      nowMs: GOLDEN.nowMs,
      appChannel: c.appChannel,
      highReachAlwaysAllow: c.highReachAlwaysAllow,
      ...(c.approvedForSession ? { approvedForSession: parse(c.approvedForSession) } : {}),
      unsigned: c.unsigned,
      inCooldown: c.inCooldown,
    });

    expect(got.kind).toBe(c.expect.kind);
    if (got.kind === "refuse") {
      expect(got.code).toBe(c.expect.code);
      if (c.expect.list !== undefined) {
        expect(got.detail?.list).toBe(c.expect.list);
      }
    } else if (got.kind === "confirm") {
      expect(got.category).toBe(c.expect.category);
      expect(got.rememberable === true).toBe(c.expect.rememberable === true);
      expect(got.expiryDays).toBe(c.expect.expiryDays);
      expect(got.expired === true).toBe(c.expect.expired === true);
    } else {
      expect(got.audit === true).toBe(c.expect.audit === true);
      expect(got.category).toBe(c.expect.category);
    }
  });

  it.each(GOLDEN.invalidIdentities)("$name", (c) => {
    expect(() => parseIdentity(c.platform, c.raw)).toThrow(/^desktop-app-list-invalid: /);
  });
});
