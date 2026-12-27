import { describe, it, expect } from "vitest";
import { hasKnownSecret, redactKnownSecrets } from "./secret-patterns.js";

// Synthetic fake tokens only — never real credentials.
const FAKE_CFUT = "cfut_" + "FakeTestToken0123456789abcdefghij";
const FAKE_CFAT = "cfat_" + "FakeAccountTok_0123456789-abcdef";
const FAKE_CF_TRAILING = "cfut_" + "FakeTrailingToken0123456789abcd_";
const FAKE_ANTHROPIC = "sk-ant-" + "api03-FakeTestKey0123456789abcdefghij";
const FAKE_OPENAI = "sk-proj-" + "FakeTestOpenAIKey0123456789abcdefghijkl";
const FAKE_GITHUB = "ghp_" + "FakeGitHubToken0123456789abcdef";
const FAKE_GITHUB_PAT = "github_pat_" + "FakeFineGrained0123456789abcdef";
const FAKE_SLACK = "xoxb-" + "1234567890-1234567890-FakeSlackToken";
const FAKE_AWS = "AKIA" + "IOSFODNN7EXAMPLE";

describe("redactKnownSecrets — built-in token patterns", () => {
  it("redacts Cloudflare cfut_ and cfat_ user/account tokens in plain text and JSON", () => {
    expect(redactKnownSecrets(`Token: ${FAKE_CFUT}.`)).toBe("Token: [REDACTED:cf-token].");
    expect(redactKnownSecrets(JSON.stringify({ displayText: FAKE_CFAT }))).toBe(
      JSON.stringify({ displayText: "[REDACTED:cf-token]" }),
    );
    expect(redactKnownSecrets(`prefix MY_${FAKE_CFUT} suffix`)).toBe(
      "prefix MY_[REDACTED:cf-token] suffix",
    );
    expect(redactKnownSecrets(`end=${FAKE_CF_TRAILING}`)).toBe("end=[REDACTED:cf-token]");
  });

  it("redacts other high-confidence prefixed token formats", () => {
    expect(redactKnownSecrets(FAKE_ANTHROPIC)).toBe("[REDACTED:anthropic-key]");
    expect(redactKnownSecrets(FAKE_OPENAI)).toBe("[REDACTED:api-key]");
    expect(redactKnownSecrets(FAKE_GITHUB)).toBe("[REDACTED:github-token]");
    expect(redactKnownSecrets(FAKE_GITHUB_PAT)).toBe("[REDACTED:github-token]");
    expect(redactKnownSecrets(FAKE_SLACK)).toBe("[REDACTED:slack-token]");
    expect(redactKnownSecrets(FAKE_AWS)).toBe("[REDACTED:aws-key]");
  });

  it("leaves normal prose, short placeholders, and non-prefix words untouched", () => {
    const samples = [
      "",
      "Copy to clipboard",
      "API Token Created successfully",
      "default_configuration_value_long_name",
      "cfut_short",
      "cfut_1234567890123456789", // 19 chars after prefix (< 20)
      "github_pat_short",
      "github_pat_123456789012345678901", // 21 chars after prefix (< 22)
      `x${FAKE_CFUT}`,
      "sk-live-secret-9999",
    ];
    for (const s of samples) {
      expect(redactKnownSecrets(s)).toBe(s);
      expect(hasKnownSecret(s)).toBe(false);
    }
  });

  it("is idempotent and hasKnownSecret has no stateful lastIndex leak", () => {
    const raw = `a ${FAKE_CFUT} b ${FAKE_CFAT} c`;
    const once = redactKnownSecrets(raw);
    expect(once).toBe("a [REDACTED:cf-token] b [REDACTED:cf-token] c");
    expect(redactKnownSecrets(once)).toBe(once);
    expect(hasKnownSecret(FAKE_CFUT)).toBe(true);
    expect(hasKnownSecret(FAKE_CFUT)).toBe(true);
    expect(hasKnownSecret(once)).toBe(false);
  });
});
