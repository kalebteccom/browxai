import { describe, expect, it } from "vitest";
import { paint, statusMark, tildify, wrap } from "./style.js";

describe("paint", () => {
  it("wraps text in one SGR code and a reset when on", () => {
    expect(paint("x", "green", true)).toBe("\u001b[32mx\u001b[0m");
    expect(paint("x", "dim", true)).toBe("\u001b[2mx\u001b[0m");
  });

  it("returns the text unchanged when off", () => {
    expect(paint("x", "red", false)).toBe("x");
  });
});

describe("statusMark", () => {
  it("draws the glyphs on a UTF-8 terminal", () => {
    expect(statusMark("ok", true, false)).toBe("✓");
    expect(statusMark("warn", true, false)).toBe("⚠");
    expect(statusMark("fail", true, false)).toBe("✗");
  });

  it("falls back to the words", () => {
    expect(statusMark("ok", false, false)).toBe("ok");
    expect(statusMark("warn", false, false)).toBe("warn");
    expect(statusMark("fail", false, false)).toBe("fail");
  });

  it("colours ok green, warn yellow and fail red", () => {
    expect(statusMark("ok", true, true)).toBe("\u001b[32m✓\u001b[0m");
    expect(statusMark("warn", true, true)).toBe("\u001b[33m⚠\u001b[0m");
    expect(statusMark("fail", false, true)).toBe("\u001b[31mfail\u001b[0m");
  });
});

describe("wrap", () => {
  const indents = { first: "  ", hang: "    " };

  it("keeps a short line whole", () => {
    expect(wrap("one two", 20, indents)).toEqual(["  one two"]);
  });

  it("breaks at the width with a hanging indent", () => {
    expect(wrap("aaa bbb ccc ddd", 10, indents)).toEqual(["  aaa bbb", "    ccc", "    ddd"]);
  });

  it("never makes a line wider than the width when every word fits", () => {
    const text = "the quick brown fox jumps over the lazy dog ".repeat(4);
    for (const line of wrap(text, 30, indents)) expect(line.length).toBeLessThanOrEqual(30);
  });

  it("leaves a word longer than the line whole", () => {
    const long = "x".repeat(30);
    expect(wrap(`a ${long} b`, 12, indents)).toEqual(["  a", `    ${long}`, "    b"]);
  });

  it("counts the lead by its visible width, so colour codes do not shorten the line", () => {
    const lead = "\u001b[32m✓\u001b[0m ";
    const lines = wrap("aaaa bbbb", 9, indents, lead, 2);
    expect(lines).toEqual([`  ${lead}aaaa`, "    bbbb"]);
  });

  it("collapses runs of whitespace and returns the indent alone for empty text", () => {
    expect(wrap("a   \n b", 20, indents)).toEqual(["  a b"]);
    expect(wrap("", 20, indents)).toEqual(["  "]);
  });
});

describe("tildify", () => {
  it("shows the home directory as ~", () => {
    expect(tildify("/Users/ana/.local/bin", "/Users/ana")).toBe("~/.local/bin");
    expect(tildify("at /Users/ana", "/Users/ana")).toBe("at ~");
    expect(tildify('"/Users/ana/x" and /Users/ana/y', "/Users/ana/")).toBe('"~/x" and ~/y');
  });

  it("replaces only a whole path segment", () => {
    expect(tildify("/Users/anabel/bin", "/Users/ana")).toBe("/Users/anabel/bin");
  });

  it("handles a Windows home and regex characters in the path", () => {
    expect(tildify("C:\\Users\\a.b\\bin", "C:\\Users\\a.b")).toBe("~\\bin");
    expect(tildify("C:\\Users\\axb\\bin", "C:\\Users\\a.b")).toBe("C:\\Users\\axb\\bin");
  });

  it("leaves text alone with no home or a root home", () => {
    expect(tildify("/Users/ana/x", undefined)).toBe("/Users/ana/x");
    expect(tildify("/x", "/")).toBe("/x");
  });
});
