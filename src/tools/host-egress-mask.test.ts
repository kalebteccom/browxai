// Tool output masks registered secrets: the `register` wrapper runs every
// result through one masking pass. Exercised through the real `buildHost`
// wrapper with stub dependencies, so no browser and no keystone.

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { buildHost, type HostDeps } from "./host-build.js";
import {
  installLogMask,
  maskLogText,
  maskedToolError,
  maskToolResponse,
  activeSecretRegistries,
  TOOL_ERROR_MASK_FAILED,
} from "./host-egress-mask.js";
import type { ToolResponse } from "./host.js";
import { SecretRegistry } from "../util/secrets.js";
import { clearLogMasks, log } from "../util/logging.js";

type Handler = (args: unknown) => Promise<ToolResponse>;

function hostWith(opts: { secretsOn: boolean; sessions: Array<{ secrets: SecretRegistry }> }): {
  register: (name: string, result: ToolResponse) => void;
  registerSchema: (name: string, inputSchema: z.ZodRawShape, result: ToolResponse) => void;
  registerThrowing: (name: string, err: Error) => void;
  call: (name: string, args?: unknown) => Promise<ToolResponse>;
  callOnWire: (name: string, args?: unknown) => Promise<ToolResponse & { isError?: boolean }>;
} {
  const toolHandlers: Record<string, Handler> = {};
  const wire: Record<string, Handler> = {};
  const host = buildHost({
    server: {
      registerTool: (name: string, _def: unknown, cb: Handler) => {
        wire[name] = cb;
      },
    },
    toolHandlers,
    registry: { list: () => opts.sessions, peek: () => undefined },
    config: { testAttributes: [] },
    caps: { enabled: new Set(opts.secretsOn ? ["read", "secrets"] : ["read"]) },
    confirmHooks: new Set(),
    diagnostics: { enabled: false },
    pluginRecords: () => [],
  } as unknown as HostDeps);
  return {
    register: (name, result) =>
      host.register(name, { description: "wrapper probe" }, () => Promise.resolve(result)),
    registerSchema: (name, inputSchema, result) =>
      host.register(name, { description: "schema probe", inputSchema }, () =>
        Promise.resolve(result),
      ),
    registerThrowing: (name, err) =>
      host.register(name, { description: "wrapper probe" }, () => Promise.reject(err)),
    call: (name, args = {}) => toolHandlers[name]!(args),
    callOnWire: (name, args = {}) => wire[name]!(args),
  };
}

const text = (body: unknown): ToolResponse => ({
  content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
});

