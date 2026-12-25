import { describe, it, expect } from "vitest";
import { classifyFailure, failureResult } from "./failure.js";

describe("classifyFailure", () => {
  it("flags Playwright context-teardown strings as browxai-origin", () => {
    for (const m of [
      "Target page, context or browser has been closed",
      "Execution context was destroyed, most likely because of a navigation",
      "Protocol error (Runtime.evaluate): Target closed",
      "browxai: anti-wedge timeout after 5000ms",
      "Page has been closed",
      'session-dead: session "s1" is no longer alive (browser disconnected).',
    ]) {
      const r = classifyFailure(m);
      expect(r.source, m).toBe("browxai");
      expect(r.hint).toMatch(/NOT an application crash|do not file/i);
      expect(r.hint).toMatch(/close_session.*open_session/i);
    }
  });

  it("flags genuine app navigation/renderer crashes as app-origin without suppressing defects", () => {
    for (const m of [
      "Target crashed",
      "Target page, context or browser has crashed",
      "Page crashed",
      "net::ERR_CONNECTION_REFUSED at https://app",
      "net::ERR_NAME_NOT_RESOLVED",
      "Navigation failed because page crashed",
    ]) {
      const r = classifyFailure(m);
      expect(r.source, m).toBe("app");
      expect(r.hint).not.toMatch(/do not file/i);
    }
  });

  it("returns unknown for an unrecognised message (and says to verify first)", () => {
    const r = classifyFailure("some unexpected selector error");
    expect(r.source).toBe("unknown");
    expect(r.hint).toMatch(/list_sessions|indeterminate/i);
  });
});

describe("failureResult", () => {
  it("wraps an Error with ok:false, error text, and classified failure.hint", () => {
    const res = failureResult(new Error("Target page, context or browser has been closed"));
    expect(res.ok).toBe(false);
    expect(res.error).toBe("Target page, context or browser has been closed");
    expect(res.failure.source).toBe("browxai");
    expect(res.failure.hint).toMatch(/close_session.*open_session/i);
  });

  it("stringifies non-Error values and merges optional extra fields", () => {
    const res = failureResult("Page crashed", { tool: "snapshot" });
    expect(res).toEqual({
      ok: false,
      error: "Page crashed",
      failure: classifyFailure("Page crashed"),
      tool: "snapshot",
    });
  });
});
