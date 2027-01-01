import { describe, expect, it } from "vitest";
import { printableJson, printableLine } from "./terminal-text.js";

describe("printableLine", () => {
  it("replaces line breaks and tabs with spaces and strips control/format characters", () => {
    expect(printableLine("a\nb\tc\u2028d\u001b[31m\u202e\u{e0001}e")).toBe("a b c d[31me");
  });
});

describe("printableJson", () => {
  it("returns empty string when JSON.stringify returns undefined", () => {
    expect(printableJson(undefined)).toBe("");
  });

  it("escapes BMP DEL/C1/separator/bidi characters", () => {
    const input = { s: "\u007f\u0085\u2028\u2029\u202e" };
    const out = printableJson(input);
    expect(out).toContain("\\u007f\\u0085\\u2028\\u2029\\u202e");
    expect(JSON.parse(out)).toEqual(input);
  });

  it("emits both surrogate escapes for non-BMP format characters like U+E0001", () => {
    const input = { s: "a\u{e0001}b" };
    const out = printableJson(input);
    expect(out).toContain('"a\\udb40\\udc01b"');
    expect(out).not.toContain("\u{e0001}");
    expect(JSON.parse(out)).toEqual(input);
  });
});
