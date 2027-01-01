import { describe, it, expect } from "vitest";
import { SecretRegistry, composeUrlAndSecretsInText } from "./secrets.js";
import { sanitizeUrlsInText } from "./url-sanitizer.js";

describe("SecretRegistry — register flow", () => {
  it("rejects lowercase / mixed-case / whitespace-bearing names", () => {
    const r = new SecretRegistry();
    expect(() => r.register({ name: "password", value: "v" })).toThrow(/must match/);
    expect(() => r.register({ name: "Password", value: "v" })).toThrow(/must match/);
    expect(() => r.register({ name: "MY PASS", value: "v" })).toThrow(/must match/);
    expect(() => r.register({ name: "<PWD>", value: "v" })).toThrow(/must match/);
  });

  it("rejects an empty value (would mask everything)", () => {
    const r = new SecretRegistry();
    expect(() => r.register({ name: "X", value: "" })).toThrow(/non-empty/);
  });

  it("enforces a capacity cap", () => {
    const r = new SecretRegistry(2);
    r.register({ name: "A", value: "a" });
    r.register({ name: "B", value: "b" });
    expect(() => r.register({ name: "C", value: "c" })).toThrow(/capacity/);
    // replacing an existing name is allowed
    r.register({ name: "A", value: "aa" });
    expect(r.size()).toBe(2);
  });
});

describe("SecretRegistry.materialize — dispatch-side substitution", () => {
  it("substitutes <NAME> with the real value at dispatch", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const m = r.materialize("<PASSWORD>", "https://app.example.com/login");
    expect(m.ok).toBe(true);
    expect(m.materialised).toBe(true);
    expect(m.value).toBe("hunter2");
    expect(m.alias).toBe("PASSWORD");
  });

  it("passes plain strings through unchanged", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const m = r.materialize("typed by hand", "https://app.example.com/");
    expect(m.ok).toBe(true);
    expect(m.materialised).toBe(false);
    expect(m.value).toBe("typed by hand");
    expect(m.alias).toBeUndefined();
  });

  it("does NOT match angle-bracket text that isn't a registered alias", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    // partial-match shapes that should NOT trigger:
    expect(r.materialize("<PASSWORD", "u").materialised).toBe(false);
    expect(r.materialize("PASSWORD>", "u").materialised).toBe(false);
    expect(r.materialize("hello <PASSWORD> world", "u").materialised).toBe(false);
    expect(r.materialize("<password>", "u").materialised).toBe(false); // lowercase
  });

  it("returns ok:false when the alias isn't registered", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const m = r.materialize("<OTP>", "u");
    expect(m.ok).toBe(false);
    expect(m.error).toMatch(/no secret named "OTP"/);
  });

  it("refuses materialisation when scope doesn't match the page URL", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "tok-xyz", scope: "app.example.com" });
    const ok = r.materialize("<TOKEN>", "https://app.example.com/dashboard");
    expect(ok.ok).toBe(true);
    expect(ok.value).toBe("tok-xyz");
    const refused = r.materialize("<TOKEN>", "https://other.example/");
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/scoped to "https:\/\/app.example.com"/);
    expect(refused.value).toBe("<TOKEN>");
  });

  it("matches the scope as an origin, never as a substring of the URL", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "tok-xyz", scope: "app.example.com" });
    for (const url of [
      "https://evil.test/?app.example.com",
      "https://evil.test/app.example.com/login",
      "https://app.example.com.evil.test/",
      "https://evil.test/#https://app.example.com",
      "https://app.example.com@evil.test/",
      "about:blank",
      "about:srcdoc",
      "data:text/html,app.example.com",
      "not a url",
    ]) {
      const m = r.materialize("<TOKEN>", url);
      expect(m.ok, url).toBe(false);
      expect(m.materialised, url).toBe(false);
    }
    expect(r.materialize("<TOKEN>", "https://APP.example.com/x?y=1").ok).toBe(true);
    expect(r.materialize("<TOKEN>", "https://app.example.com:443/").ok).toBe(true);
  });

  it("compares scheme and port", () => {
    const r = new SecretRegistry();
    r.register({ name: "BARE", value: "v-bare", scope: "app.example.com" });
    r.register({ name: "DEV", value: "v-dev", scope: "http://localhost:3000" });
    expect(r.materialize("<BARE>", "http://app.example.com/").ok).toBe(false);
    expect(r.materialize("<BARE>", "https://app.example.com:8443/").ok).toBe(false);
    expect(r.materialize("<DEV>", "http://localhost:3000/login").ok).toBe(true);
    expect(r.materialize("<DEV>", "https://localhost:3000/login").ok).toBe(false);
    expect(r.materialize("<DEV>", "http://localhost:3001/login").ok).toBe(false);
    expect(r.materialize("<DEV>", "http://localhost/login").ok).toBe(false);
  });

  it("accepts a list of origins and matches any one of them exactly", () => {
    const r = new SecretRegistry();
    r.register({
      name: "SSO",
      value: "v-sso",
      scope: ["https://app.example.com", "https://sso.example.com/"],
    });
    expect(r.scopeOrigins("SSO")).toEqual(["https://app.example.com", "https://sso.example.com"]);
    expect(r.materialize("<SSO>", "https://sso.example.com/auth").ok).toBe(true);
    expect(r.materialize("<SSO>", "https://app.example.com/").ok).toBe(true);
    expect(r.materialize("<SSO>", "https://example.com/").ok).toBe(false);
  });

  it("rejects a scope that is not an origin at registration", () => {
    const r = new SecretRegistry();
    for (const scope of [
      "https://app.example.com/login",
      "https://app.example.com/?x=1",
      "https://user@app.example.com",
      "*.example.com",
      "app.example.com/login",
      "",
    ]) {
      expect(() => r.register({ name: "X", value: "v", scope }), scope).toThrow(/scope/);
    }
    expect(() => r.register({ name: "X", value: "v", scope: [] })).toThrow(/empty/);
    expect(r.size()).toBe(0);
  });

  it("only asks callers to resolve the receiving frame for a scoped alias", () => {
    const r = new SecretRegistry();
    r.register({ name: "OPEN", value: "v-open" });
    r.register({ name: "SCOPED", value: "v-scoped", scope: "app.example.com" });
    expect(r.needsScopeCheck("<OPEN>")).toBe(false);
    expect(r.needsScopeCheck("<SCOPED>")).toBe(true);
    expect(r.needsScopeCheck("plain text")).toBe(false);
    expect(r.needsScopeCheck("<MISSING>")).toBe(false);
    // Re-registering without a scope drops the old one.
    r.register({ name: "SCOPED", value: "v-scoped" });
    expect(r.needsScopeCheck("<SCOPED>")).toBe(false);
    expect(r.scopeOrigins("SCOPED")).toBeNull();
  });

  it("matches a native app scope against the app:// target url", () => {
    const r = new SecretRegistry();
    r.register({ name: "PIN", value: "4321", scope: "app://com.acme.app" });
    expect(r.materialize("<PIN>", "app://com.acme.app/CheckoutActivity").ok).toBe(true);
    expect(r.materialize("<PIN>", "app://com.acme.app.evil/Main").ok).toBe(false);
    expect(r.materialize("<PIN>", "https://com.acme.app/").ok).toBe(false);
  });
});

