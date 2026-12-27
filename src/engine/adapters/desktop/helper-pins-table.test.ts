// Pin-table invariant guard for `src/util/helper-pins-data.ts` (RFC 0016 D20,
// RFC 0027 HS2/HS3). Asserts every non-null entry passes `assertValidPin` and
// requires a complete Authenticode `signer` block with timestamp enforcement
// whenever `HELPER_PINS["win32-x64"]` is non-null.

import { describe, expect, it } from "vitest";
import {
  assertValidPin,
  HELPER_PINS,
  pinFor,
  type DesktopHelperTarget,
  type HelperPin,
  type HelperPinSigner,
} from "./helper-pins.js";

const RELEASE_PREFIX = "https://github.com/kalebteccom/browxai/releases/download/";
const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;
const SHA256_ANY_CASE_RE = /^[0-9a-fA-F]{64}$/;
const EXPECTED_TARGETS: readonly DesktopHelperTarget[] = ["linux-arm64", "linux-x64", "win32-x64"];
const WIN32_SIGNED_ASSET_SUFFIX = "/browxai-desktop-helper-win32-x64.exe";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Enforce release-pin invariants for `HELPER_PINS` now and in any future HS3
 * pin PR. Throws an informative Error if any non-null pin is malformed or if a
 * non-null `win32-x64` pin omits a valid timestamp-enforcing `signer` block.
 */
export function assertHelperPinsTableInvariants(
  table: Readonly<Record<DesktopHelperTarget, HelperPin | null>>,
): void {
  const keys = Object.keys(table).sort();
  if (keys.join(",") !== EXPECTED_TARGETS.join(",")) {
    throw new Error(`unexpected HELPER_PINS targets: [${keys.join(", ")}]`);
  }

  for (const target of EXPECTED_TARGETS) {
    const pin = table[target];
    if (pin === null) continue;
    assertValidPin(pin);
    if (pin.url.includes("..")) {
      throw new Error(`HELPER_PINS["${target}"].url must not contain path traversal ("..")`);
    }
    const parsed = new URL(pin.url);
    if (
      parsed.origin !== "https://github.com" ||
      !pin.url.startsWith(RELEASE_PREFIX) ||
      !parsed.href.startsWith(RELEASE_PREFIX)
    ) {
      throw new Error(`HELPER_PINS["${target}"].url must start with "${RELEASE_PREFIX}"`);
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new Error(`HELPER_PINS["${target}"].url must not contain userinfo credentials`);
    }
    if (parsed.search !== "" || parsed.hash !== "") {
      throw new Error(
        `HELPER_PINS["${target}"].url must not contain query parameters or fragments`,
      );
    }
    if (target === "win32-x64" && !parsed.pathname.endsWith(WIN32_SIGNED_ASSET_SUFFIX)) {
      throw new Error(
        `HELPER_PINS["win32-x64"].url must end with "${WIN32_SIGNED_ASSET_SUFFIX}" (never an unsigned binary)`,
      );
    }
    if (!SHA256_LOWER_RE.test(pin.sha256)) {
      throw new Error(`HELPER_PINS["${target}"].sha256 must be 64 lowercase hex characters`);
    }
  }

  const winPin = table["win32-x64"];
  if (winPin !== null) {
    if (!winPin.signer) {
      throw new Error(
        'HELPER_PINS["win32-x64"] must include a `signer` block whenever non-null (RFC 0027 HS2/HS3)',
      );
    }
    const { subject, thumbprints, requireTimestamp } = winPin.signer;
    if (typeof subject !== "string" || subject.trim().length === 0 || hasControlChar(subject)) {
      throw new Error(
        'HELPER_PINS["win32-x64"].signer.subject must be a non-empty string without control characters',
      );
    }
    if (!Array.isArray(thumbprints) || thumbprints.length === 0) {
      throw new Error(
        'HELPER_PINS["win32-x64"].signer.thumbprints must be a non-empty array of 64-hex SHA-256 strings',
      );
    }
    const seen = new Set<string>();
    for (const tp of thumbprints) {
      if (typeof tp !== "string" || !SHA256_ANY_CASE_RE.test(tp)) {
        throw new Error(
          'HELPER_PINS["win32-x64"].signer.thumbprints entries must be 64-hex SHA-256 strings',
        );
      }
      const lower = tp.toLowerCase();
      if (seen.has(lower)) {
        throw new Error(`HELPER_PINS["win32-x64"].signer.thumbprints contains duplicate: ${lower}`);
      }
      seen.add(lower);
    }
    if (requireTimestamp === false) {
      throw new Error(
        'HELPER_PINS["win32-x64"].signer.requireTimestamp must not be false in production pins',
      );
    }
  }
}

const VALID_SUBJECT = "CN=Kalebtec Inc., O=Kalebtec Inc., L=San Francisco, S=California, C=US";
const THUMB_A = "a".repeat(64);
const THUMB_B = "0123456789abcdef".repeat(4);

function makeReleasePin(target: DesktopHelperTarget, signer?: HelperPinSigner): HelperPin {
  const filename =
    target === "win32-x64"
      ? "browxai-desktop-helper-win32-x64.exe"
      : `browxai-desktop-helper-${target}`;
  return {
    version: "0.2.0",
    url: `${RELEASE_PREFIX}helpers-v0.2.0/${filename}`,
    sha256: "b".repeat(64),
    bytes: 4096,
    ...(signer !== undefined ? { signer } : {}),
  };
}

