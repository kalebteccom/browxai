// solve_captcha — the refusal is structured, and it lands before the money.
//
// Two separable questions live at the site-key read, and they resolve
// differently.
//
// REFUSAL SHAPE. `requirePage` throws on an engine that backs no Playwright Page
// (and on an attached session whose tab is gone). The selector-derived site-key
// read needs one, and the call sat outside the handler's try — so the agent got a
// raw `engine "safari" backs no Playwright Page…` rejection instead of the
// `{ok:false, provider, error, hint}` envelope every other solve_captcha failure
// returns. It now refuses structurally, and it refuses BEFORE `submitToProvider`,
// so no provider credit is spent on a solve the caller cannot complete.
//
// CREDIT SPEND with an explicit `siteKey`. solve_captcha does not inject the
// token on ANY engine — it returns it, and docs/tool-reference.md states the
// agent wires it back into the page. Safari can do that: `eval_js` routes to
// SafariScriptSubstrate over WebDriver `execute/sync`, and `fill` routes to
// SafariActionSubstrate. So a Safari session that supplies its own site-key has
// a complete path to a usable token, and the solve proceeds. The pre-port refusal
// on that path was not a spend policy — it was `session.page()` throwing, with a
// "Call open_session + navigate first" hint that was unactionable on an engine
// where open_session and navigate both succeed.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { z } from "zod";
import { registerSecretsCaptchaTools } from "./secrets-captcha-tools.js";
import { SafariTargetSubstrate } from "../page/target-substrate.js";
import type { SafariSessionHandle } from "../engine/index.js";
import type { ToolHost, ToolResponse } from "./host.js";
import { SecretRegistry } from "../util/secrets.js";
import { makeFakeProvider, type CredentialResult } from "../util/credentials.js";
import type { ProviderName } from "../util/credentials-contract.js";

type CapturedHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

const PAGE_URL = "https://shop.test/checkout";

/** A Safari session: the WebDriver handle answers the URL, and there is no
 *  `page` member at all — the shape `requirePage` refuses on. */
function safariSession(): { engine: string } {
  return { engine: "safari" };
}

function safariTarget(): SafariTargetSubstrate {
  const handle = {
    sessionId: "SID-9",
    webDriver: { currentUrl: () => Promise.resolve(PAGE_URL) },
  } as unknown as SafariSessionHandle;
  return new SafariTargetSubstrate(handle);
}

function captureSolveCaptcha(): CapturedHandler {
  const handlers: Record<string, CapturedHandler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: CapturedHandler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    entryFor: () => ({ session: safariSession(), secrets: { applyMaskDeep: (x: unknown) => x } }),
    caps: { enabled: new Set<string>() },
    credentialsResolved: {},
    targetFor: () => safariTarget(),
  } as unknown as ToolHost;
  registerSecretsCaptchaTools(host);
  const handler = handlers.solve_captcha;
  if (!handler) throw new Error("solve_captcha was not registered");
  return handler;
}

function bodyOf(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("solve_captcha — no Playwright page", () => {
  const realFetch = globalThis.fetch;
  let posts: string[];

  beforeEach(() => {
    process.env.BROWX_CAPTCHA_PROVIDER = "2captcha";
    process.env.BROWX_CAPTCHA_API_KEY = "test-key";
    posts = [];
    globalThis.fetch = vi.fn((url: string | URL | Request) => {
      posts.push(String(url));
      // Non-ok short-circuits submitToProvider before any polling.
      return Promise.resolve(new Response("", { status: 503 }));
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.BROWX_CAPTCHA_PROVIDER;
    delete process.env.BROWX_CAPTCHA_API_KEY;
  });

  it("refuses a selector-derived site-key structurally, spending nothing", async () => {
    const body = bodyOf(
      await captureSolveCaptcha()({ type: "recaptcha2", selector: ".g-recaptcha" }),
    );
    expect(body.ok).toBe(false);
    expect(body.provider).toBe("2captcha");
    expect(String(body.error)).toContain("site-key from a selector");
    // The hint names the way through, not a step that cannot help here.
    expect(String(body.hint)).toContain("`siteKey`");
    // The refusal landed before the provider was asked to do anything.
    expect(posts).toEqual([]);
  });

  it("submits the target-port URL as the solve scope", async () => {
    let submitted = "";
    globalThis.fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      submitted = String(init?.body ?? "");
      return Promise.resolve(new Response("", { status: 503 }));
    });
    await captureSolveCaptcha()({ type: "hcaptcha", siteKey: "hc-key" });
    expect(new URLSearchParams(submitted).get("pageurl")).toBe(PAGE_URL);
  });
});

function captureTools(overrides: Partial<ToolHost> = {}): Record<string, CapturedHandler> {
  const handlers: Record<string, CapturedHandler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: CapturedHandler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    entryFor: () => ({ session: safariSession(), secrets: { applyMaskDeep: (x: unknown) => x } }),
    caps: { enabled: new Set<string>() },
    credentialsResolved: {},
    targetFor: () => safariTarget(),
    ...overrides,
  } as unknown as ToolHost;
  registerSecretsCaptchaTools(host);
  return handlers;
}

