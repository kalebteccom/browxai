import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { CDPSession } from "playwright-core";
import { SecretRegistry } from "../util/secrets.js";
import {
  NETWORK_MAX_PENDING_REQUESTS,
  NetworkBuffer,
  NetworkTap,
  fetchResponseBody,
} from "./network-cdp.js";
import { NETWORK_MAX_URL_CHARS } from "./network-types.js";

function cdpReturning(body: string, base64Encoded = false): CDPSession {
  return { send: () => Promise.resolve({ body, base64Encoded }) } as unknown as CDPSession;
}

describe("fetchResponseBody body cap", () => {
  const secrets = new SecretRegistry();
  secrets.register({ name: "TOKEN", value: "tok_0123456789abcdef" });

  it("masks a value that crosses the 256,000-character cut before cutting", async () => {
    const body = "x".repeat(255_995) + "tok_0123456789abcdef" + "y".repeat(10_000);
    const r = await fetchResponseBody(cdpReturning(body), "r1", 256_000, secrets);
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.body).toHaveLength(256_000);
    expect(r.body).not.toContain("tok_");
    expect(r.body!.endsWith("<TOKE")).toBe(true);
  });

  it("masks a body within the cap whole", async () => {
    const r = await fetchResponseBody(
      cdpReturning("a tok_0123456789abcdef b"),
      "r1",
      256_000,
      secrets,
    );
    expect(r).toEqual({ ok: true, body: "a <TOKEN> b", base64Encoded: false });
  });

  it("cuts a base64 body without masking it, as before", async () => {
    const r = await fetchResponseBody(cdpReturning("QUJD".repeat(10), true), "r1", 8, secrets);
    expect(r).toEqual({ ok: true, body: "QUJDQUJD", base64Encoded: true, truncated: true });
  });

  it("cuts a text body with no secret registered as before", async () => {
    const r = await fetchResponseBody(cdpReturning("abcdef"), "r1", 3, null);
    expect(r).toEqual({ ok: true, body: "abc", base64Encoded: false, truncated: true });
  });
});

describe("NetworkBuffer pending requests", () => {
  function fakeCdp() {
    const handlers = new Map<string, (e: unknown) => void>();
    return {
      cdp: {
        send: vi.fn(async () => undefined),
        on: (evt: string, fn: (e: unknown) => void) => handlers.set(evt, fn),
      } as unknown as CDPSession,
      fire: (evt: string, e: unknown) => handlers.get(evt)?.(e),
    };
  }
  const sent = (requestId: string) => ({
    requestId,
    request: { method: "GET", url: `https://a.example/${requestId}` },
    type: "Fetch",
  });
  const answered = (requestId: string) => ({ requestId, response: { status: 200 } });

  it("forgets the oldest request that never answered once the pending map is full", async () => {
    const { cdp, fire } = fakeCdp();
    const buf = new NetworkBuffer(cdp);
    await buf.attach();
    for (let i = 0; i <= NETWORK_MAX_PENDING_REQUESTS; i++) {
      fire("Network.requestWillBeSent", sent(`r${i}`));
    }
    fire("Network.responseReceived", answered("r0"));
    fire("Network.responseReceived", answered(`r${NETWORK_MAX_PENDING_REQUESTS}`));
    expect(buf.iter().map((e) => e.requestId)).toEqual([`r${NETWORK_MAX_PENDING_REQUESTS}`]);
  });

  it("keeps a redirect's latest request under its id", async () => {
    const { cdp, fire } = fakeCdp();
    const buf = new NetworkBuffer(cdp);
    await buf.attach();
    fire("Network.requestWillBeSent", sent("r1"));
    fire("Network.requestWillBeSent", {
      ...sent("r1"),
      request: { method: "GET", url: "https://a.example/final" },
    });
    fire("Network.responseReceived", answered("r1"));
    expect(buf.iter().map((e) => e.url)).toEqual(["https://a.example/final"]);
  });
});