describe("register wrapper — tool output masks registered secrets", () => {
  it("masks a registered value in a tool that never called the egress sanitiser", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const h = hostWith({ secretsOn: true, sessions: [{ secrets }] });
    h.register("probe_plain", text({ ok: true, data: { field: "hunter2", n: 1 } }));
    const res = await h.call("probe_plain");
    const item = res.content[0] as { type: "text"; text: string };
    expect(item.text).not.toContain("hunter2");
    expect(JSON.parse(item.text)).toEqual({ ok: true, data: { field: "<PASSWORD>", n: 1 } });
    // Same layout as the handler produced (two-space indent).
    expect(item.text.startsWith("{\n  ")).toBe(true);
  });

  it("masks with every open session's registry", async () => {
    const a = new SecretRegistry();
    a.register({ name: "A_TOKEN", value: "tok-a-111" });
    const b = new SecretRegistry();
    b.register({ name: "B_TOKEN", value: "tok-b-222" });
    const h = hostWith({ secretsOn: true, sessions: [{ secrets: a }, { secrets: b }] });
    h.register("probe_two", text({ seen: ["tok-a-111", "tok-b-222"] }));
    const body = JSON.parse(((await h.call("probe_two")).content[0] as { text: string }).text);
    expect(body.seen).toEqual(["<A_TOKEN>", "<B_TOKEN>"]);
  });

  it("leaves results alone when the secrets capability is off", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const h = hostWith({ secretsOn: false, sessions: [{ secrets }] });
    const result = text({ field: "hunter2" });
    h.register("probe_off", result);
    expect(await h.call("probe_off")).toBe(result);
  });

  it("masks the error text of a handler that throws", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const h = hostWith({ secretsOn: true, sessions: [{ secrets }] });
    h.registerThrowing("probe_throws", new Error("login failed for hunter2 at step 2"));
    const res = await h.callOnWire("probe_throws");
    expect(res.isError).toBe(true);
    expect(res.content).toEqual([{ type: "text", text: "login failed for <PASSWORD> at step 2" }]);
    // Composing tools still see the rejection from the in-process handler.
    await expect(h.call("probe_throws")).rejects.toThrow(/login failed/);
  });

  it("returns the same result on the wire as in process", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const h = hostWith({ secretsOn: true, sessions: [{ secrets }] });
    h.register("probe_wire", text({ field: "hunter2" }));
    expect(await h.callOnWire("probe_wire")).toEqual(await h.call("probe_wire"));
  });

  it("returns an already-masked result as the same object", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const h = hostWith({ secretsOn: true, sessions: [{ secrets }] });
    const result = text({ field: "<PASSWORD>" });
    h.register("probe_masked", result);
    expect(await h.call("probe_masked")).toBe(result);
  });

  it("masks secrets in parseToolArgs error responses on the early !input.ok return", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const h = hostWith({ secretsOn: true, sessions: [{ secrets }] });
    h.registerSchema("probe_bad_args", { token: z.string() }, text({ ok: true }));
    const evil: Record<string, unknown> = {};
    Object.defineProperty(evil, "token", {
      enumerable: true,
      get() {
        throw new Error("rejected secret hunter2");
      },
    });
    const inProc = await h.call("probe_bad_args", evil);
    const onWire = await h.callOnWire("probe_bad_args", evil);
    for (const res of [inProc, onWire]) {
      const body = JSON.parse((res.content[0] as { text: string }).text) as {
        ok: boolean;
        error: string;
      };
      expect(body.ok).toBe(false);
      expect(body.error).not.toContain("hunter2");
      expect(body.error).toContain("<PASSWORD>");
    }
  });
});