describe("SecretRegistry.applyMaskInText — egress masking", () => {
  it("substitutes every occurrence of the real value with <NAME>", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    expect(r.applyMaskInText("typed hunter2 into the field; got hunter2 back")).toBe(
      "typed <PASSWORD> into the field; got <PASSWORD> back",
    );
  });

  it("is idempotent — re-masking is a no-op (the mask never contains a secret)", () => {
    const r = new SecretRegistry();
    r.register({ name: "X", value: "secret" });
    const once = r.applyMaskInText("got secret value");
    const twice = r.applyMaskInText(once);
    expect(twice).toBe(once);
  });

  it("masks longer values before shorter ones (no partial leak)", () => {
    const r = new SecretRegistry();
    r.register({ name: "SHORT", value: "abc" });
    r.register({ name: "LONG", value: "abc12345" });
    // LONG is a superstring of SHORT — masking SHORT first would corrupt LONG.
    expect(r.applyMaskInText("value=abc12345")).toBe("value=<LONG>");
    expect(r.applyMaskInText("value=abc")).toBe("value=<SHORT>");
  });

  it("handles regex-metachar values via literal split/join", () => {
    const r = new SecretRegistry();
    r.register({ name: "PATTERN", value: "a+b.c*d" });
    expect(r.applyMaskInText("payload=a+b.c*d end")).toBe("payload=<PATTERN> end");
  });
});

