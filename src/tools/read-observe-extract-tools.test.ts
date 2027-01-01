// Regression tests for egress secret masking across `src/tools/read-observe-*.ts`,
// centred on `extract`, `shadow_trees`, and the shared `read-observe-mask` helpers.

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { SecretRegistry } from "../util/secrets.js";
import type { ToolHost, ToolResponse } from "./host.js";
import { maskReadOutput, maskReadText, redactKnownSecretsDeep } from "./read-observe-mask.js";
import { registerReadObserveBufferTools } from "./read-observe-buffer-tools.js";
import { registerReadObserveCaptureTools } from "./read-observe-capture-tools.js";
import { registerReadObserveDomTools } from "./read-observe-dom-tools.js";
import { registerReadObserveNetworkTools } from "./read-observe-network-tools.js";
import { registerReadObserveVerifyTools } from "./read-observe-verify-tools.js";

const FAKE_OPENAI = "sk-proj-" + "FakeTestOpenAIKey0123456789abcdefghijkl";
const FAKE_CFUT = "cfut_" + "FakeTestToken0123456789abcdefghij";
const FAKE_GITHUB = "ghp_" + "FakeGitHubToken0123456789abcdef";
const FAKE_SESSION_PW = "hunter2-session-pw";

type CapturedHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function bodyOf(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

function registryWith(name: string, value: string): SecretRegistry {
  const r = new SecretRegistry();
  r.register({ name, value });
  return r;
}

describe("read-observe-mask helpers", () => {
  it("redacts built-in token patterns across nested strings, arrays, objects, and keys", () => {
    const keyToken = FAKE_GITHUB;
    const input = {
      plain: "hello world",
      num: 42,
      bool: false,
      nil: null,
      undef: undefined,
      secret: `bearer ${FAKE_OPENAI}`,
      nested: [{ tok: FAKE_CFUT }, 123, true, null],
      [keyToken]: `value-for-${FAKE_CFUT}`,
    };
    const out = redactKnownSecretsDeep(input);
    expect(out).toEqual({
      plain: "hello world",
      num: 42,
      bool: false,
      nil: null,
      undef: undefined,
      secret: "bearer [REDACTED:api-key]",
      nested: [{ tok: "[REDACTED:cf-token]" }, 123, true, null],
      "[REDACTED:github-token]": "value-for-[REDACTED:cf-token]",
    });
    // Input is not mutated.
    expect(input.secret).toContain(FAKE_OPENAI);
    expect(Object.prototype.hasOwnProperty.call(input, keyToken)).toBe(true);
  });

  it("handles primitives, null, undefined, and single strings directly", () => {
    expect(redactKnownSecretsDeep(null)).toBeNull();
    expect(redactKnownSecretsDeep(undefined)).toBeUndefined();
    expect(redactKnownSecretsDeep(42)).toBe(42);
    expect(redactKnownSecretsDeep(true)).toBe(true);
    expect(redactKnownSecretsDeep("no secrets here")).toBe("no secrets here");
    expect(redactKnownSecretsDeep(`tok=${FAKE_CFUT}`)).toBe("tok=[REDACTED:cf-token]");
  });

  it("handles cycles and shared DAG references without looping", () => {
    const shared = { tok: FAKE_CFUT };
    const cyclic: Record<string, unknown> = { a: shared, b: shared, msg: FAKE_GITHUB };
    cyclic.self = cyclic;
    const arr: unknown[] = [FAKE_OPENAI];
    arr.push(arr);
    cyclic.arr = arr;

    const out = redactKnownSecretsDeep(cyclic);
    expect(out.self).toBe(out);
    expect(out.a).toBe(out.b);
    expect(out.a).toEqual({ tok: "[REDACTED:cf-token]" });
    expect(out.msg).toBe("[REDACTED:github-token]");
    const outArr = out.arr as unknown[];
    expect(outArr[0]).toBe("[REDACTED:api-key]");
    expect(outArr[1]).toBe(outArr);
  });

  it("handles deep nesting without overflowing the call stack", () => {
    let node: unknown = { leaf: FAKE_CFUT };
    for (let i = 0; i < 5_000; i++) node = { next: node };
    const out = redactKnownSecretsDeep(node);
    let cur = out as Record<string, unknown>;
    for (let i = 0; i < 5_000; i++) cur = cur.next as Record<string, unknown>;
    expect(cur.leaf).toBe("[REDACTED:cf-token]");
  });

  it("defines __proto__, constructor, and prototype as own data properties without pollution", () => {
    const payload = JSON.parse(
      `{"__proto__":{"polluted":"${FAKE_CFUT}"},"constructor":"${FAKE_GITHUB}","prototype":"ok"}`,
    ) as Record<string, unknown>;
    const out = redactKnownSecretsDeep(payload);

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(out["__proto__"]).toEqual({ polluted: "[REDACTED:cf-token]" });
    expect(Object.prototype.hasOwnProperty.call(out, "constructor")).toBe(true);
    expect(out.constructor).toBe("[REDACTED:github-token]");
    expect(out.prototype).toBe("ok");
  });

  it("preserves null-prototype objects, sparse arrays, and non-plain objects", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.tok = FAKE_CFUT;
    const outNull = redactKnownSecretsDeep(nullProto);
    expect(Object.getPrototypeOf(outNull)).toBeNull();
    expect(outNull.tok).toBe("[REDACTED:cf-token]");

    // eslint-disable-next-line no-sparse-arrays
    const sparse = [FAKE_GITHUB, , "safe"];
    const outSparse = redactKnownSecretsDeep(sparse);
    expect(outSparse.length).toBe(3);
    expect(outSparse[0]).toBe("[REDACTED:github-token]");
    expect(1 in outSparse).toBe(false);
    expect(outSparse[2]).toBe("safe");

    const now = new Date("2026-01-01T00:00:00.000Z");
    const re = /abc/g;
    const outSpecial = redactKnownSecretsDeep({ now, re });
    expect(outSpecial.now).toBe(now);
    expect(outSpecial.re).toBe(re);
  });

  it("lets session-registered <NAME> aliases win over built-in token placeholders", () => {
    const reg = registryWith("CF_TOKEN", FAKE_CFUT);
    const egress = new EgressSanitiser(reg);
    const out = maskReadOutput(egress, {
      registered: FAKE_CFUT,
      unregistered: FAKE_OPENAI,
      both: `${FAKE_CFUT} and ${FAKE_OPENAI}`,
    });
    expect(out).toEqual({
      registered: "<CF_TOKEN>",
      unregistered: "[REDACTED:api-key]",
      both: "<CF_TOKEN> and [REDACTED:api-key]",
    });
  });

  it("maskReadText handles full egress, partial maskDeep-only mock, and undefined", () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const full = new EgressSanitiser(reg);
    expect(
      maskReadText(full, `https://app.test/?token=abc&pw=${FAKE_SESSION_PW}&k=${FAKE_CFUT}`),
    ).not.toContain(FAKE_SESSION_PW);
    expect(maskReadText(full, `k=${FAKE_CFUT}`)).toBe("k=[REDACTED:cf-token]");
    expect(maskReadText({ maskDeep: (x) => x }, `k=${FAKE_CFUT}`)).toBe("k=[REDACTED:cf-token]");
    expect(maskReadText({ maskDeep: (x) => x }, `https://app.test/cb?access_token=topsecret`)).toBe(
      "https://app.test/cb?…",
    );
    expect(maskReadText(undefined, `k=${FAKE_CFUT}`)).toBe("k=[REDACTED:cf-token]");
    expect(maskReadText(undefined, `https://app.test/cb?access_token=topsecret`)).toBe(
      "https://app.test/cb?…",
    );
  });

  it("redacts built-in tokens inside URL instances without leaking href", () => {
    const topUrl = new URL(`https://app.test/auth?key=${FAKE_CFUT}&page=2`);
    expect(redactKnownSecretsDeep(topUrl)).toBe(
      "https://app.test/auth?key=[REDACTED:cf-token]&page=2",
    );

    const nested = redactKnownSecretsDeep({
      link: new URL(`https://app.test/cb?token=${FAKE_OPENAI}`),
      list: [new URL(`https://app.test/gh?t=${FAKE_GITHUB}`)],
    });
    expect(nested).toEqual({
      link: "https://app.test/cb?token=[REDACTED:api-key]",
      list: ["https://app.test/gh?t=[REDACTED:github-token]"],
    });
  });
});