describe("maskToolResponse", () => {
  const reg = (): SecretRegistry => {
    const r = new SecretRegistry();
    r.register({ name: "PW", value: 'pa"ss\\word' });
    r.register({ name: "PIN", value: "48151623" });
    return r;
  };

  it("masks a JSON-encoded value, an object key and a number, keeping the JSON valid", () => {
    const res = text({ value: 'pa"ss\\word', pa: { 'pa"ss\\word': 1 }, pin: 48151623 });
    const out = maskToolResponse(res, [reg()]);
    const t = (out.content[0] as { text: string }).text;
    expect(t).not.toContain('pa\\"ss');
    expect(t).not.toContain("48151623");
    expect(JSON.parse(t)).toEqual({ value: "<PW>", pa: { "<PW>": 1 }, pin: "<PIN>" });
  });

  it("replaces a number holding a value as a whole, and leaves other numbers alone", () => {
    const out = maskToolResponse(
      text({ exact: 48151623, inside: 9481516230, other: 1623, neg: -48151623, s: "48151623" }),
      [reg()],
    );
    const body = JSON.parse((out.content[0] as { text: string }).text);
    // A masked number becomes the placeholder string; no surrounding digits remain.
    expect(body).toEqual({
      exact: "<PIN>",
      inside: "<PIN>",
      other: 1623,
      neg: "<PIN>",
      s: "<PIN>",
    });
    expect(typeof body.other).toBe("number");
  });

  it("masks plain text and keeps compact JSON compact", () => {
    const out = maskToolResponse(
      {
        content: [
          { type: "text", text: "typed 48151623 here" },
          { type: "text", text: JSON.stringify({ pin: "48151623" }) },
        ],
      },
      [reg()],
    );
    expect((out.content[0] as { text: string }).text).toBe("typed <PIN> here");
    expect((out.content[1] as { text: string }).text).toBe('{"pin":"<PIN>"}');
  });

  it("is idempotent and passes image items through", () => {
    const image = { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" };
    const res: ToolResponse = { content: [{ type: "text", text: "48151623" }, image] };
    const once = maskToolResponse(res, [reg()]);
    const twice = maskToolResponse(once, [reg()]);
    expect(twice).toBe(once);
    expect(once.content[1]).toBe(image);
  });

  it("only counts sessions that hold a value", () => {
    const empty = new SecretRegistry();
    const full = reg();
    expect(activeSecretRegistries(true, [{ secrets: empty }, { secrets: full }])).toEqual([full]);
    expect(activeSecretRegistries(false, [{ secrets: full }])).toEqual([]);
  });

  it("redacts unregistered built-in secrets in tool responses (including JSON \\u00 escapes) while keeping <NAME> first", () => {
    const fakeGh = ["ghp", "FakeGitHubToken0123456789abcdef"].join("_");
    const fakeStripe = ["sk", "live", "FakeStripeKey0123456789abcdefgh"].join("_");
    const r = new SecretRegistry();
    r.register({ name: "STRIPE", value: fakeStripe });
    const escapedGh = `gh\\u0070_${"FakeGitHubToken0123456789abcdef"}`;
    const res: ToolResponse = {
      content: [
        { type: "text", text: `{"a":"${fakeStripe}","b":"${escapedGh}","c":"\\n${fakeGh}"}` },
        { type: "text", text: `plain ${fakeGh}` },
      ],
    };
    const out = maskToolResponse(res, [r]);
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual({
      a: "<STRIPE>",
      b: "[REDACTED:github-token]",
      c: "\n[REDACTED:github-token]",
    });
    expect((out.content[1] as { text: string }).text).toBe("plain [REDACTED:github-token]");

    // Even with no registered session secrets, built-in patterns are redacted.
    const outNoReg = maskToolResponse(
      { content: [{ type: "text", text: `{"b":"${escapedGh}"}` }] },
      [],
    );
    expect(JSON.parse((outNoReg.content[0] as { text: string }).text)).toEqual({
      b: "[REDACTED:github-token]",
    });
  });
});

describe("the stderr log masks registered secrets", () => {
  let written: string[];

  /** A registry holding one value. Registered with the warning silenced, so
   *  the captured log starts empty. */
  const registryWith = (name: string, value: string): SecretRegistry => {
    const quiet = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const r = new SecretRegistry();
    r.register({ name, value });
    quiet.mockRestore();
    return r;
  };

  beforeEach(() => {
    written = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    clearLogMasks();
    vi.restoreAllMocks();
  });

  /** One server's session list, as `installLogMask` reads it. */
  const server = (sessions: Array<{ secrets: SecretRegistry }>) => ({ list: () => sessions });

  it("masks with every open session of the server", () => {
    const a = registryWith("PASSWORD", "hunter2");
    const b = registryWith("API_KEY", 'ab/cd"ef==');
    installLogMask(true, server([{ secrets: a }, { secrets: b }]));
    log.info("await_human (input): type hunter2 here", { key: 'ab/cd"ef==' });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain(
      'info browxai: await_human (input): type <PASSWORD> here {"key":"<API_KEY>"}\n',
    );
    expect(written[0]).not.toContain("hunter2");
  });

  it("covers a session opened after the mask was installed", () => {
    const sessions: Array<{ secrets: SecretRegistry }> = [];
    installLogMask(true, server(sessions));
    log.info("before hunter2");
    sessions.push({ secrets: registryWith("PASSWORD", "hunter2") });
    log.info("after hunter2");
    expect(written[0]).toContain("before hunter2");
    expect(written[1]).toContain("after <PASSWORD>");
  });

  it("writes entries as given when the secrets capability is off", () => {
    installLogMask(false, server([{ secrets: registryWith("PASSWORD", "hunter2") }]));
    log.info("plain hunter2");
    expect(written[0]).toContain("plain hunter2");
  });

  it("two servers in one process: each one's values stay masked", () => {
    const first = server([{ secrets: registryWith("PASSWORD", "hunter2") }]);
    const second = server([{ secrets: registryWith("PIN", "48151623") }]);
    installLogMask(true, first);
    installLogMask(true, second);
    log.info("pw hunter2 pin 48151623");
    expect(written[0]).toContain("pw <PASSWORD> pin <PIN>");
  });

  it("two servers: a second with secrets off does not unmask the first", () => {
    installLogMask(true, server([{ secrets: registryWith("PASSWORD", "hunter2") }]));
    installLogMask(false, server([{ secrets: registryWith("PIN", "48151623") }]));
    log.info("pw hunter2 pin 48151623");
    expect(written[0]).toContain("pw <PASSWORD> pin 48151623");
  });

  it("two servers: shutting one down removes only its own mask", () => {
    const removeFirst = installLogMask(
      true,
      server([{ secrets: registryWith("PASSWORD", "hunter2") }]),
    );
    const removeSecond = installLogMask(
      true,
      server([{ secrets: registryWith("PIN", "48151623") }]),
    );
    removeFirst();
    log.info("pw hunter2 pin 48151623");
    expect(written[0]).toContain("pw hunter2 pin <PIN>");
    removeSecond();
    log.info("pw hunter2 pin 48151623");
    expect(written[1]).toContain("pw hunter2 pin 48151623");
  });

  it("maskLogText masks with each registry and returns the text itself with none", () => {
    const a = registryWith("PASSWORD", "hunter2");
    const b = registryWith("PIN", "48151623");
    expect(maskLogText("pw hunter2 pin 48151623", [a, b])).toBe("pw <PASSWORD> pin <PIN>");
    expect(maskLogText("pw hunter2", [])).toBe("pw hunter2");
  });

  it("redacts URL credentials and query strings in maskLogText and log.info", () => {
    const raw = "https://user:pass@example.com/path?token=xyz";
    expect(maskLogText(`fetch ${raw}`, [])).toBe("fetch https://example.com/path?…");
    installLogMask(false, server([]));
    log.info("fetch failed", { url: raw });
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain("user:pass");
    expect(written[0]).not.toContain("token=xyz");
    expect(written[0]).toContain("https://example.com/path?…");
  });

  it("redacts built-in token patterns when unregistered and preserves <NAME> when registered", () => {
    const fakeAnthropic = ["sk", "ant", "a".repeat(24)].join("-");
    const fakeGh = ["ghp", "b".repeat(24)].join("_");
    expect(maskLogText(`keys ${fakeAnthropic} ${fakeGh}`, [])).toBe(
      "keys [REDACTED:anthropic-key] [REDACTED:github-token]",
    );
    const reg = registryWith("ANTHROPIC_KEY", fakeAnthropic);
    expect(maskLogText(`keys ${fakeAnthropic} ${fakeGh}`, [reg])).toBe(
      "keys <ANTHROPIC_KEY> [REDACTED:github-token]",
    );
    expect(maskLogText("entry", [reg])).toBe("entry");
    expect(maskLogText(`{"k":"${fakeAnthropic}","g":"${fakeGh}"}`, [reg])).toBe(
      '{"k":"<ANTHROPIC_KEY>","g":"[REDACTED:github-token]"}',
    );
  });

  it("masks short JSON-escaped registered secrets inside the logging.ts JSON tail", () => {
    const a = registryWith("PW", 'a"b');
    const b = registryWith("PATH_TOK", "p\\q");
    installLogMask(true, server([{ secrets: a }, { secrets: b }]));
    log.info("bad login", { pw: 'a"b', path: "p\\q" });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('info browxai: bad login {"pw":"<PW>","path":"<PATH_TOK>"}\n');
    expect(written[0]).not.toContain('a\\"b');
    expect(written[0]).not.toContain("p\\\\q");
  });

  it("masks whole JSON documents and arrays containing short JSON-escaped secrets", () => {
    const reg = registryWith("PW", 'a"b');
    expect(maskLogText(JSON.stringify({ pw: 'a"b' }), [reg])).toBe('{"pw":"<PW>"}');
    expect(maskLogText(JSON.stringify(['a"b']), [reg])).toBe('["<PW>"]');
  });

  it("parses the real JSON tail when nested braces or invalid prefixes appear", () => {
    const reg = registryWith("PW", 'a"b');
    expect(maskLogText('msg {"note":"x {y}","pw":"a\\"b"}', [reg])).toBe(
      'msg {"note":"x {y}","pw":"<PW>"}',
    );
    expect(maskLogText('msg {not json} {"pw":"a\\"b"}', [reg])).toBe(
      'msg {not json} {"pw":"<PW>"}',
    );
    expect(maskLogText('msg {"a":"x {"} {"pw":"a\\"b"}', [reg])).toBe(
      'msg {"a":"x {"} {"pw":"<PW>"}',
    );
  });

  it("keeps JSON tails valid when a URL precedes an escaped quote or uses escaped slashes", () => {
    const reg = registryWith("PW", 'a"b');
    const line = JSON.stringify({
      msg: 'see https://user:pass@example.com/a?k=v"quoted',
      pw: 'a"b',
    });
    const masked = maskLogText(`err ${line}`, [reg]);
    expect(masked).toBe('err {"msg":"see https://example.com/a?…\\"quoted","pw":"<PW>"}');
    expect(JSON.parse(masked.slice(4))).toEqual({
      msg: 'see https://example.com/a?…"quoted',
      pw: "<PW>",
    });

    const escapedUrl = 'err {"url":"https:\\/\\/user:pass@example.com\\/path?tok=1"}';
    expect(maskLogText(escapedUrl, [reg])).toBe('err {"url":"https://example.com/path?…"}');
  });

  it("redacts built-in tokens after JSON escapes in log.info fields with secrets off and on", () => {
    const fakeGh = ["ghp", "b".repeat(24)].join("_");
    const fakeAnthropic = ["sk", "ant", "a".repeat(24)].join("-");
    const fakeAws = `AKIA${"0123456789ABCDEF"}`;
    const other = registryWith("OTHER", "unrelated-secret");
    const cases: Array<[string, string, string]> = [
      [fakeGh, "[REDACTED:github-token]", "github-token"],
      [fakeAnthropic, "[REDACTED:anthropic-key]", "anthropic-key"],
      [fakeAws, "[REDACTED:aws-key]", "aws-key"],
    ];
    for (const secretsEnabled of [false, true]) {
      written = [];
      clearLogMasks();
      installLogMask(secretsEnabled, server(secretsEnabled ? [{ secrets: other }] : []));
      for (const [token, placeholder] of cases) {
        for (const sep of ["\n", "\r\n", "\t"]) {
          log.info("escaped", { tok: `${sep}${token}` });
          const line = written.at(-1)!;
          expect(line).not.toContain(token);
          expect(line).toContain(placeholder);
          const jsonPart = line.slice(line.indexOf(" {") + 1).trim();
          expect(JSON.parse(jsonPart)).toEqual({ tok: `${sep}${placeholder}` });
        }
      }
    }
    // Unicode escapes decoded before word-boundary checks: non-alphanumeric
    // (\u000a = "\n", \u0020 = " ") are redacted, while alphanumeric
    // (\u0041 = "A") preserves the `(?<![A-Za-z0-9])` boundary contract.
    for (const [token, placeholder] of cases) {
      for (const [esc, decoded] of [
        ["\\u000a", "\n"],
        ["\\u0020", " "],
      ] as const) {
        const raw = `escaped {"tok":"${esc}${token}"}`;
        const masked = maskLogText(raw, []);
        expect(masked).not.toContain(token);
        expect(JSON.parse(masked.slice(8))).toEqual({ tok: `${decoded}${placeholder}` });
        expect(maskLogText(masked, [])).toBe(masked);
      }
      const alphaRaw = `escaped {"tok":"\\u0041${token}"}`;
      expect(maskLogText(alphaRaw, [])).toBe(alphaRaw);
    }
  });

  it("keeps <NAME> alias for a registered built-in token preceded by \\n in log.info", () => {
    const fakeAnthropic = ["sk", "ant", "c".repeat(24)].join("-");
    const reg = registryWith("ANTHROPIC_KEY", fakeAnthropic);
    installLogMask(true, server([{ secrets: reg }]));
    log.info("auth", { tok: `\n${fakeAnthropic}` });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('info browxai: auth {"tok":"\\n<ANTHROPIC_KEY>"}\n');
    expect(written[0]).not.toContain(fakeAnthropic);
    expect(written[0]).not.toContain("[REDACTED:anthropic-key]");
  });

  it("finds and masks the real JSON tail past 12 ' {' markers in msg or nested in tail", () => {
    const reg = registryWith("PW", 'a"b');
    const fakeGh = ["ghp", "d".repeat(24)].join("_");
    const prefix = `msg${" {".repeat(12)}`;
    const tail = JSON.stringify({
      pw: 'a"b',
      url: "line1\nhttps://user:pass@example.com/a?t=1",
      tok: `\n${fakeGh}`,
    });
    const line = `${prefix} ${tail}`;
    const masked = maskLogText(line, [reg]);
    expect(masked).not.toContain('a\\"b');
    expect(masked).not.toContain("user:pass");
    expect(masked).not.toContain("t=1");
    expect(masked).not.toContain(fakeGh);
    const outTail = masked.slice(prefix.length + 1);
    expect(outTail.startsWith('{"')).toBe(true);
    expect(outTail.includes("\n")).toBe(false);
    expect(JSON.parse(outTail)).toEqual({
      pw: "<PW>",
      url: "line1\nhttps://example.com/a?…",
      tok: "\n[REDACTED:github-token]",
    });
    expect(maskLogText(masked, [reg])).toBe(masked);

    // Bounded LTR fallback when 12 " {" markers sit inside the JSON tail itself.
    const nestedTail = JSON.stringify({
      note: " {".repeat(12),
      pw: 'a"b',
      tok: `\n${fakeGh}`,
    });
    const nestedLine = `nested ${nestedTail}`;
    const nestedMasked = maskLogText(nestedLine, [reg]);
    expect(JSON.parse(nestedMasked.slice(7))).toEqual({
      note: " {".repeat(12),
      pw: "<PW>",
      tok: "\n[REDACTED:github-token]",
    });
    expect(maskLogText(nestedMasked, [reg])).toBe(nestedMasked);
  });

  it("sanitizes external JSON URLs with unicode-escaped slashes", () => {
    const lower = '{"url":"https:\\u002f\\u002fuser:pass@example.com/a?t=1"}';
    const upper = '{"url":"https:\\u002F\\u002Fuser:pass@example.com/a?t=1"}';
    expect(maskLogText(lower, [])).toBe('{"url":"https://example.com/a?…"}');
    expect(maskLogText(upper, [])).toBe('{"url":"https://example.com/a?…"}');
    expect(maskLogText(maskLogText(lower, []), [])).toBe('{"url":"https://example.com/a?…"}');
    expect(maskLogText(maskLogText(upper, []), [])).toBe('{"url":"https://example.com/a?…"}');
  });

  it("redacts JSON \\u00-escaped built-in prefixes and new built-in token families in maskLogText", () => {
    const escapedGh = `gh\\u0070_${"FakeGitHubToken0123456789abcdef"}`;
    const fakeSts = `ASIA${"IOSFODNN7EXAMPLE"}`;
    const fakeGoogle = `AIza${"SyFakeGoogleApiKey0123456789abcdefg"}`;
    const fakeStripe = `rk_live_${"FakeStripeRestrict0123456789abc"}`;
    const fakeGitlab = `glpat-${"FakeGitLabToken_0123456789"}`;
    const fakeNpm = `npm_${"FakeNpmToken0123456789abcdefghijklmn"}`;
    const fakePem = "-----BEGIN PRIVATE KEY-----\\nMIIEowIBAAKCAQEA\\n-----END PRIVATE KEY-----";

    const jsonLine = `log {"gh":"${escapedGh}","sts":"${fakeSts}","g":"${fakeGoogle}","s":"${fakeStripe}","gl":"${fakeGitlab}","n":"${fakeNpm}","p":"${fakePem}"}`;
    const masked = maskLogText(jsonLine, []);
    expect(JSON.parse(masked.slice(4))).toEqual({
      gh: "[REDACTED:github-token]",
      sts: "[REDACTED:aws-key]",
      g: "[REDACTED:google-api-key]",
      s: "[REDACTED:stripe-key]",
      gl: "[REDACTED:gitlab-token]",
      n: "[REDACTED:npm-token]",
      p: "[REDACTED:private-key]",
    });
    expect(maskLogText(masked, [])).toBe(masked);
  });

  it("is idempotent across URL, built-in token, and JSON-tail secret masking", () => {
    const fakeAnthropic = ["sk", "ant", "a".repeat(24)].join("-");
    const fakeGh = ["ghp", "b".repeat(24)].join("_");
    const fakeAws = `AKIA${"0123456789ABCDEF"}`;
    const regs = [registryWith("PW", 'a"b'), registryWith("ANTHROPIC_KEY", fakeAnthropic)];
    const samples = [
      `fetch https://user:pass@example.com/path?token=xyz ${fakeAnthropic} ${fakeGh}`,
      `bad login ${JSON.stringify({ url: "https://user:pass@example.com/a?t=1", pw: 'a"b', tok: fakeGh, key: fakeAnthropic })}`,
      JSON.stringify({ note: "x {y}", pw: 'a"b' }),
      `msg${" {".repeat(12)} ${JSON.stringify({ url: "line\nhttps://user:pass@example.com/a?t=1", pw: 'a"b', tok: `\n${fakeGh}`, aws: `\t${fakeAws}` })}`,
      '{"url":"https:\\u002f\\u002fuser:pass@example.com/a?t=1"}',
    ];
    for (const s of samples) {
      const once = maskLogText(s, regs);
      expect(maskLogText(once, regs)).toBe(once);
    }
  });
});

describe("maskedToolError fails closed", () => {
  it("handles null-prototype and throwing-toString thrown values", () => {
    const nullProto = Object.create(null) as unknown;
    const res1 = maskedToolError(nullProto, []);
    expect(res1.isError).toBe(true);
    expect(res1.content).toEqual([{ type: "text", text: "[unserialisable error]" }]);

    const badToString = {
      toString() {
        throw new Error("boom");
      },
    };
    const res2 = maskedToolError(badToString, []);
    expect(res2.isError).toBe(true);
    expect(res2.content).toEqual([{ type: "text", text: "[unserialisable error]" }]);
  });

  it("withholds error text when masking itself throws", () => {
    const broken = {
      applyMaskInResultText() {
        throw new Error("mask exploded");
      },
    } as unknown as SecretRegistry;
    const res = maskedToolError(new Error("raw secret hunter2"), [broken]);
    expect(res.isError).toBe(true);
    expect(res.content).toEqual([{ type: "text", text: TOOL_ERROR_MASK_FAILED }]);
    expect(JSON.stringify(res)).not.toContain("hunter2");
  });

  it("unconditionally sanitizes URLs and redacts built-in secrets even with no registries", () => {
    const fakeGh = ["ghp", "FakeGitHubToken0123456789abcdef"].join("_");
    const err = new Error(
      `connect postgres://${["admin", "p)ss"].join(":")}@db.example.com:5432/app?ssl=1 failed: ${fakeGh}`,
    );
    const res = maskedToolError(err, []);
    expect(res.isError).toBe(true);
    expect(res.content).toEqual([
      {
        type: "text",
        text: "connect postgres://db.example.com:5432/app?… failed: [REDACTED:github-token]",
      },
    ]);
  });
});