describe("SecretRegistry.applyMaskInText — encoded forms", () => {
  const VALUE = "p@ss word/+é!";
  const reg = (): SecretRegistry => {
    const r = new SecretRegistry();
    r.register({ name: "PW", value: VALUE });
    return r;
  };

  it("masks the value percent-encoded in a URL query", () => {
    const url = `https://app.test/login?user=alice&pw=${encodeURIComponent(VALUE)}&x=1`;
    expect(reg().applyMaskInText(url)).toBe("https://app.test/login?user=alice&pw=<PW>&x=1");
  });

  it("masks the value form-encoded in a request body", () => {
    const body = new URLSearchParams({ user: "alice", pw: VALUE }).toString();
    expect(body).toContain("+word"); // the space became `+`
    expect(reg().applyMaskInText(body)).toBe("user=alice&pw=<PW>");
  });

  it("masks the value's own base64 and base64url, padded or not", () => {
    const b64 = Buffer.from(VALUE, "utf8").toString("base64");
    const b64url = Buffer.from(VALUE, "utf8").toString("base64url");
    const r = reg();
    expect(r.applyMaskInText(`token=${b64};`)).toBe("token=<PW>;");
    expect(r.applyMaskInText(`token=${b64url};`)).toBe("token=<PW>;");
    expect(r.applyMaskInText(`token=${b64.replace(/=+$/, "")};`)).toBe("token=<PW>;");
  });

  it("does not reach a base64 of a larger string such as Basic credentials", () => {
    // `bob:` is 4 bytes, so the value's base64 starts off a 3-byte boundary.
    const basic = Buffer.from(`bob:${VALUE}`, "utf8").toString("base64");
    expect(reg().applyMaskInText(`Authorization: Basic ${basic}`)).toBe(
      `Authorization: Basic ${basic}`,
    );
  });

  it("masks the tail of a larger base64 when the prefix is a multiple of 3 bytes", () => {
    // `alice:` is 6 bytes, so the value's base64 lands on the same boundary.
    const basic = Buffer.from(`alice:${VALUE}`, "utf8").toString("base64");
    expect(reg().applyMaskInText(`Authorization: Basic ${basic}`)).toContain("<PW>");
  });

  it("matches only the value itself for values shorter than six characters", () => {
    const r = new SecretRegistry();
    r.register({ name: "PIN", value: "a b!" });
    expect(r.applyMaskInText("pin=a%20b!")).toBe("pin=a%20b!");
    expect(r.applyMaskInText(`pin=${Buffer.from("a b!").toString("base64")}`)).not.toContain(
      "<PIN>",
    );
    expect(r.applyMaskInText("pin=a b!")).toBe("pin=<PIN>");
  });

  it("is idempotent across every form", () => {
    const r = reg();
    const text = [
      VALUE,
      encodeURIComponent(VALUE),
      new URLSearchParams({ pw: VALUE }).toString(),
      Buffer.from(VALUE, "utf8").toString("base64"),
    ].join(" | ");
    const once = r.applyMaskInText(text);
    expect(once).not.toMatch(/word|cEBz/);
    expect(r.applyMaskInText(once)).toBe(once);
    expect(r.applyMaskInResultText(once)).toBe(once);
  });

  it("masks an encoded form inside a JSON tool result and keeps it valid", () => {
    const text = JSON.stringify({ url: `https://a.test/?pw=${encodeURIComponent(VALUE)}` });
    expect(JSON.parse(reg().applyMaskInResultText(text))).toEqual({
      url: "https://a.test/?pw=<PW>",
    });
  });

  it("picks up a value registered after the first mask", () => {
    const r = reg();
    expect(r.applyMaskInText("Zm9vYmFyYmF6")).toBe("Zm9vYmFyYmF6");
    r.register({ name: "OTHER", value: "foobarbaz" });
    expect(r.applyMaskInText("Zm9vYmFyYmF6")).toBe("<OTHER>");
  });
});

