import { describe, it, expect } from "vitest";
import {
  BUILTIN_SECRET_PREFIX_RE,
  hasKnownSecret,
  mayContainBuiltinSecretInJson,
  redactKnownSecrets,
  redactKnownSecretsDeep,
} from "./secret-patterns.js";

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
const FAKE_AWS_STS = "ASIA" + "IOSFODNN7EXAMPLE";
const FAKE_GOOGLE = "AIza" + "SyFakeGoogleApiKey0123456789abcdefg";
const FAKE_STRIPE_SK = "sk_live_" + "FakeStripeSecretKey0123456789ab";
const FAKE_STRIPE_RK = "rk_live_" + "FakeStripeRestrict0123456789abc";
const FAKE_GITLAB = "glpat-" + "FakeGitLabToken_0123456789";
const FAKE_NPM = "npm_" + "FakeNpmToken0123456789abcdefghijklmn";
const FAKE_PEM_FULL = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEowIBAAKCAQEA0123456789abcdef+/==",
  "-----END RSA PRIVATE KEY-----",
].join("\n");
const FAKE_PEM_ENCRYPTED = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "Proc-Type: 4,ENCRYPTED",
  "DEK-Info: AES-128-CBC,0123456789ABCDEF",
  "",
  "MIIEowIBAAKCAQEA0123456789abcdef+/==",
  "-----END RSA PRIVATE KEY-----",
].join("\n");
const FAKE_PEM_TRUNCATED = "-----BEGIN OPENSSH PRIVATE KEY-----";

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
    expect(redactKnownSecrets(FAKE_AWS_STS)).toBe("[REDACTED:aws-key]");
    expect(redactKnownSecrets(FAKE_GOOGLE)).toBe("[REDACTED:google-api-key]");
    expect(redactKnownSecrets(FAKE_STRIPE_SK)).toBe("[REDACTED:stripe-key]");
    expect(redactKnownSecrets(FAKE_STRIPE_RK)).toBe("[REDACTED:stripe-key]");
    expect(redactKnownSecrets(FAKE_GITLAB)).toBe("[REDACTED:gitlab-token]");
    expect(redactKnownSecrets(FAKE_NPM)).toBe("[REDACTED:npm-token]");
  });

  it("redacts full, encrypted, JSON-escaped, and truncated PEM private keys", () => {
    expect(redactKnownSecrets(`key:\n${FAKE_PEM_FULL}\ndone`)).toBe(
      "key:\n[REDACTED:private-key]\ndone",
    );
    expect(redactKnownSecrets(FAKE_PEM_ENCRYPTED)).toBe("[REDACTED:private-key]");
    expect(redactKnownSecrets(JSON.stringify({ key: FAKE_PEM_FULL }))).toBe(
      JSON.stringify({ key: "[REDACTED:private-key]" }),
    );
    expect(redactKnownSecrets(`truncated: ${FAKE_PEM_TRUNCATED}`)).toBe(
      "truncated: [REDACTED:private-key]",
    );
    expect(hasKnownSecret(FAKE_PEM_FULL)).toBe(true);
    expect(hasKnownSecret(FAKE_PEM_TRUNCATED)).toBe(true);
    expect(redactKnownSecrets("-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----")).toBe(
      "-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----",
    );
  });

  it("redacts a private key with no END line to the end of the text", () => {
    const cut = FAKE_PEM_FULL.slice(0, FAKE_PEM_FULL.indexOf("-----END"));
    expect(redactKnownSecrets(`key:\n${cut}`)).toBe("key:\n[REDACTED:private-key]");
    expect(redactKnownSecrets(`key: ${cut}(cut here) and more`)).toBe(
      "key: [REDACTED:private-key]",
    );
    expect(redactKnownSecrets(`${cut}\n-----BEGIN CERTIFICATE-----\nABC`)).toBe(
      "[REDACTED:private-key]",
    );
    expect(redactKnownSecrets(`${FAKE_PEM_FULL}\nmid\n${cut}`)).toBe(
      "[REDACTED:private-key]\nmid\n[REDACTED:private-key]",
    );
  });

  it("redacts a PGP private key block whose armour headers hold parentheses", () => {
    const block = [
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "Version: GnuPG v2.0.22 (MingW32)",
      "Comment: Example <tool@example.test> (https://example.test/?a=1&b=2)",
      "",
      "lQOYBFakeKeyMaterial0123456789abcdef+/==",
      "=AbCd",
      "-----END PGP PRIVATE KEY BLOCK-----",
    ].join("\n");
    expect(redactKnownSecrets(`a\n${block}\nb`)).toBe("a\n[REDACTED:private-key]\nb");
    expect(redactKnownSecrets(JSON.stringify({ block, next: 1 }))).toBe(
      JSON.stringify({ block: "[REDACTED:private-key]", next: 1 }),
    );
  });

  it("handles many BEGIN lines with no END line in one pass", () => {
    expect(redactKnownSecrets(`${FAKE_PEM_TRUNCATED}\n`.repeat(20_000))).toBe(
      "[REDACTED:private-key]",
    );
  });

  it("redacts a token that follows an escaped line break in serialised text", () => {
    for (const [tok, label] of [
      [FAKE_CFUT, "cf-token"],
      [FAKE_ANTHROPIC, "anthropic-key"],
      [FAKE_OPENAI, "api-key"],
      [FAKE_GITHUB, "github-token"],
      [FAKE_GITHUB_PAT, "github-token"],
      [FAKE_SLACK, "slack-token"],
      [FAKE_AWS, "aws-key"],
      [FAKE_AWS_STS, "aws-key"],
      [FAKE_GOOGLE, "google-api-key"],
      [FAKE_STRIPE_SK, "stripe-key"],
      [FAKE_GITLAB, "gitlab-token"],
      [FAKE_NPM, "npm-token"],
    ] as const) {
      for (const esc of ["\\n", "\\r\\n", "\\t", "\\\\n"]) {
        expect(redactKnownSecrets(`line${esc}${tok}`)).toBe(`line${esc}[REDACTED:${label}]`);
      }
      expect(redactKnownSecrets(`line${tok}`)).toBe(`line${tok}`);
    }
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

  it("matches every built-in token prefix and JSON ASCII unicode escapes in fast pre-checks", () => {
    for (const tok of [
      FAKE_CFUT,
      FAKE_ANTHROPIC,
      FAKE_OPENAI,
      FAKE_GITHUB,
      FAKE_GITHUB_PAT,
      FAKE_SLACK,
      FAKE_AWS,
      FAKE_AWS_STS,
      FAKE_GOOGLE,
      FAKE_STRIPE_SK,
      FAKE_STRIPE_RK,
      FAKE_GITLAB,
      FAKE_NPM,
      FAKE_PEM_FULL,
    ]) {
      expect(BUILTIN_SECRET_PREFIX_RE.test(tok)).toBe(true);
      expect(mayContainBuiltinSecretInJson(JSON.stringify({ tok }))).toBe(true);
    }
    expect(mayContainBuiltinSecretInJson('{"tok":"gh\\u0070_abc"}')).toBe(true);
    expect(mayContainBuiltinSecretInJson('{"name":"caf\\u00e9"}')).toBe(false);
    expect(mayContainBuiltinSecretInJson('{"plain":"hello"}')).toBe(false);
  });

  it("redactKnownSecretsDeep redacts nested structures, keys, cycles, and __proto__ safely", () => {
    const cyclic: Record<string, unknown> = {
      a: [FAKE_GITHUB, { [FAKE_STRIPE_SK]: FAKE_GITLAB }],
      err: new Error(`leaked ${FAKE_NPM}`),
      url: new URL(`https://example.test/?k=${FAKE_AWS_STS}`),
      map: new Map([[FAKE_GOOGLE, FAKE_AWS_STS]]),
      set: new Set([FAKE_STRIPE_RK]),
    };
    cyclic.self = cyclic;
    const out = redactKnownSecretsDeep(cyclic);
    expect(out.self).toBe(out);
    expect(out.a).toEqual([
      "[REDACTED:github-token]",
      { "[REDACTED:stripe-key]": "[REDACTED:gitlab-token]" },
    ]);
    expect((out.err as Error).message).toBe("leaked [REDACTED:npm-token]");
    expect(out.url).toBe("https://example.test/?k=[REDACTED:aws-key]");
    expect([...(out.map as Map<unknown, unknown>).entries()]).toEqual([
      ["[REDACTED:google-api-key]", "[REDACTED:aws-key]"],
    ]);
    expect([...(out.set as Set<unknown>).values()]).toEqual(["[REDACTED:stripe-key]"]);

    const protoObj = Object.defineProperty({ ok: FAKE_GITHUB }, "__proto__", {
      value: FAKE_NPM,
      enumerable: true,
    });
    const outProto = redactKnownSecretsDeep(protoObj);
    expect(Object.getOwnPropertyDescriptor(outProto, "__proto__")?.value).toBe(
      "[REDACTED:npm-token]",
    );
    expect(({} as Record<string, unknown>).ok).toBeUndefined();
  });
});
