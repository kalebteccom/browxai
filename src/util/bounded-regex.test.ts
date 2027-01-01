import { describe, expect, it } from "vitest";
import { RegexTimeoutError, testBounded } from "./bounded-regex.js";
import { evaluatePredicate } from "./predicates.js";

const SLOW = "^(a+)+$";
const TEXT = `${"a".repeat(40)}!`;

describe("testBounded", () => {
  it.each([
    { re: /^h.llo$/i, text: "HELLO", want: true },
    { re: /b/, text: "aaa", want: false },
  ])("answers as RegExp.test does: $re", ({ re, text, want }) => {
    expect(testBounded(re, text)).toBe(want);
  });

  it("stops a pattern that would never finish, and works again after it", () => {
    expect(() => testBounded(new RegExp(SLOW), TEXT)).toThrow(RegexTimeoutError);
    expect(testBounded(/a/, "a")).toBe(true);
  });

  it("a predicate reports the stopped pattern as a failure", () => {
    const r = evaluatePredicate(
      { kind: "matches", key: "actionResult.element.value", value: SLOW },
      { actionResult: { element: { value: TEXT } } },
    );
    expect(r).toMatchObject({ ok: false, actual: expect.stringContaining("was stopped") });
  });

  it("does not mutate caller's RegExp.lastIndex for /g and /y flags", () => {
    const globalRe = /foo/g;
    globalRe.lastIndex = 4;
    expect(testBounded(globalRe, "foo bar foo")).toBe(true);
    expect(globalRe.lastIndex).toBe(4);

    const stickyRe = /bar/y;
    stickyRe.lastIndex = 4;
    expect(testBounded(stickyRe, "foo bar")).toBe(true);
    expect(stickyRe.lastIndex).toBe(4);
  });
});