describe("SecretRegistry: a value re-escaped inside a string", () => {
  const reg = (value: string): SecretRegistry => {
    const r = new SecretRegistry();
    r.register({ name: "SEC", value });
    return r;
  };

  // [label, value, JSON-escaped renderings, HTML-escaped renderings]
  const CASES: Array<[string, string, string[], string[]]> = [
    [
      "a quote and a backslash",
      'pa"ss\\1x',
      ['pa\\"ss\\\\1x'],
      ["pa&quot;ss\\1x", "pa&#34;ss\\1x"],
    ],
    ["a slash", "ab/cd+ef==", ["ab\\/cd+ef=="], []],
    [
      "an ampersand",
      "tom&jerry",
      ["tom\\u0026jerry"],
      ["tom&amp;jerry", "tom&#38;jerry", "tom&#x26;jerry"],
    ],
    [
      "angle brackets",
      "x<y>z123",
      ["x\\u003cy\\u003ez123", "x\\u003Cy\\u003Ez123"],
      ["x&lt;y&gt;z123", "x&#60;y&#62;z123", "x&#x3c;y&#x3e;z123", "x&#x3C;y&#x3E;z123"],
    ],
    [
      "an apostrophe",
      "it's-a-key",
      ["it\\u0027s-a-key"],
      ["it&#39;s-a-key", "it&#x27;s-a-key", "it&#039;s-a-key", "it&apos;s-a-key"],
    ],
    [
      "a non-ASCII letter",
      "contraseña",
      ["contrase\\u00f1a", "contrase\\u00F1a"],
      ["contrase&#241;a", "contrase&#xf1;a", "contrase&#xF1;a"],
    ],
    [
      "a slash next to a non-ASCII letter",
      "niño/2024",
      ["niño\\/2024", "ni\\u00f1o\\/2024"],
      ["ni&#241;o/2024"],
    ],
    [
      "every HTML-sensitive character at once",
      "a&b\"c<d>e'f",
      ['a\\u0026b\\"c\\u003cd\\u003ee\\u0027f'],
      ["a&amp;b\"c&lt;d&gt;e'f", "a&amp;b&quot;c<d>e'f", "a&amp;b&quot;c&lt;d&gt;e&#39;f"],
    ],
  ];

  it.each(CASES)("%s: masked inside JSON that a string holds", (_label, value, jsonForms) => {
    const r = reg(value);
    for (const rendering of jsonForms) {
      // A response body that is itself JSON, as written by a server.
      const body = `{"key":"${rendering}","n":1}`;
      expect(r.applyMaskInText(body)).toBe('{"key":"<SEC>","n":1}');
      // The same body as one string leaf of a tool result.
      const result = JSON.stringify({ ok: true, body });
      expect(JSON.parse(r.applyMaskInResultText(result))).toEqual({
        ok: true,
        body: '{"key":"<SEC>","n":1}',
      });
      const pretty = JSON.stringify({ ok: true, body }, null, 2);
      expect(JSON.parse(r.applyMaskInResultText(pretty))).toEqual({
        ok: true,
        body: '{"key":"<SEC>","n":1}',
      });
    }
  });

  const HTML_CASES = CASES.filter(([, , , htmlForms]) => htmlForms.length > 0);
  it.each(HTML_CASES)("%s: masked inside an HTML snippet", (_label, value, _json, htmlForms) => {
    const r = reg(value);
    for (const rendering of htmlForms) {
      const html = `<input name="k" value="${rendering}"><p>${rendering}</p>`;
      expect(r.applyMaskInText(html)).toBe('<input name="k" value="<SEC>"><p><SEC></p>');
      const result = JSON.stringify({ ok: true, html });
      expect(JSON.parse(r.applyMaskInResultText(result))).toEqual({
        ok: true,
        html: '<input name="k" value="<SEC>"><p><SEC></p>',
      });
    }
  });

  it.each(CASES)("%s: the forms it already had still mask", (_label, value) => {
    const r = reg(value);
    const b64 = Buffer.from(value, "utf8").toString("base64");
    expect(r.applyMaskInText(`v=${value};`)).toBe("v=<SEC>;");
    expect(r.applyMaskInText(`v=${encodeURIComponent(value)};`)).toBe("v=<SEC>;");
    expect(r.applyMaskInText(`v=${b64};`)).toBe("v=<SEC>;");
    expect(JSON.parse(r.applyMaskInResultText(JSON.stringify({ v: value })))).toEqual({
      v: "<SEC>",
    });
  });

  it("masking an escaped form is idempotent", () => {
    const r = reg("tom&jerry");
    const once = r.applyMaskInText("<b>tom&amp;jerry</b> tom\\u0026jerry");
    expect(once).toBe("<b><SEC></b> <SEC>");
    expect(r.applyMaskInText(once)).toBe(once);
    expect(r.applyMaskInResultText(once)).toBe(once);
  });

  it("a value under six characters is masked as typed only", () => {
    const r = reg("a&b<c");
    expect(r.applyMaskInText("v=a&amp;b&lt;c")).toBe("v=a&amp;b&lt;c");
    expect(r.applyMaskInText("v=a\\u0026b\\u003cc")).toBe("v=a\\u0026b\\u003cc");
    expect(r.applyMaskInText("v=a&b<c")).toBe("v=<SEC>");
  });

  it("a value of letters and digits leaves escaped look-alikes of other text alone", () => {
    const r = reg("Abc123xyz");
    const text = "Tom &amp; Jerry \\u0026 co, see x\\/y";
    expect(r.applyMaskInText(text)).toBe(text);
    expect(r.applyMaskInResultText(JSON.stringify({ text }))).toBe(JSON.stringify({ text }));
  });

  it("two values, one inside the other, still mask longest first when escaped", () => {
    const r = new SecretRegistry();
    r.register({ name: "SHORT", value: "tom&jerry" });
    r.register({ name: "LONG", value: "tom&jerry&spike" });
    expect(r.applyMaskInText("a tom&amp;jerry&amp;spike b tom&amp;jerry c")).toBe(
      "a <LONG> b <SHORT> c",
    );
  });
});

