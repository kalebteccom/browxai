import { describe, expect, it } from "vitest";
import {
  MAX_TEMPLATE_PLACEHOLDERS,
  resolveFlowInputs,
  resolveTemplate,
  scanTemplate,
  validateTemplate,
} from "./interpolation.js";

describe("scanTemplate and validateTemplate", () => {
  it("extracts unique declared references in source order", () => {
    const res = scanTemplate("Re: {{ subject }} - {{ body }} ({{ subject }})");
    expect(res).toEqual({ refs: ["subject", "body"], malformed: [], limitExceeded: false });
  });

  it("flags empty, unclosed, stray close, nested, and expression placeholders as malformed", () => {
    expect(scanTemplate("{{}}").malformed).toEqual(["{{}}"]);
    expect(scanTemplate("{{ subject").malformed.length).toBe(1);
    expect(scanTemplate("subject }}").malformed).toEqual(["}}"]);
    expect(scanTemplate("{{ a.b }}").malformed).toEqual(["{{ a.b }}"]);
    expect(scanTemplate("{{ foo() }}").malformed).toEqual(["{{ foo() }}"]);
    expect(scanTemplate("{{ {{ nested }} }}").malformed.length).toBeGreaterThan(0);
  });

  it("reports unresolved inputs and malformed placeholders at load time", () => {
    const declared = new Set(["subject"]);
    const issues = validateTemplate(
      "{{ subject }} {{ missing }} {{ bad.expr }}",
      declared,
      "step.value",
    );
    expect(issues.map((i) => i.code)).toEqual(["malformed-template", "unresolved-input"]);
    expect(issues[1]!.message).toContain("missing");
  });

  it("enforces the placeholder scan ceiling", () => {
    const huge = "{{ x }} ".repeat(MAX_TEMPLATE_PLACEHOLDERS + 5);
    const issues = validateTemplate(huge, new Set(["x"]), "steps[0].value");
    expect(issues.some((i) => i.code === "template-limit-exceeded")).toBe(true);
  });
});

describe("resolveTemplate", () => {
  it("substitutes scalars in a single pass without double-interpolating", () => {
    const out = resolveTemplate("{{ a }} :: {{ b }} :: {{ flag }}", {
      a: "literal {{ b }}",
      b: 42,
      flag: true,
    });
    expect(out).toBe("literal {{ b }} :: 42 :: true");
  });

  it("throws on missing runtime input or malformed delimiter", () => {
    expect(() => resolveTemplate("{{ missing }}", {})).toThrow(/unresolved input/);
    expect(() => resolveTemplate("{{ unclosed", {})).toThrow(/unclosed/);
    expect(() => resolveTemplate("stray }}", {})).toThrow(/unmatched/);
  });

  it("does not leak Object.prototype properties as template inputs", () => {
    expect(() => resolveTemplate("{{ toString }}", {})).toThrow(/unresolved input/);
    expect(() => resolveTemplate("{{ constructor }}", {})).toThrow(/unresolved input/);
  });
});

describe("resolveFlowInputs", () => {
  const specs = {
    subject: { type: "string" as const, required: true },
    count: { type: "number" as const, default: 1 },
    replyAll: { type: "boolean" as const, default: false },
  };

  it("fills defaults and validates provided types", () => {
    const res = resolveFlowInputs(specs, { subject: "Hello" });
    expect(res).toEqual({
      ok: true,
      values: { subject: "Hello", count: 1, replyAll: false },
    });
  });

  it("reports missing required, type mismatches, non-finite numbers, and unknown inputs", () => {
    const res = resolveFlowInputs(specs, {
      count: Number.NaN,
      replyAll: "yes",
      extra: 123,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.map((e) => e.code).sort()).toEqual([
        "missing-required",
        "type-mismatch",
        "type-mismatch",
        "unknown-input",
      ]);
    }
  });
});