describe("NetworkBuffer URL cap", () => {
  function fakeCdp() {
    const handlers = new Map<string, (e: unknown) => void>();
    return {
      cdp: {
        send: vi.fn(async () => undefined),
        on: (evt: string, fn: (e: unknown) => void) => handlers.set(evt, fn),
      } as unknown as CDPSession,
      fire: (evt: string, e: unknown) => handlers.get(evt)?.(e),
    };
  }

  it("keeps the masked head of a long data: URL, its length and a hash", async () => {
    const { cdp, fire } = fakeCdp();
    const secrets = new SecretRegistry();
    const value = "tok_0123456789abcdef";
    secrets.register({ name: "TOKEN", value });
    const buf = new NetworkBuffer(cdp);
    buf.setSecrets(secrets);
    await buf.attach();
    const url =
      "data:image/png;base64," +
      "A".repeat(NETWORK_MAX_URL_CHARS - 30) +
      value +
      "B".repeat(2_000_000);
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "GET", url },
      type: "Image",
    });
    fire("Network.responseReceived", {
      requestId: "r1",
      response: { status: 200, mimeType: "image/png" },
    });
    const [entry] = buf.iter();
    expect(entry!.requestId).toBe("r1");
    expect(entry!.urlChars).toBe(url.length);
    expect(entry!.url.length).toBeLessThan(NETWORK_MAX_URL_CHARS + 64);
    expect(entry!.url).toMatch(/…\[url cut, sha256:[0-9a-f]{12}\]$/);
    expect(entry!.url).not.toContain("tok_0");
  });

  it("hashes the masked URL, so the marker reveals nothing about a registered value", async () => {
    const { cdp, fire } = fakeCdp();
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok_0123456789abcdef" });
    const buf = new NetworkBuffer(cdp);
    buf.setSecrets(secrets);
    await buf.attach();
    const url =
      "https://a.example/?" + "q".repeat(NETWORK_MAX_URL_CHARS) + "&t=tok_0123456789abcdef";
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "GET", url },
      type: "Fetch",
    });
    fire("Network.loadingFailed", { requestId: "r1" });
    const masked = secrets.applyMaskInText(url);
    const want = createHash("sha256").update(masked).digest("hex").slice(0, 12);
    expect(buf.iter()[0]!.url.endsWith(`sha256:${want}]`)).toBe(true);
  });

  it("keeps a URL of exactly the cap whole", async () => {
    const { cdp, fire } = fakeCdp();
    const buf = new NetworkBuffer(cdp);
    await buf.attach();
    const url = "https://a.example/" + "p".repeat(NETWORK_MAX_URL_CHARS - 18);
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "GET", url },
      type: "Fetch",
    });
    fire("Network.loadingFailed", { requestId: "r1" });
    expect(buf.iter()[0]!.url).toBe(url);
    expect(buf.iter()[0]!.urlChars).toBeUndefined();
  });
});

describe("CDP redirect hops", () => {
  function fakeCdp() {
    const handlers = new Map<string, (e: unknown) => void>();
    return {
      cdp: {
        send: vi.fn(async () => undefined),
        on: (evt: string, fn: (e: unknown) => void) => handlers.set(evt, fn),
        off: () => undefined,
      } as unknown as CDPSession,
      fire: (evt: string, e: unknown) => handlers.get(evt)?.(e),
    };
  }
  const redirect = (fire: (evt: string, e: unknown) => void) => {
    const sent = (url: string, redirectResponse?: { status: number }) =>
      fire("Network.requestWillBeSent", {
        requestId: "r1",
        request: { method: "GET", url },
        type: "Document",
        ...(redirectResponse ? { redirectResponse } : {}),
      });
    sent("https://off.example/start");
    sent("https://a.example/final", { status: 302 });
    fire("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
  };

  it("keeps each hop in the session buffer", async () => {
    const { cdp, fire } = fakeCdp();
    const buf = new NetworkBuffer(cdp);
    await buf.attach();
    redirect(fire);
    fire("Network.loadingFinished", { requestId: "r1", encodedDataLength: 7 });
    expect(buf.iter().map((e) => [e.url, e.status, e.bytes])).toEqual([
      ["https://off.example/start", 302, undefined],
      ["https://a.example/final", 200, 7],
    ]);
  });

  it("keeps each hop in an action window and counts the one off the allowlist", async () => {
    const { cdp, fire } = fakeCdp();
    const tap = new NetworkTap(cdp, null, (url) => url.includes("off.example"));
    await tap.open();
    redirect(fire);
    const window = await tap.close();
    expect(window.summary.total).toBe(2);
    expect(window.requests.map((r) => r.status)).toEqual([302, 200]);
    expect(window.offAllowlist).toBe(1);
  });
});