describe("read-observe-extract-tools secret masking", () => {
  afterEach(() => {
    vi.doUnmock("../page/extract.js");
    vi.doUnmock("../page/shadow.js");
    vi.resetModules();
  });

  it("extract masks session-registered secrets, built-in tokens, keys, warnings, and __proto__ safely", async () => {
    const extractedData = JSON.parse(
      `{"__proto__":{"leak":"${FAKE_SESSION_PW}"},"token":"${FAKE_OPENAI}","${FAKE_GITHUB}":"val","rows":["${FAKE_CFUT}","normal",42,true,null]}`,
    ) as Record<string, unknown>;
    const mockExtract = vi.fn().mockResolvedValue({
      ok: true,
      data: extractedData,
      evidence: {
        refsUsed: ["e1"],
        selectorsUsed: [".row"],
        partialMisses: [`missed ${FAKE_SESSION_PW}`],
      },
      warnings: [`warn ${FAKE_CFUT}`],
      tokensEstimate: 10,
    });
    vi.doMock("../page/extract.js", () => ({ extract: mockExtract }));

    const { registerReadObserveExtractTools } = await import("./read-observe-extract-tools.js");
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveExtractTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium", playwright: () => ({ page: {} }) },
        snapshotSubstrate: {},
        refs: {},
        recorder: { recordRead: vi.fn() },
      }),
      engineGate: () => undefined,
      cfgActionTimeout: () => 1_000,
      config: { testAttributes: [] },
      targetFor: () => ({ url: async () => "https://app.test/" }),
      egressFor: () => egress,
    } as unknown as ToolHost);

    const rawText = (
      (await handlers.extract!({ schema: { type: "object" } })).content[0] as { text: string }
    ).text;
    expect(rawText).not.toContain(FAKE_SESSION_PW);
    expect(rawText).not.toContain(FAKE_OPENAI);
    expect(rawText).not.toContain(FAKE_GITHUB);
    expect(rawText).not.toContain(FAKE_CFUT);

    const parsed = JSON.parse(rawText) as {
      ok: boolean;
      data: Record<string, unknown>;
      evidence: { partialMisses: string[] };
      warnings: string[];
    };
    expect(parsed.ok).toBe(true);
    expect(({} as Record<string, unknown>).leak).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsed.data, "__proto__")).toBe(true);
    expect(parsed.data["__proto__"]).toEqual({ leak: "<PW>" });
    expect(parsed.data.token).toBe("[REDACTED:api-key]");
    expect(parsed.data["[REDACTED:github-token]"]).toBe("val");
    expect(parsed.data.rows).toEqual(["[REDACTED:cf-token]", "normal", 42, true, null]);
    expect(parsed.evidence.partialMisses).toEqual(["missed <PW>"]);
    expect(parsed.warnings).toEqual(["warn [REDACTED:cf-token]"]);
  });

  it("extract masks thrown error messages in failure.actual", async () => {
    const mockExtract = vi
      .fn()
      .mockRejectedValue(new Error(`boom ${FAKE_SESSION_PW} ${FAKE_CFUT}`));
    vi.doMock("../page/extract.js", () => ({ extract: mockExtract }));

    const { registerReadObserveExtractTools } = await import("./read-observe-extract-tools.js");
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveExtractTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium", playwright: () => ({ page: {} }) },
        snapshotSubstrate: {},
        refs: {},
        recorder: { recordRead: vi.fn() },
      }),
      engineGate: () => undefined,
      cfgActionTimeout: () => 1_000,
      config: { testAttributes: [] },
      targetFor: () => ({ url: async () => "https://app.test/" }),
      egressFor: () => egress,
    } as unknown as ToolHost);

    const body = bodyOf(await handlers.extract!({ schema: { type: "object" } }));
    expect(body.ok).toBe(false);
    expect((body.failure as { actual: string }).actual).toBe("boom <PW> [REDACTED:cf-token]");
  });

  it("shadow_trees masks built-in tokens and session secrets in children text and warnings", async () => {
    vi.doMock("../page/shadow.js", () => ({
      fetchPiercedDocument: vi.fn().mockRejectedValue(new Error(`cdp failed ${FAKE_SESSION_PW}`)),
      collectShadowTrees: vi.fn(),
      runOpenShadowWalk: vi.fn().mockResolvedValue([
        {
          hostTag: "secret-card",
          mode: "open",
          children: [{ tag: "span", text: `tok ${FAKE_CFUT}`, childCount: 0 }],
          descendantCount: 1,
        },
      ]),
    }));

    const { registerReadObserveExtractTools } = await import("./read-observe-extract-tools.js");
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveExtractTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium", cdp: () => ({}) },
      }),
      engineGate: () => undefined,
      cfgActionTimeout: () => 1_000,
      config: { testAttributes: [] },
      targetFor: () => ({ url: async () => "https://app.test/" }),
      egressFor: () => egress,
    } as unknown as ToolHost);

    const text = ((await handlers.shadow_trees!({})).content[0] as { text: string }).text;
    expect(text).not.toContain(FAKE_SESSION_PW);
    expect(text).not.toContain(FAKE_CFUT);
    expect(text).toContain("<PW>");
    expect(text).toContain("[REDACTED:cf-token]");
  });
});

