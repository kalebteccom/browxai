// point_probe — the structured failure envelope survives a gone target.
//
// `point_probe`'s catch block reports the coordinate plus the target URL so the
// agent can triage. The URL read sits INSIDE that catch, so a second throw there
// escapes the handler entirely and the agent gets a transport-level rejection
// instead of `{ok:false, point, url, error}`. That is what a non-async adapter
// method typed `Promise<string>` does on an attached (BYOB) session whose tab is
// closed: `requirePage` throws before a promise exists, so the `.catch(() => "")`
// guarding the read never runs.
//
// Browser-free: `requirePage` throws on the way IN, so `pointProbe` itself is
// never reached and no real page is needed.

import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  EVAL_JS_MAX_RESULT_BYTES,
  registerReadObserveBufferTools,
} from "./read-observe-buffer-tools.js";
import { checkEvalResultSize, evalResultTooLargeError } from "../page/eval-result-cap.js";
import { PlaywrightTargetSubstrate, SafariTargetSubstrate } from "../page/target-substrate.js";
import {
  requirePlaywrightPage,
  type PlaywrightCapable,
  type SafariSessionHandle,
} from "../engine/index.js";
import type { ToolHost, ToolResponse } from "./host.js";

type CapturedHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

const GONE = "attach-target-gone: the attached tab is closed";

/** Register the buffer tools against a minimal mock host and return the
 *  `point_probe` handler. `targetFor` returns a REAL adapter over the supplied
 *  session — the adapter's behaviour is what is under test, so it is not
 *  stubbed. */
function capturePointProbe(session: object, target: () => unknown): CapturedHandler {
  const handlers: Record<string, CapturedHandler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: CapturedHandler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    entryFor: () => ({ session }),
    cfgActionTimeout: () => 1_000,
    egressFor: () => ({ maskDeep: (x: unknown) => x }),
    targetFor: target,
  } as unknown as ToolHost;
  registerReadObserveBufferTools(host);
  const handler = handlers.point_probe;
  if (!handler) throw new Error("point_probe was not registered");
  return handler;
}