describe("SecretRegistry.containsAnySecret — screenshot warning probe", () => {
  it("flags every registered name whose value appears in the text", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    r.register({ name: "OTP", value: "123456" });
    const probe = r.containsAnySecret("password is hunter2, otp 123456");
    expect(probe.hit).toBe(true);
    expect(probe.names.sort()).toEqual(["OTP", "PASSWORD"]);
  });
});

describe("SecretRegistry.applyMaskDeep — recursive object/array masking", () => {
  it("masks string leaves anywhere in the structure", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const input = {
      candidates: [
        { name: "got hunter2", testId: "pwd-input" },
        { name: "elsewhere", context: { rowText: "row with hunter2" } },
      ],
      total: 2,
    };
    const out = r.applyMaskDeep(input);
    expect(out.candidates[0]?.name).toBe("got <PASSWORD>");
    expect(out.candidates[1]?.context?.rowText).toBe("row with <PASSWORD>");
    expect(out.total).toBe(2); // non-string passes through
  });

  it("masks own __proto__ keys without mutating the output prototype", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const parsed = JSON.parse('{"__proto__":{"leak":"hunter2"},"ok":"hunter2"}') as Record<
      string,
      unknown
    >;
    const out = r.applyMaskDeep(parsed);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(out.ok).toBe("<PASSWORD>");
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("masks a leaf at depth 50 — no depth cap", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    let obj: unknown = { value: "the password is hunter2" };
    for (let i = 0; i < 50; i++) obj = { child: obj };
    const json = JSON.stringify(r.applyMaskDeep(obj));
    expect(json).not.toContain("hunter2");
    expect(json).toContain("the password is <PASSWORD>");
  });

  it("a cyclic graph terminates, masks every reachable leaf, and stays cyclic", () => {
    // The cycle-guard replaces the old depth cap. Before the fix this walk
    // bounced off `depth > 8` and returned the raw (unmasked) input node as
    // the tail of the copy — a silent partial leak, not a safe bound.
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const node: Record<string, unknown> = { secret: "value hunter2" };
    node.self = node;
    node.children = [{ also: "hunter2 here", parent: node }];

    const out = r.applyMaskDeep(node);

    expect(out.secret).toBe("value <PASSWORD>");
    // The back-edge points at the MASKED copy, not at the raw input.
    expect(out.self).toBe(out);
    expect(out).not.toBe(node);
    const child = (out.children as Record<string, unknown>[])[0]!;
    expect(child.also).toBe("<PASSWORD> here");
    expect(child.parent).toBe(out);
    // Walk 200 hops of the cycle: no unmasked value survives anywhere on it.
    let cur: Record<string, unknown> = out;
    for (let i = 0; i < 200; i++) {
      expect(cur.secret).toBe("value <PASSWORD>");
      cur = cur.self as Record<string, unknown>;
    }
    // The input is untouched — masking never mutates its argument.
    expect(node.secret).toBe("value hunter2");
  });

  it("collapses a shared (non-cyclic) sub-tree to one masked copy", () => {
    const r = new SecretRegistry();
    r.register({ name: "OTP", value: "987654" });
    const shared = { code: "otp 987654" };
    const out = r.applyMaskDeep({ a: shared, b: shared });
    expect(out.a.code).toBe("otp <OTP>");
    expect(out.b.code).toBe("otp <OTP>");
    expect(out.a).toBe(out.b);
  });

  it("masks an object key that holds a registered value", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "tok_abc123" });
    const out = r.applyMaskDeep({ byToken: { tok_abc123: 1, "x-tok_abc123": 2 }, other: 3 });
    expect(Object.keys(out.byToken)).toEqual(["<TOKEN>", "x-<TOKEN>"]);
    expect(JSON.stringify(out)).not.toContain("tok_abc123");
  });

  it("masks a number that carries an all-digit value of six or more digits", () => {
    const r = new SecretRegistry();
    r.register({ name: "PIN", value: "4815162342" });
    r.register({ name: "OTP", value: "987654" });
    const out = r.applyMaskDeep({ a: 4815162342, b: 19876540, c: [987654], d: 42 });
    expect(out).toEqual({ a: "<PIN>", b: "<OTP>", c: ["<OTP>"], d: 42 });
    expect(r.applyMaskDeep(987654)).toBe("<OTP>");
  });

  it("masks a number equal to a long registered value read as a number", () => {
    const r = new SecretRegistry();
    r.register({ name: "OTP", value: "012345" });
    r.register({ name: "AMOUNT", value: "1,234.56" });
    r.register({ name: "BIG", value: "9,007,199,254,740,993" });
    const input = { a: 12345, b: [1234.56], c: 12345n, d: 9007199254740993n };
    expect(r.applyMaskDeep(input)).toEqual({ a: "<OTP>", b: ["<AMOUNT>"], c: "<OTP>", d: "<BIG>" });
    const near = { a: 123456, b: 1234.5, c: 12346n, d: 9007199254740992n, e: -12345 };
    expect(r.applyMaskDeep(near)).toEqual(near);
  });

  it("leaves a number equal to a short registered value alone", () => {
    const r = new SecretRegistry();
    r.register({ name: "PRICE", value: "1.50" });
    r.register({ name: "PIN", value: "00042" });
    r.register({ name: "POWER", value: "1e100" });
    r.register({ name: "ZEROS", value: "000200" });
    const input = { a: 1.5, b: 42, c: 42n, d: 1e100, e: 200, f: 200n };
    expect(r.applyMaskDeep(input)).toEqual(input);
  });

  it("leaves numbers alone for short or non-digit values", () => {
    const r = new SecretRegistry();
    r.register({ name: "SHORT", value: "12345" });
    r.register({ name: "MIXED", value: "a123456" });
    const input = { a: 12345, b: 123456, c: 1123456 };
    expect(r.applyMaskDeep(input)).toEqual(input);
  });

  it("masks a JSON number of a final result for every registered form", () => {
    const r = new SecretRegistry();
    r.register({ name: "PIN", value: "4821" });
    r.register({ name: "OTP", value: "123456" });
    r.register({ name: "AMOUNT", value: "1234.56" });
    r.register({ name: "OFFSET", value: "-7.25" });
    const masked = r.applyMaskInResultText(
      '{"pin":4821,"inside":948210,"otp":123456,"amount":1234.56,"offset":-7.25,"status":200,"ratio":0.5}',
    );
    expect(JSON.parse(masked)).toEqual({
      pin: "<PIN>",
      inside: "<PIN>",
      otp: "<OTP>",
      amount: "<AMOUNT>",
      offset: "<OFFSET>",
      status: 200,
      ratio: 0.5,
    });
    expect(r.applyMaskInResultText(masked)).toBe(masked);
  });

  it.each([
    ["012345", "12345"],
    ["1.50", "1.5"],
    ["1,234.56", "1234.56"],
    ["+34600111222", "34600111222"],
    ["12345678901234567890", "12345678901234567000"],
    ["1,000,000,000,000,000,000,000", "1e+21"],
    ["1,000,000,000,000,000,000,000", "1000000000000000000000"],
  ])("masks %s where a result holds it as the number %s", (value, number) => {
    const r = new SecretRegistry();
    r.register({ name: "NUM", value });
    expect(JSON.parse(r.applyMaskInResultText(`{"n":${number},"other":7}`))).toEqual({
      n: "<NUM>",
      other: 7,
    });
  });

  it("matches a value read as a number only as the whole number", () => {
    const r = new SecretRegistry();
    r.register({ name: "PRICE", value: "1.50" });
    r.register({ name: "CODE", value: "0x1F" });
    const text = '{"a":21.5,"b":1.52,"c":31}';
    expect(JSON.parse(r.applyMaskInResultText(text))).toEqual({ a: 21.5, b: 1.52, c: 31 });
    // The replaced value stays masked, and both still match only as whole numbers.
    r.register({ name: "PRICE", value: "2.50" });
    expect(JSON.parse(r.applyMaskInResultText('{"a":1.5,"b":2.5,"c":21.5,"d":2.52}'))).toEqual({
      a: "<PRICE>",
      b: "<PRICE>",
      c: 21.5,
      d: 2.52,
    });
  });

  it("masks a JSON number by the digits the document wrote", () => {
    const r = new SecretRegistry();
    r.register({ name: "PRICE", value: "1.50" });
    r.register({ name: "LONG", value: "12345678901234567890" });
    expect(
      JSON.parse(r.applyMaskInResultText('{"price":1.50,"long":12345678901234567890,"n":3}')),
    ).toEqual({ price: "<PRICE>", long: "<LONG>", n: 3 });
  });

  it("bypasses the fast path for \\uXXXX escapes and scientific-notation numbers", () => {
    const r = new SecretRegistry();
    r.register({ name: "PW", value: "hunter2" });
    r.register({ name: "NUM", value: "1000000" });
    expect(JSON.parse(r.applyMaskInResultText('{"v":"\\u0068unter2"}'))).toEqual({ v: "<PW>" });
    expect(JSON.parse(r.applyMaskInResultText('{"n":1e+6}'))).toEqual({ n: "<NUM>" });
    expect(JSON.parse(r.applyMaskInResultText('{"a":1e6,"b":1E6,"c":1.0e6}'))).toEqual({
      a: "<NUM>",
      b: "<NUM>",
      c: "<NUM>",
    });
  });

  it("masks Buffer, Uint8Array, Error, URL, Map, Set, and bigint safely", () => {
    const r = new SecretRegistry();
    r.register({ name: "PW", value: "hunter2" });
    r.register({ name: "PIN", value: "987654" });
    const out = r.applyMaskDeep({
      buf: Buffer.from("token=hunter2"),
      bytes: new Uint8Array(Buffer.from("pw=hunter2")),
      err: new Error("failed for hunter2", { cause: { pw: "hunter2" } }),
      url: new URL("https://example.com/?p=hunter2"),
      map: new Map([["hunter2", "val hunter2"]]),
      set: new Set(["hunter2"]),
      big: 987654123n,
    });
    expect(Buffer.isBuffer(out.buf)).toBe(true);
    expect(out.buf.toString("utf8")).toBe("token=<PW>");
    expect(out.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(out.bytes).toString("utf8")).toBe("pw=<PW>");
    expect(out.err.message).toBe("failed for <PW>");
    expect((out.err.cause as { pw: string }).pw).toBe("<PW>");
    expect(String(out.url)).not.toContain("hunter2");
    expect([...out.map.entries()]).toEqual([["<PW>", "val <PW>"]]);
    expect([...out.set.values()]).toEqual(["<PW>"]);
    expect(out.big).toBe("<PIN>");
  });

  it("caps encoded-form expansion above 64 KiB while still masking the raw literal", () => {
    const r = new SecretRegistry();
    const huge = "x".repeat(70_000) + "&secret";
    r.register({ name: "HUGE", value: huge });
    expect(r.applyMaskInText(`val=${huge}`)).toBe("val=<HUGE>");
    expect(r.maskSlack()).toBe(huge.length - 1);
  });

  it("masks JSON-escaped secrets above 64 KiB in result text", () => {
    const r = new SecretRegistry();
    const huge = "x".repeat(70_000) + '\n"secret\\';
    r.register({ name: "HUGE", value: huge });
    const masked = r.applyMaskInResultText(JSON.stringify({ v: huge }));
    expect(JSON.parse(masked)).toEqual({ v: "<HUGE>" });
  });

  it("bypasses the fast path for \\/-escaped short, partial, and >64 KiB secrets", () => {
    const r = new SecretRegistry();
    const short = "a/b/c";
    const partial = "abc</def/ghi";
    const huge = "x".repeat(70_000) + "/secret";
    r.register({ name: "SHORT", value: short });
    r.register({ name: "PARTIAL", value: partial });
    r.register({ name: "HUGE", value: huge });
    expect(JSON.parse(r.applyMaskInResultText('{"v":"a\\/b\\/c"}'))).toEqual({ v: "<SHORT>" });
    expect(JSON.parse(r.applyMaskInResultText('{"v":"abc<\\/def/ghi"}'))).toEqual({
      v: "<PARTIAL>",
    });
    const hugeJson = JSON.stringify({ v: huge }).replaceAll("/", "\\/");
    expect(JSON.parse(r.applyMaskInResultText(hugeJson))).toEqual({ v: "<HUGE>" });
  });
});