describe("register_secret — empty scope fails closed", () => {
  it("refuses empty string scope instead of registering unscoped", async () => {
    const secrets = new SecretRegistry();
    const handlers = captureTools({
      entryFor: () => Promise.resolve({ session: safariSession(), secrets }),
    } as unknown as Partial<ToolHost>);
    const body = bodyOf(await handlers.register_secret!({ name: "PW", value: "val", scope: "" }));
    expect(body.ok).toBe(false);
    expect(secrets.size()).toBe(0);
  });
});

describe("solve_captcha — URL redaction, base64 guards, handle cleanup & timeout", () => {
  const realFetch = globalThis.fetch;
  let posts: Array<{ url: string; body: string }>;

  beforeEach(() => {
    process.env.BROWX_CAPTCHA_PROVIDER = "2captcha";
    process.env.BROWX_CAPTCHA_API_KEY = "test-key";
    process.env.BROWX_CAPTCHA_TIMEOUT_MS = "50";
    process.env.BROWX_CAPTCHA_POLL_MS = "10";
    posts = [];
    globalThis.fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      posts.push({ url: String(url), body: String(init?.body ?? "") });
      return Promise.resolve(new Response("", { status: 503 }));
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.BROWX_CAPTCHA_PROVIDER;
    delete process.env.BROWX_CAPTCHA_API_KEY;
    delete process.env.BROWX_CAPTCHA_TIMEOUT_MS;
    delete process.env.BROWX_CAPTCHA_POLL_MS;
  });

  it.each(["file:///etc/passwd", "about:blank", "data:text/html,hi"])(
    "refuses non-http(s) page URL %s before submitting",
    async (pageUrl) => {
      const handlers = captureTools({
        targetFor: () => ({ url: () => Promise.resolve(pageUrl) }),
      } as unknown as Partial<ToolHost>);
      const body = bodyOf(await handlers.solve_captcha!({ type: "recaptcha2", siteKey: "k" }));
      expect(body.ok).toBe(false);
      expect(body.provider).toBe("2captcha");
      expect(posts).toEqual([]);
    },
  );

  it("strips username, password, and hash from pageUrl before submitting", async () => {
    const creds = ["alice", "hunter2"].join(":");
    const targetUrl = ["https://", creds, "@", "shop.test/checkout?step=2#secret-hash"].join("");
    const handlers = captureTools({
      targetFor: () => ({
        url: () => Promise.resolve(targetUrl),
      }),
    } as unknown as Partial<ToolHost>);
    await handlers.solve_captcha!({ type: "hcaptcha", siteKey: "hc-key" });
    expect(posts).toHaveLength(1);
    const pageUrl = new URLSearchParams(posts[0]!.body).get("pageurl");
    expect(pageUrl).toBe("https://shop.test/checkout?step=2");
    expect(pageUrl).not.toContain("alice");
    expect(pageUrl).not.toContain("hunter2");
    expect(pageUrl).not.toContain("secret-hash");
  });

  it("rejects data: prefix, invalid base64, and oversized imageBase64 before submitting", async () => {
    const handlers = captureTools();
    for (const imageBase64 of [
      "data:image/png;base64,AQID",
      "not!valid!base64",
      "abc",
      "A".repeat(10_485_764),
    ]) {
      const body = bodyOf(await handlers.solve_captcha!({ type: "image", imageBase64 }));
      expect(body.ok).toBe(false);
      expect(body.provider).toBe("2captcha");
    }
    expect(posts).toEqual([]);
  });

  it("disposes element handle even when getAttribute throws", async () => {
    const dispose = vi.fn(() => Promise.resolve());
    const handle = {
      getAttribute: vi.fn(() => Promise.reject(new Error("detached"))),
      dispose,
    };
    const page = { $: vi.fn(() => Promise.resolve(handle)) };
    const handlers = captureTools({
      entryFor: () =>
        Promise.resolve({
          session: { engine: "chromium", playwright: () => ({ page }) },
          secrets: new SecretRegistry(),
        }),
      cfgActionTimeout: () => 500,
    } as unknown as Partial<ToolHost>);
    const body = bodyOf(
      await handlers.solve_captcha!({ type: "recaptcha2", selector: ".g-recaptcha" }),
    );
    expect(body.ok).toBe(false);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(posts).toEqual([]);
  });

  it("returns structured refusal when submitToProvider exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn(() => new Promise<Response>(() => undefined));
      process.env.BROWX_CAPTCHA_TIMEOUT_MS = "1";
      const handlers = captureTools();
      const pending = handlers.solve_captcha!({ type: "hcaptcha", siteKey: "hc-key" });
      await vi.advanceTimersByTimeAsync(10_500);
      const body = bodyOf(await pending);
      expect(body.ok).toBe(false);
      expect(body.provider).toBe("2captcha");
      expect(String(body.error)).toContain("anti-wedge timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("credentials tools — provider throw envelope", () => {
  it("returns accountRefusal envelope when getTotp or getCredential throws", async () => {
    const provider = makeFakeProvider(
      {
        getTotp: () => Promise.reject(new Error("vault locked")),
        getCredential: () => Promise.reject(new Error("cli crashed")),
      },
      "1password",
    );
    const secrets = new SecretRegistry();
    const handlers = captureTools({
      entryFor: () => Promise.resolve({ secrets }),
      credentialsResolved: {
        provider,
        config: {
          provider: "1password",
          warnings: [],
          origins: { acme: ["https://app.example.com"] },
        },
      },
    } as unknown as Partial<ToolHost>);
    const totpBody = bodyOf(await handlers.get_totp!({ account: "acme" }));
    expect(totpBody).toMatchObject({ ok: false, provider: "1password", error: "vault locked" });
    const credBody = bodyOf(await handlers.get_credential!({ account: "acme" }));
    expect(credBody).toMatchObject({ ok: false, provider: "1password", error: "cli crashed" });
    expect(secrets.size()).toBe(0);
  });
});

// get_credential binds the vault password to the origins the operator listed
// for the account in BROWX_CREDENTIAL_ORIGINS, and refuses any other account.
describe("get_credential — origin binding and account names", () => {
  function captureGetCredential(opts: {
    pageUrl: string;
    origins?: Record<string, string[]>;
    providerName?: ProviderName;
    capabilities?: string[];
  }): {
    handler: CapturedHandler;
    secrets: SecretRegistry;
    lookups: string[];
  } {
    const handlers: Record<string, CapturedHandler> = {};
    const secrets = new SecretRegistry();
    const lookups: string[] = [];
    const provider = makeFakeProvider(
      {
        getTotp: () => Promise.resolve({ ok: true, code: "123456", provider: "1password" }),
        getCredential: (account: string) => {
          lookups.push(account);
          return Promise.resolve({
            ok: true,
            provider: "1password",
            username: "alice",
            _password: "vault-pass-2",
          } as CredentialResult);
        },
      },
      opts.providerName ?? "1password",
    );
    const enabled = new Set<string>(opts.capabilities ?? ["secrets", "credentials"]);
    // Refuses the first extra capability that is off, in the standard shape.
    const gateCheck = (_tool: string, extra: readonly string[] = [], reason?: string) => {
      const missing = extra.find((c) => !enabled.has(c));
      if (missing === undefined) return null;
      const text = JSON.stringify({ ok: false, requiredCapability: missing, reason });
      return { content: [{ type: "text", text }] };
    };
    const host = {
      z,
      register: (name: string, _def: unknown, handler: CapturedHandler) => {
        handlers[name] = handler;
      },
      gateCheck,
      entryFor: () => ({ secrets }),
      credentialsResolved: {
        provider,
        config: {
          provider: opts.providerName ?? "1password",
          warnings: [],
          origins: opts.origins ?? {},
        },
      },
      targetFor: () => ({ url: () => Promise.resolve(opts.pageUrl) }),
    } as unknown as ToolHost;
    registerSecretsCaptchaTools(host);
    return { handler: handlers.get_credential!, secrets, lookups };
  }

  it("refuses an unlisted account before asking the vault", async () => {
    const { handler, secrets, lookups } = captureGetCredential({
      pageUrl: "https://app.example.com/login",
      origins: { other: ["https://other.example.com"] },
    });
    const body = bodyOf(await handler({ account: "acme" }));
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("BROWX_CREDENTIAL_ORIGINS");
    expect(String(body.error)).toContain('"acme"');
    expect(String(body.error)).toContain("acme=https://");
    expect(String(body.error)).toMatch(/restart/);
    expect(lookups).toEqual([]);
    expect(secrets.size()).toBe(0);
  });

  it("refuses with the oathtool reason, not an origin hint, when oathtool is the provider", async () => {
    const { handler, lookups } = captureGetCredential({
      pageUrl: "https://app.example.com/",
      origins: { acme: ["https://app.example.com"] },
      providerName: "oathtool",
    });
    const body = bodyOf(await handler({ account: "acme" }));
    expect(body.ok).toBe(false);
    expect(body.provider).toBe("oathtool");
    expect(String(body.error)).toContain("TOTP seeds only");
    expect(String(body.error)).toContain("BROWX_CREDENTIALS_PROVIDER");
    expect(lookups).toEqual([]);
  });

  it("refuses before asking the vault when the secrets capability is off", async () => {
    const { handler, secrets, lookups } = captureGetCredential({
      pageUrl: "https://app.example.com/login",
      origins: { acme: ["https://app.example.com"] },
      capabilities: ["credentials"],
    });
    const body = bodyOf(await handler({ account: "acme" }));
    expect(body.ok).toBe(false);
    expect(body.requiredCapability).toBe("secrets");
    expect(String(body.reason)).toContain("`secrets` capability is not enabled");
    expect(String(body.reason)).toContain("BROWX_CAPABILITIES");
    expect(lookups).toEqual([]);
    expect(secrets.size()).toBe(0);
  });

  it("refuses an unlisted account even with no origins configured at all", async () => {
    const { handler, lookups } = captureGetCredential({ pageUrl: "https://app.example.com/" });
    const body = bodyOf(await handler({ account: "acme" }));
    expect(body.ok).toBe(false);
    expect(lookups).toEqual([]);
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "treats the account name %s as unlisted",
    async (account) => {
      const { handler, secrets, lookups } = captureGetCredential({
        pageUrl: "https://app.example.com/",
        origins: { acme: ["https://app.example.com"] },
      });
      const body = bodyOf(await handler({ account }));
      expect(body.ok).toBe(false);
      expect(lookups).toEqual([]);
      expect(secrets.size()).toBe(0);
    },
  );

  it("binds a listed account to its listed origins, whatever page is open", async () => {
    const { handler, secrets, lookups } = captureGetCredential({
      pageUrl: "https://elsewhere.test/",
      origins: { acme: ["https://sso.example.com", "https://app.example.com"] },
    });
    const body = bodyOf(await handler({ account: "acme" }));
    expect(body.ok).toBe(true);
    expect(lookups).toEqual(["acme"]);
    expect(body.origins).toEqual(["https://sso.example.com", "https://app.example.com"]);
    expect(JSON.stringify(body)).not.toContain("vault-pass-2");
    expect(secrets.materialize("<PASSWORD_ACME>", "https://elsewhere.test/").ok).toBe(false);
    expect(secrets.materialize("<PASSWORD_ACME>", "https://sso.example.com/").ok).toBe(true);
    expect(secrets.materialize("<PASSWORD_ACME>", "https://app.example.com/x").ok).toBe(true);
    expect(secrets.materialize("<PASSWORD_ACME>", "https://evil.test/?app.example.com").ok).toBe(
      false,
    );
  });

  it("rejects an account that could read as a CLI flag, before asking the vault", async () => {
    const { handler, lookups } = captureGetCredential({ pageUrl: "https://app.example.com/" });
    const body = bodyOf(await handler({ account: "--session=x" }));
    expect(body.ok).toBe(false);
    expect(String(body.error)).toMatch(/not a valid account name/);
    expect(lookups).toEqual([]);
  });
});
