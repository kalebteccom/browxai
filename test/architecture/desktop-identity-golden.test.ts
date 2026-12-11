// Shared desktop identity golden test (RFC 0016 section 2.1, RFC 0025 section 1.2,
// RFC 0028 section 4.1). Reads test/fixtures/desktop-identity/cases.json, which
// Browxai.Core.Tests (DesktopIdentityGoldenTests.cs) executes for Windows as well.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DesktopPlatform } from "../../src/engine/desktop-types.js";
import {
  desktopIdentityKey,
  formatIdentity,
  identityMatchKey,
  parseIdentity,
  sameIdentity,
  type DesktopIdentityForm,
} from "../../src/engine/adapters/desktop/desktop-identity.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface ValidCase {
  name: string;
  platform: DesktopPlatform;
  raw: string;
  form: DesktopIdentityForm;
  canonicalFormatted: string;
  comparisonKey: string;
  matchKey: string;
}

interface EquivalenceCase {
  name: string;
  platform: DesktopPlatform;
  a: string;
  b: string;
  same: boolean;
}

interface InvalidCase {
  name: string;
  platform: DesktopPlatform;
  raw: string;
}

const GOLDEN = JSON.parse(
  readFileSync(join(ROOT, "test/fixtures/desktop-identity/cases.json"), "utf8"),
) as {
  valid: ValidCase[];
  equivalence: EquivalenceCase[];
  invalid: InvalidCase[];
};

const EXPECTED_TOTAL_VALID = 10;
const EXPECTED_TOTAL_EQUIVALENCE = 12;
const EXPECTED_TOTAL_INVALID = 55;
const EXPECTED_WINDOWS_VALID = 6;
const EXPECTED_WINDOWS_EQUIVALENCE = 7;
const EXPECTED_WINDOWS_INVALID = 42;

describe("desktop identity shared golden (test/fixtures/desktop-identity/cases.json)", () => {
  it("pins exact total and Windows golden counts matching C# DesktopIdentityGoldenTests", () => {
    expect(GOLDEN.valid).toHaveLength(EXPECTED_TOTAL_VALID);
    expect(GOLDEN.equivalence).toHaveLength(EXPECTED_TOTAL_EQUIVALENCE);
    expect(GOLDEN.invalid).toHaveLength(EXPECTED_TOTAL_INVALID);
    expect(GOLDEN.valid.filter((c) => c.platform === "windows")).toHaveLength(
      EXPECTED_WINDOWS_VALID,
    );
    expect(GOLDEN.equivalence.filter((c) => c.platform === "windows")).toHaveLength(
      EXPECTED_WINDOWS_EQUIVALENCE,
    );
    expect(GOLDEN.invalid.filter((c) => c.platform === "windows")).toHaveLength(
      EXPECTED_WINDOWS_INVALID,
    );
  });

  it.each(GOLDEN.valid)("valid: $name", (c) => {
    const parsed = parseIdentity(c.platform, c.raw);
    expect(parsed.platform).toBe(c.platform);
    expect(parsed.form).toBe(c.form);
    expect(formatIdentity(parsed)).toBe(c.canonicalFormatted);
    expect(desktopIdentityKey(parsed)).toBe(c.comparisonKey);
    expect(identityMatchKey(parsed)).toBe(c.matchKey);
  });

  it.each(GOLDEN.equivalence)("equivalence: $name", (c) => {
    const a = parseIdentity(c.platform, c.a);
    const b = parseIdentity(c.platform, c.b);
    expect(sameIdentity(a, b)).toBe(c.same);
    expect(sameIdentity(b, a)).toBe(c.same);
    expect(desktopIdentityKey(a) === desktopIdentityKey(b)).toBe(c.same);
  });

  it.each(GOLDEN.invalid)("invalid: $name", (c) => {
    expect(() => parseIdentity(c.platform, c.raw)).toThrow(/^desktop-app-list-invalid: /);
  });
});