describe("sibling read-observe secret masking", () => {
  afterEach(() => {
    vi.doUnmock("../page/screenshot-schedule.js");
    vi.doUnmock("../page/screenshot-on.js");
    vi.resetModules();
  });

  it("eval_js masks session secrets, built-in tokens, and URL instances in return value and caught errors", async () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    let mode: "ok" | "url" | "throw" = "ok";
    registerReadObserveBufferTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium" },
        recorder: { recordRead: vi.fn() },
      }),
      actionTimeout: () => ({ ms: 1_000 }),
      scriptFor: () => ({
        evaluate: async () => {
          if (mode === "throw") throw new Error(`err ${FAKE_SESSION_PW} ${FAKE_GITHUB}`);
          if (mode === "url") {
            return { next: new URL(`https://app.test/cb?k=${FAKE_CFUT}&keep=1`) };
          }
          return { pw: FAKE_SESSION_PW, key: FAKE_OPENAI };
        },
      }),
      targetFor: () => ({ url: async () => "https://app.test/" }),
      egressFor: () => egress,
    } as unknown as ToolHost);

    const okBody = bodyOf(await handlers.eval_js!({ expr: "getSecrets()", returnType: "json" }));
    expect(okBody).toEqual({
      ok: true,
      value: { pw: "<PW>", key: "[REDACTED:api-key]" },
    });

    mode = "url";
    const urlHandlers: Record<string, CapturedHandler> = {};
    registerReadObserveBufferTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        urlHandlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium" },
        recorder: { recordRead: vi.fn() },
      }),
      actionTimeout: () => ({ ms: 1_000 }),
      scriptFor: () => ({
        evaluate: async () => ({ next: new URL(`https://app.test/cb?k=${FAKE_CFUT}&keep=1`) }),
      }),
      targetFor: () => ({ url: async () => "https://app.test/" }),
      egressFor: () => new EgressSanitiser(null),
    } as unknown as ToolHost);
    const urlBody = bodyOf(await urlHandlers.eval_js!({ expr: "getUrl()", returnType: "json" }));
    expect(urlBody).toEqual({
      ok: true,
      value: { next: "https://app.test/cb?k=[REDACTED:cf-token]&keep=1" },
    });

    mode = "throw";
    const errBody = bodyOf(await handlers.eval_js!({ expr: "boom()", returnType: "json" }));
    expect(errBody).toEqual({
      ok: false,
      error: "err <PW> [REDACTED:github-token]",
    });
  });

  it("sample catch masks URL tokens, session secrets, and built-in tokens", async () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveBufferTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      entryFor: async () => ({
        session: {
          engine: "chromium",
          playwright: () => {
            throw new Error(
              `failed ${FAKE_SESSION_PW} ${FAKE_CFUT} https://app.test/x?token=topsecret`,
            );
          },
        },
      }),
      egressFor: () => egress,
    } as unknown as ToolHost);

    const errText = (
      (await handlers.sample!({ metric: "scrollTop" })).content[0] as { text: string }
    ).text;
    expect(errText).not.toContain(FAKE_SESSION_PW);
    expect(errText).not.toContain(FAKE_CFUT);
    expect(errText).not.toContain("topsecret");
    expect(errText).toContain("<PW>");
    expect(errText).toContain("[REDACTED:cf-token]");
    expect(errText).toContain("https://app.test/x?…");
  });

  it("console_read redacts built-in tokens in returned rows", async () => {
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveBufferTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium" },
        console: { recent: () => [{ ts: 1, type: "log", text: `key=${FAKE_CFUT}` }] },
      }),
    } as unknown as ToolHost);

    const text = ((await handlers.console_read!({})).content[0] as { text: string }).text;
    expect(text).not.toContain(FAKE_CFUT);
    expect(text).toContain("[REDACTED:cf-token]");
  });

  it("frames_list and snapshot mask URL tokens, session secrets, and built-in tokens", async () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    const mainFrame = {
      parentFrame: () => null,
      url: () => `https://app.test/cb/${FAKE_SESSION_PW}?access_token=topsecret`,
      name: () => `frame-${FAKE_GITHUB}`,
      childFrames: () => [],
    };
    registerReadObserveDomTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({
        session: {
          engine: "chromium",
          playwright: () => ({ page: { mainFrame: () => mainFrame } }),
        },
        snapshotSubstrate: {
          compose: async () => ({
            tree: { ref: "e1", role: "button", name: `btn ${FAKE_CFUT}`, children: [] },
            stats: { nodes: 1 },
            warnings: [`warn ${FAKE_SESSION_PW}`],
          }),
        },
        refs: {},
        frames: { idFor: () => "f0" },
        secrets: reg,
        recorder: { recordRead: vi.fn() },
      }),
      cfgActionTimeout: () => 1_000,
      egressFor: () => egress,
      caps: { enabled: new Set(["read", "secrets"]) },
      config: { testAttributes: [] },
      targetFor: () => ({
        url: async () => `https://app.test/?token=rawtok&pw=${FAKE_SESSION_PW}`,
        title: async () => `Title ${FAKE_OPENAI}`,
      }),
    } as unknown as ToolHost);

    const framesText = ((await handlers.frames_list!({})).content[0] as { text: string }).text;
    expect(framesText).not.toContain("topsecret");
    expect(framesText).not.toContain(FAKE_SESSION_PW);
    expect(framesText).not.toContain(FAKE_GITHUB);
    expect(framesText).toContain("<PW>");
    expect(framesText).toContain("[REDACTED:github-token]");

    const snapText = ((await handlers.snapshot!({})).content[0] as { text: string }).text;
    expect(snapText).not.toContain("rawtok");
    expect(snapText).not.toContain(FAKE_SESSION_PW);
    expect(snapText).not.toContain(FAKE_OPENAI);
    expect(snapText).not.toContain(FAKE_CFUT);
    expect(snapText).toContain("[REDACTED:api-key]");
    expect(snapText).toContain("[REDACTED:cf-token]");
    expect(snapText).toContain("<PW>");
  });

  it("snapshot error envelope masks URL tokens, session secrets, and built-in tokens", async () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const egress = new EgressSanitiser(reg);
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveDomTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium" },
        snapshotSubstrate: {
          compose: async () => {
            throw new Error(
              `compose failed ${FAKE_SESSION_PW} ${FAKE_GITHUB} https://app.test/cb?token=secret123`,
            );
          },
        },
        refs: {},
        frames: {},
        secrets: reg,
        recorder: { recordRead: vi.fn() },
      }),
      cfgActionTimeout: () => 1_000,
      egressFor: () => egress,
      caps: { enabled: new Set(["read", "secrets"]) },
      config: { testAttributes: [] },
      targetFor: () => ({ url: async () => "https://app.test/", title: async () => "" }),
    } as unknown as ToolHost);

    const errText = ((await handlers.snapshot!({})).content[0] as { text: string }).text;
    expect(errText).not.toContain(FAKE_SESSION_PW);
    expect(errText).not.toContain(FAKE_GITHUB);
    expect(errText).not.toContain("secret123");
    expect(errText).toContain("<PW>");
    expect(errText).toContain("[REDACTED:github-token]");
    expect(errText).toContain("https://app.test/cb?…");

    // Verify URL sanitisation runs BEFORE session-secret `<NAME>` substitution
    // so `<` / `>` never cuts off `URL_IN_TEXT` and leaves `?token=secret123`.
    for (const url of [
      `https://app.test/cb?pw=${FAKE_SESSION_PW}&token=secret123`,
      `https://app.test/${FAKE_SESSION_PW}/cb?token=secret123`,
    ]) {
      const orderHandlers: Record<string, CapturedHandler> = {};
      registerReadObserveDomTools({
        z,
        register: (name: string, _def: unknown, h: CapturedHandler) => {
          orderHandlers[name] = h;
        },
        gateCheck: () => undefined,
        subInterfaceGate: () => undefined,
        entryFor: async () => ({
          session: { engine: "chromium" },
          snapshotSubstrate: {
            compose: async () => {
              throw new Error(`compose failed ${url}`);
            },
          },
          refs: {},
          frames: {},
          secrets: reg,
          recorder: { recordRead: vi.fn() },
        }),
        cfgActionTimeout: () => 1_000,
        egressFor: () => egress,
        caps: { enabled: new Set(["read", "secrets"]) },
        config: { testAttributes: [] },
        targetFor: () => ({ url: async () => "https://app.test/", title: async () => "" }),
      } as unknown as ToolHost);

      const orderedText = ((await orderHandlers.snapshot!({})).content[0] as { text: string }).text;
      expect(orderedText).not.toContain("secret123");
      expect(orderedText).not.toContain(FAKE_SESSION_PW);
    }
  });

  it("network_read, ws_read, and network_body redact built-in tokens while preserving base64", async () => {
    const handlers: Record<string, CapturedHandler> = {};
    let base64 = false;
    registerReadObserveNetworkTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({
        session: { engine: "chromium" },
        network: {
          recent: () => ({
            requests: [{ url: `https://api.test/${FAKE_CFUT}` }],
          }),
        },
        ws: {
          recent: () => ({
            total: 1,
            frames: [{ url: "wss://api.test", payload: FAKE_GITHUB }],
          }),
        },
        networkSubstrate: {
          fetchBody: async () =>
            base64
              ? { ok: true, body: FAKE_OPENAI, base64Encoded: true }
              : { ok: true, body: `tok=${FAKE_OPENAI}` },
        },
        secrets: new SecretRegistry(),
      }),
      caps: { enabled: new Set(["read", "network-body"]) },
    } as unknown as ToolHost);

    const netText = ((await handlers.network_read!({})).content[0] as { text: string }).text;
    expect(netText).toContain("[REDACTED:cf-token]");
    expect(netText).not.toContain(FAKE_CFUT);

    const wsText = ((await handlers.ws_read!({})).content[0] as { text: string }).text;
    expect(wsText).toContain("[REDACTED:github-token]");
    expect(wsText).not.toContain(FAKE_GITHUB);

    const bodyText = (
      (await handlers.network_body!({ requestId: "r1" })).content[0] as {
        text: string;
      }
    ).text;
    expect(bodyText).toContain("[REDACTED:api-key]");
    expect(bodyText).not.toContain(FAKE_OPENAI);

    base64 = true;
    const b64Body = bodyOf(await handlers.network_body!({ requestId: "r2" }));
    expect(b64Body.body).toBe(FAKE_OPENAI);
  });

  it("screenshot masks caption and error/hint for URL tokens, session secrets, and built-in tokens", async () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    const handlers: Record<string, CapturedHandler> = {};
    let cap: Record<string, unknown> = {
      kind: "image",
      data: "AAAA",
      mimeType: "image/png",
      caption: `viewport ${FAKE_CFUT} (https://app.test/${FAKE_SESSION_PW}?token=abc)`,
    };
    registerReadObserveCaptureTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({ session: { engine: "chromium" }, secrets: reg }),
      asTarget: () => ({ ref: "e1" }),
      captureFor: () => ({ screenshot: async () => cap }),
      workspace: { root: "/tmp" },
      cfgActionTimeout: () => 1_000,
      caps: { enabled: new Set(["read", "secrets"]) },
    } as unknown as ToolHost);

    const imgRes = await handlers.screenshot!({ describe: true });
    const caption = (imgRes.content[0] as { type: "text"; text: string }).text;
    expect(caption).not.toContain("=abc");
    expect(caption).not.toContain(FAKE_SESSION_PW);
    expect(caption).not.toContain(FAKE_CFUT);
    expect(caption).toContain("<PW>");
    expect(caption).toContain("[REDACTED:cf-token]");

    cap = {
      kind: "refusal",
      error: `denied ${FAKE_SESSION_PW}`,
      hint: `drop ${FAKE_GITHUB}`,
    };
    const refusal = bodyOf(await handlers.screenshot!({}));
    expect(refusal).toEqual({
      ok: false,
      error: "denied <PW>",
      hint: "drop [REDACTED:github-token]",
    });
  });

  it("screenshot_schedule and screenshot_on mask warnings and caught errors", async () => {
    const reg = registryWith("PW", FAKE_SESSION_PW);
    let scheduleThrows = false;
    let onThrows = false;
    vi.doMock("../page/screenshot-schedule.js", () => ({
      MAX_DURATION_MS: 60_000,
      defaultScheduleDir: () => "screenshots/test",
      runSchedule: async () => {
        if (scheduleThrows) {
          throw new Error(
            `sched fail ${FAKE_SESSION_PW} ${FAKE_CFUT} https://app.test/s?token=tok1`,
          );
        }
        return {
          intoDir: "screenshots/test",
          count: 1,
          capturedAt: [1],
          paths: ["screenshots/test/0-0.png"],
          warnings: [`warn ${FAKE_SESSION_PW} ${FAKE_GITHUB} https://app.test/w?token=tok2`],
        };
      },
    }));
    vi.doMock("../page/screenshot-on.js", () => ({
      defaultOnDir: () => "screenshots/on",
      runScreenshotOn: async () => {
        if (onThrows) {
          throw new Error(
            `on fail ${FAKE_SESSION_PW} ${FAKE_OPENAI} https://app.test/o?token=tok3`,
          );
        }
        return {
          intoDir: "screenshots/on",
          trigger: "dialog",
          capturedAt: [1],
          paths: ["screenshots/on/0-0.png"],
          warnings: [`on warn ${FAKE_SESSION_PW} ${FAKE_CFUT} https://app.test/ow?token=tok4`],
        };
      },
    }));

    const { registerReadObserveCaptureTools: registerCapture } =
      await import("./read-observe-capture-tools.js");
    const handlers: Record<string, CapturedHandler> = {};
    registerCapture({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({
        id: "s1",
        session: {
          engine: "chromium",
          playwright: () => ({ page: { on: vi.fn(), off: vi.fn(), screenshot: vi.fn() } }),
        },
        secrets: reg,
      }),
      asTarget: () => ({ ref: "e1" }),
      captureFor: () => ({}),
      workspace: { root: "/tmp" },
      cfgActionTimeout: () => 1_000,
      caps: { enabled: new Set(["file-io", "secrets"]) },
    } as unknown as ToolHost);

    const schedOk = bodyOf(await handlers.screenshot_schedule!({ everyMs: 100, count: 1 }));
    expect(schedOk.warnings).toEqual(["warn <PW> [REDACTED:github-token] https://app.test/w?…"]);

    scheduleThrows = true;
    const schedErr = bodyOf(await handlers.screenshot_schedule!({ everyMs: 100, count: 1 }));
    expect(schedErr.error).toBe("sched fail <PW> [REDACTED:cf-token] https://app.test/s?…");

    const onOk = bodyOf(await handlers.screenshot_on!({ trigger: "dialog", durationMs: 100 }));
    expect(onOk.warnings).toEqual(["on warn <PW> [REDACTED:cf-token] https://app.test/ow?…"]);

    onThrows = true;
    const onErr = bodyOf(await handlers.screenshot_on!({ trigger: "dialog", durationMs: 100 }));
    expect(onErr.error).toBe("on fail <PW> [REDACTED:api-key] https://app.test/o?…");
  });

  it("verify_predicate redacts built-in tokens even when secrets capability is off", async () => {
    const handlers: Record<string, CapturedHandler> = {};
    registerReadObserveVerifyTools({
      z,
      register: (name: string, _def: unknown, h: CapturedHandler) => {
        handlers[name] = h;
      },
      gateCheck: () => undefined,
      subInterfaceGate: () => undefined,
      entryFor: async () => ({ session: { engine: "chromium" }, secrets: new SecretRegistry() }),
      asTarget: () => ({ ref: "e1" }),
      cfgActionTimeout: () => 1_000,
      caps: { enabled: new Set(["read"]) },
      config: { testAttributes: [] },
      elementFor: () => ({}),
      egressFor: () => new EgressSanitiser(null),
    } as unknown as ToolHost);

    const text = (
      (
        await handlers.verify_predicate!({
          predicate: { kind: "equals", key: "value", value: "expected" },
          data: { value: `got ${FAKE_OPENAI}` },
        })
      ).content[0] as { text: string }
    ).text;
    expect(text).not.toContain(FAKE_OPENAI);
    expect(text).toContain("[REDACTED:api-key]");
  });
});