describe("HELPER_PINS table invariants (RFC 0027 HS2/HS3)", () => {
  it("passes assertHelperPinsTableInvariants on the shipped HELPER_PINS table and keeps win32-x64 null", () => {
    expect(() => assertHelperPinsTableInvariants(HELPER_PINS)).not.toThrow();
    expect(HELPER_PINS["win32-x64"]).toBeNull();
    expect(pinFor("win32", "x64")).toBe(HELPER_PINS["win32-x64"]);
    expect(pinFor("linux", "x64")).toBe(HELPER_PINS["linux-x64"]);
    expect(pinFor("linux", "arm64")).toBe(HELPER_PINS["linux-arm64"]);
  });

  it("accepts a valid future HS3 table with a complete win32-x64 signer block and cert-renewal thumbprints", () => {
    const withExplicitTrue = {
      "linux-x64": makeReleasePin("linux-x64"),
      "linux-arm64": makeReleasePin("linux-arm64"),
      "win32-x64": makeReleasePin("win32-x64", {
        subject: VALID_SUBJECT,
        thumbprints: [THUMB_A, THUMB_B],
        requireTimestamp: true,
      }),
    };
    expect(() => assertHelperPinsTableInvariants(withExplicitTrue)).not.toThrow();

    const withDefaultTimestamp = {
      "linux-x64": null,
      "linux-arm64": null,
      "win32-x64": makeReleasePin("win32-x64", {
        subject: VALID_SUBJECT,
        thumbprints: [THUMB_A],
      }),
    };
    expect(() => assertHelperPinsTableInvariants(withDefaultTimestamp)).not.toThrow();
  });

  it("rejects any non-null win32-x64 pin that omits signer, disables timestamping, or has invalid signer metadata", () => {
    const missingSigner = {
      "linux-x64": null,
      "linux-arm64": null,
      "win32-x64": makeReleasePin("win32-x64"),
    };
    expect(() => assertHelperPinsTableInvariants(missingSigner)).toThrow(/must include a `signer`/);

    const disabledTimestamp = {
      "linux-x64": null,
      "linux-arm64": null,
      "win32-x64": makeReleasePin("win32-x64", {
        subject: VALID_SUBJECT,
        thumbprints: [THUMB_A],
        requireTimestamp: false,
      }),
    };
    expect(() => assertHelperPinsTableInvariants(disabledTimestamp)).toThrow(
      /requireTimestamp must not be false/,
    );

    const badSigners: readonly HelperPinSigner[] = [
      { subject: "", thumbprints: [THUMB_A], requireTimestamp: true },
      { subject: "CN=Bad\nName", thumbprints: [THUMB_A], requireTimestamp: true },
      { subject: VALID_SUBJECT, thumbprints: [], requireTimestamp: true },
      { subject: VALID_SUBJECT, thumbprints: ["a".repeat(40)], requireTimestamp: true },
      {
        subject: VALID_SUBJECT,
        thumbprints: [THUMB_A, THUMB_A.toUpperCase()],
        requireTimestamp: true,
      },
    ];
    for (const signer of badSigners) {
      expect(() =>
        assertHelperPinsTableInvariants({
          "linux-x64": null,
          "linux-arm64": null,
          "win32-x64": makeReleasePin("win32-x64", signer),
        }),
      ).toThrow();
    }
  });

  it("rejects any non-null entry that fails assertValidPin or escapes the release download prefix", () => {
    expect(() =>
      assertHelperPinsTableInvariants({
        "linux-x64": { ...makeReleasePin("linux-x64"), url: "http://example.invalid/helper" },
        "linux-arm64": null,
        "win32-x64": null,
      }),
    ).toThrow(/https:/);

    expect(() =>
      assertHelperPinsTableInvariants({
        "linux-x64": { ...makeReleasePin("linux-x64"), url: "https://evil.example/helper" },
        "linux-arm64": null,
        "win32-x64": null,
      }),
    ).toThrow(/must start with/);

    expect(() =>
      assertHelperPinsTableInvariants({
        "linux-x64": {
          ...makeReleasePin("linux-x64"),
          url: `${RELEASE_PREFIX}../other/browxai-desktop-helper-linux-x64`,
        },
        "linux-arm64": null,
        "win32-x64": null,
      }),
    ).toThrow(/path traversal/);

    for (const badUrl of [
      `${RELEASE_PREFIX}helpers-v0.2.0/browxai-desktop-helper-linux-x64?foo=1`,
      `${RELEASE_PREFIX}helpers-v0.2.0/browxai-desktop-helper-linux-x64#frag`,
      "https://user@github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0/browxai-desktop-helper-linux-x64",
    ]) {
      expect(() =>
        assertHelperPinsTableInvariants({
          "linux-x64": { ...makeReleasePin("linux-x64"), url: badUrl },
          "linux-arm64": null,
          "win32-x64": null,
        }),
      ).toThrow();
    }

    expect(() =>
      assertHelperPinsTableInvariants({
        "linux-x64": null,
        "linux-arm64": null,
        "win32-x64": {
          ...makeReleasePin("win32-x64", {
            subject: VALID_SUBJECT,
            thumbprints: [THUMB_A],
            requireTimestamp: true,
          }),
          url: `${RELEASE_PREFIX}helpers-v0.2.0/browxai-desktop-helper-win32-x64-unsigned.exe`,
        },
      }),
    ).toThrow(/browxai-desktop-helper-win32-x64\.exe/);

    expect(() =>
      assertHelperPinsTableInvariants({
        "linux-x64": { ...makeReleasePin("linux-x64"), bytes: 0 },
        "linux-arm64": null,
        "win32-x64": null,
      }),
    ).toThrow(/positive integer/);
  });
});