describe("composeUrlAndSecretsInText — sanitiser composition (URL + secrets)", () => {
  it("applies the URL sanitiser first, then the secrets layer", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "raw-token-12345" });
    const input = `connected to https://api.example.com/x?key=raw-token-12345 and stored raw-token-12345 locally`;
    const out = composeUrlAndSecretsInText(input, sanitizeUrlsInText, r);
    // The URL's query was redacted by the URL sanitiser (?…); the LITERAL
    // value that landed outside the URL is masked by the secrets layer.
    expect(out).toBe("connected to https://api.example.com/x?… and stored <TOKEN> locally");
  });

  it("falls back to URL-sanitisation-only when no registry is given", () => {
    const input = `goto https://api.example.com/x?token=raw-token-12345`;
    expect(composeUrlAndSecretsInText(input, sanitizeUrlsInText, null)).toBe(
      "goto https://api.example.com/x?…",
    );
  });
});

describe("SecretRegistry.maskSlack", () => {
  it("is 0 when nothing is registered", () => {
    expect(new SecretRegistry().maskSlack()).toBe(0);
  });

  it("tracks the longest form, which can be longer than the value", () => {
    const r = new SecretRegistry();
    r.register({ name: "SHORT", value: "abc" });
    expect(r.maskSlack()).toBe(2);
    // An HTML-escaped form of `a&b<c>d` is longer than the value itself.
    r.register({ name: "MARKUP", value: "a&b<c>d" });
    expect(r.maskSlack()).toBeGreaterThan("a&b<c>d".length - 1);
  });

  it("follows a re-registration, still covering the replaced value", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "x".repeat(4) });
    r.register({ name: "TOKEN", value: "y".repeat(10) });
    const long = r.maskSlack();
    expect(long).toBeGreaterThanOrEqual(9);
    r.register({ name: "TOKEN", value: "z".repeat(4) });
    expect(r.maskSlack()).toBe(long);
  });
});