function bodyOf(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

describe("point_probe — structured envelope on a gone target", () => {
  it("returns {ok:false, point, url, error} when the attached tab is closed", async () => {
    const session: PlaywrightCapable = {
      engine: "chromium",
      playwright: () => {
        throw new Error(GONE);
      },
    };
    const handler = capturePointProbe(
      session,
      () =>
        // The Playwright adapter over the session's own (throwing) accessor.
        new PlaywrightTargetSubstrate(() => requirePlaywrightPage(session), session.engine),
    );
    const body = bodyOf(await handler({ coords: { x: 12, y: 34 } }));
    expect(body.ok).toBe(false);
    expect(body.point).toEqual({ x: 12, y: 34 });
    // The URL degrades to "" — the same value main produced from its inner
    // try/catch — and the probe's own failure is what gets reported.
    expect(body.url).toBe("");
    expect(String(body.error)).toContain("attach-target-gone");
  });

  it("fills the URL from the target port on an engine with no Playwright Page", async () => {
    // Safari: `requirePage` refuses on the way in, but the port still answers
    // the URL over WebDriver — so the triage envelope carries a real URL.
    const handle = {
      sessionId: "SID-1",
      webDriver: { currentUrl: () => Promise.resolve("https://shop.test/cart") },
    } as unknown as SafariSessionHandle;
    const handler = capturePointProbe(
      { engine: "safari" },
      () => new SafariTargetSubstrate(handle),
    );
    const body = bodyOf(await handler({ coords: { x: 1, y: 2 } }));
    expect(body.ok).toBe(false);
    expect(body.url).toBe("https://shop.test/cart");
    expect(String(body.error)).toContain("has no browser page");
  });
});

function captureEvalJs(result: unknown): {
  handler: CapturedHandler;
  maskDeep: ReturnType<typeof vi.fn>;
} {
  const handlers: Record<string, CapturedHandler> = {};
  const maskDeep = vi.fn((x: unknown) => x);
  const host = {
    z,
    register: (name: string, _def: unknown, handler: CapturedHandler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    subInterfaceGate: () => undefined,
    entryFor: () => ({
      session: { engine: "chromium" },
      recorder: { recordRead: vi.fn() },
    }),
    actionTimeout: () => ({ ms: 1_000 }),
    scriptFor: () => ({ evaluate: async () => result }),
    targetFor: () => ({ url: async () => "https://app.test/" }),
    egressFor: () => ({ maskDeep }),
  } as unknown as ToolHost;
  registerReadObserveBufferTools(host);
  const handler = handlers.eval_js;
  if (!handler) throw new Error("eval_js was not registered");
  return { handler, maskDeep };
}

describe("eval_js - host-side result size cap", () => {
  it("exports a 4 MiB default result cap", () => {
    expect(EVAL_JS_MAX_RESULT_BYTES).toBe(4 * 1024 * 1024);
  });

  it("rejects an oversized string result cleanly without returning the payload", async () => {
    const huge = "a".repeat(EVAL_JS_MAX_RESULT_BYTES + 1);
    const { handler } = captureEvalJs(huge);
    const body = bodyOf(await handler({ expr: "'a'.repeat(5e6)", returnType: "json" }));
    expect(body.ok).toBe(false);
    expect(body).not.toHaveProperty("value");
    expect(String(body.error)).toContain(`${EVAL_JS_MAX_RESULT_BYTES}-byte host limit`);
  });

  it("rejects an oversized nested array/object result cleanly", async () => {
    const chunk = "b".repeat(1024);
    const items = Array.from({ length: 4500 }, () => ({ chunk }));
    const { handler } = captureEvalJs(items);
    const body = bodyOf(await handler({ expr: "bigArray()", returnType: "json" }));
    expect(body.ok).toBe(false);
    expect(body).not.toHaveProperty("value");
    expect(String(body.error)).toContain(`${EVAL_JS_MAX_RESULT_BYTES}-byte host limit`);
  });

  it("accounts for JSON escaping and formats exact vs lower-bound oversize errors", () => {
    // Each NUL byte expands to "\\u0000" (6 bytes) in JSON: 25 * 6 + 2 quotes = 152 bytes.
    const exactRes = checkEvalResultSize("\u0000".repeat(25), 100);
    expect(exactRes).toEqual({ ok: false, reason: "too-large", bytes: 152, exact: true });
    if (!exactRes.ok && exactRes.reason === "too-large") {
      const msg = evalResultTooLargeError(exactRes.bytes, 100, exactRes.exact);
      expect(msg).toContain("(152 bytes)");
      expect(msg).not.toContain(">100");
    }

    // Lower-bound walker short-circuit renders ">limit".
    const shortRes = checkEvalResultSize("a".repeat(200), 100);
    expect(shortRes.ok).toBe(false);
    if (!shortRes.ok && shortRes.reason === "too-large") {
      expect(shortRes.exact).toBe(false);
      const shortMsg = evalResultTooLargeError(shortRes.bytes, 100, shortRes.exact);
      expect(shortMsg).toContain("(>100 bytes)");
    }
  });

  it("handles circular objects, BigInt, and throwing toJSON/getters cleanly", async () => {
    const circular: Record<string, unknown> = { name: "loop" };
    circular.self = circular;
    const circCheck = checkEvalResultSize(circular);
    expect(circCheck.ok).toBe(false);
    if (!circCheck.ok) {
      expect(circCheck.reason).toBe("not-serializable");
    }
    const { handler: circHandler } = captureEvalJs(circular);
    const circBody = bodyOf(await circHandler({ expr: "circular()", returnType: "json" }));
    expect(circBody.ok).toBe(false);
    expect(String(circBody.error)).toContain("not JSON-serializable");

    const bigCheck = checkEvalResultSize({ id: 42n });
    expect(bigCheck.ok).toBe(false);
    if (!bigCheck.ok) {
      expect(bigCheck.reason).toBe("not-serializable");
    }
    const { handler: bigHandler } = captureEvalJs(99n);
    const bigBody = bodyOf(await bigHandler({ expr: "99n", returnType: "json" }));
    expect(bigBody.ok).toBe(false);
    expect(String(bigBody.error)).toContain("not JSON-serializable");

    const badToJson = {
      toJSON() {
        throw new Error("toJSON boom");
      },
    };
    const toJsonCheck = checkEvalResultSize(badToJson);
    expect(toJsonCheck).toEqual({
      ok: false,
      reason: "not-serializable",
      bytes: 0,
      error: "toJSON boom",
    });

    const badGetter = Object.defineProperty({}, "x", {
      enumerable: true,
      get() {
        throw new Error("getter boom");
      },
    });
    expect(checkEvalResultSize(badGetter)).toEqual({
      ok: false,
      reason: "not-serializable",
      bytes: 0,
      error: "getter boom",
    });

    // Objects with many undefined properties should not be falsely rejected by comma over-counting.
    const sparse: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 200; i++) sparse[`u${i}`] = undefined;
    expect(checkEvalResultSize(sparse, 32)).toEqual({ ok: true, bytes: 11 });
  });

  it("accepts normal results within the limit and void calls", async () => {
    const { handler } = captureEvalJs({ title: "Hello", count: 3 });
    const jsonBody = bodyOf(
      await handler({ expr: "({ title: 'Hello', count: 3 })", returnType: "json" }),
    );
    expect(jsonBody).toEqual({ ok: true, value: { title: "Hello", count: 3 } });

    const voidBody = bodyOf(await handler({ expr: "sideEffect()", returnType: "void" }));
    expect(voidBody).toEqual({ ok: true, returnType: "void" });
  });
});
