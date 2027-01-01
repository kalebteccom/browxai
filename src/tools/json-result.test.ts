import { describe, expect, it } from "vitest";
import { classifyFailure } from "../util/failure.js";
import {
  errorBody,
  errorResult,
  errorResultWithEstimate,
  jsonResult,
  jsonResultWithEstimate,
  jsonToolResult,
  safeErrorMessage,
  safeJsonStringify,
} from "./json-result.js";

const text = (r: { content: Array<{ type: "text"; text: string }> }) => {
  expect(r.content).toHaveLength(1);
  expect(r.content[0]!.type).toBe("text");
  return r.content[0]!.text;
};

describe("safeJsonStringify", () => {
  it("serializes undefined as null", () => {
    expect(safeJsonStringify(undefined)).toBe("null");
    expect(text(jsonResult(undefined))).toBe("null");
  });

  it("converts BigInt values to strings", () => {
    expect(JSON.parse(safeJsonStringify({ id: 42n, nested: [1n, 2] }))).toEqual({
      id: "42",
      nested: ["1", 2],
    });
  });

  it("replaces circular ancestors without breaking shared DAG references", () => {
    const shared = { x: 1 };
    const cyclic: Record<string, unknown> = { a: shared, b: shared };
    cyclic.self = cyclic;
    expect(JSON.parse(safeJsonStringify(cyclic))).toEqual({
      a: { x: 1 },
      b: { x: 1 },
      self: "[Circular]",
    });
  });

  it("renders unserializable throwing toJSON objects safely", () => {
    const bad = {
      toJSON() {
        throw new Error("boom");
      },
    };
    expect(safeJsonStringify(bad)).toBe('"[Unserializable]"');
  });
});

describe("safeErrorMessage", () => {
  it("formats null-prototype and throwing-getter errors without throwing", () => {
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      reason: "nope",
    });
    expect(safeErrorMessage(nullProto)).toBe('{"reason":"nope"}');
    expect(errorBody(nullProto)).toMatchObject({ ok: false, error: '{"reason":"nope"}' });

    const throwingErr = new Error("ignored");
    Object.defineProperty(throwingErr, "message", {
      get() {
        throw new Error("message getter exploded");
      },
    });
    expect(typeof safeErrorMessage(throwingErr)).toBe("string");
    expect(errorBody(throwingErr).ok).toBe(false);

    class NonStringMessageError extends Error {
      constructor() {
        super("fallback");
        Object.defineProperty(this, "message", { value: 42 });
      }
    }
    expect(safeErrorMessage(new NonStringMessageError())).toBe("Error: 42");
  });
});

describe("jsonResult", () => {
  it("pretty-prints the body with two spaces and adds nothing", () => {
    expect(text(jsonResult({ ok: true, n: 1 }))).toBe('{\n  "ok": true,\n  "n": 1\n}');
  });
});

describe("jsonResultWithEstimate", () => {
  it("appends tokensEstimate, a quarter of the compact body length rounded up", () => {
    // `{"ok":true,"n":1}` is 17 characters.
    expect(text(jsonResultWithEstimate({ ok: true, n: 1 }))).toBe(
      '{\n  "ok": true,\n  "n": 1,\n  "tokensEstimate": 5\n}',
    );
  });

  it("overwrites a tokensEstimate the body already carries, in place", () => {
    // `{"tokensEstimate":999,"ok":true}` is 32 characters.
    expect(text(jsonResultWithEstimate({ tokensEstimate: 999, ok: true }))).toBe(
      '{\n  "tokensEstimate": 8,\n  "ok": true\n}',
    );
  });
});

describe("error envelopes", () => {
  it("reads the message of an Error and stringifies anything else, attaching failure.hint", () => {
    expect(errorBody(new Error("boom"))).toEqual({
      ok: false,
      error: "boom",
      failure: classifyFailure("boom"),
    });
    expect(errorBody("plain")).toEqual({
      ok: false,
      error: "plain",
      failure: classifyFailure("plain"),
    });
    expect(errorBody(undefined)).toEqual({
      ok: false,
      error: "undefined",
      failure: classifyFailure("undefined"),
    });
  });

  it("renders bare", () => {
    expect(text(errorResult(new Error("boom")))).toBe(
      JSON.stringify({ ok: false, error: "boom", failure: classifyFailure("boom") }, null, 2),
    );
  });

  it("renders with an estimate", () => {
    const expected = { ok: false, error: "boom", failure: classifyFailure("boom") };
    expect(text(errorResultWithEstimate(new Error("boom")))).toBe(
      text(jsonResultWithEstimate(expected)),
    );
  });
});

describe("jsonToolResult", () => {
  it("renders a returned body with an estimate", async () => {
    expect(text(await jsonToolResult(() => ({ ok: true, n: 1 })))).toBe(
      text(jsonResultWithEstimate({ ok: true, n: 1 })),
    );
  });

  it("awaits a promised body", async () => {
    expect(text(await jsonToolResult(async () => ({ ok: true, n: 1 })))).toBe(
      text(jsonResultWithEstimate({ ok: true, n: 1 })),
    );
  });

  it("renders a synchronous throw as an estimated error", async () => {
    const r = await jsonToolResult(() => {
      throw new Error("boom");
    });
    expect(text(r)).toBe(text(errorResultWithEstimate(new Error("boom"))));
  });

  it("renders a rejection as an estimated error", async () => {
    const r = await jsonToolResult(() => Promise.reject(new Error("boom")));
    expect(text(r)).toBe(text(errorResultWithEstimate(new Error("boom"))));
  });
});