describe("SecretRegistry: replaced values", () => {
  it("keeps masking a value after its name is registered again", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "first-value-1234" });
    r.register({ name: "TOKEN", value: "second-value-5678" });
    expect(r.applyMaskInText("first-value-1234 second-value-5678")).toBe("<TOKEN> <TOKEN>");
    expect(r.materialize("<TOKEN>", "https://a.example")).toMatchObject({
      value: "second-value-5678",
    });
  });

  it("keeps masking a replaced value a result holds as a number", () => {
    const r = new SecretRegistry();
    r.register({ name: "PIN", value: "1,234.50" });
    expect(JSON.parse(r.applyMaskInResultText('{"n":1234.5}'))).toEqual({ n: "<PIN>" });
    r.register({ name: "PIN", value: "9,876.50" });
    expect(JSON.parse(r.applyMaskInResultText('{"a":1234.5,"b":9876.5,"c":7}'))).toEqual({
      a: "<PIN>",
      b: "<PIN>",
      c: 7,
    });
  });

  it("refuses a replacement once the list is full, and drops no mask", () => {
    const r = new SecretRegistry(2);
    for (const value of ["value-a", "value-b", "value-c"]) r.register({ name: "OTP", value });
    r.register({ name: "OTP", value: "value-c" });
    let message = "";
    try {
      r.register({ name: "OTP", value: "value-d" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/replaced values/);
    expect(message).not.toMatch(/value-[a-d]/);
    expect(r.applyMaskInText("value-a value-b value-c")).toBe("<OTP> <OTP> <OTP>");
    // Going back to a kept value needs no extra slot.
    r.register({ name: "OTP", value: "value-a" });
    expect(r.applyMaskInText("value-a value-b value-c")).toBe("<OTP> <OTP> <OTP>");
  });
});
